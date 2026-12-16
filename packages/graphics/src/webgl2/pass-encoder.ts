/**
 * WebGL2 L0 绘制路径：FrameEncoder / PassEncoder 与 ADR-0019 绘制契约（G2c）。
 *
 * 职责：
 * - 实现 ADR-0017 的帧状态机（`beginFrame → beginPass → endPass → submit → present`，
 *   以及失败路径 `abortFrame`）；WebGL2 立即执行，`submit` / `present` 只推进状态；
 * - Pass 开始：校验目标、绑定帧缓冲（屏幕目标为 null，离屏目标取设备登记的最新 FBO）、
 *   重置 viewport / scissor 并按 `PassDesc` 执行 clear；
 * - 管线固定状态（primitive / blend / cull / depth / frontFace）与动态 VAO 顶点输入；
 * - 每次 draw 按 BindingPlan 解析 BindGroup 资源（UBO / 纹理 / sampler），处理
 *   `baseVertex` / `firstInstance` 的属性指针偏移仿真与索引偏移对齐；
 * - context 丢失后所有指令抛 `INVALID_STATE`（设备粘性终态，07 §13）。
 *
 * 本模块不持有设备资源表；资源查找与 VAO / depthMask 等跨 Pass 状态通过
 * `WebGL2DrawHost` 注入，由 `WebGL2GraphicsDevice` 实现。
 */

import { EngineError, assertArgument } from '@ventogame/core';

import type { GraphicsCapabilities } from '../api/capabilities';
import type { FrameEncoder, GraphicsLimits, PassDesc, PassEncoder } from '../api/device';
import type {
  BindGroupHandle,
  BindGroupLayoutHandle,
  BufferHandle,
  PipelineHandle,
  SamplerHandle,
  TextureHandle,
} from '../api/handles';
import type { BufferUsage, IndexFormat } from '../api/resources';
import type { RenderTargetId } from '../api/render-target';
import {
  INDEX_FORMATS,
  VERTEX_FORMAT_BYTE_SIZES,
  assertClearColor,
  assertFiniteNumber,
  assertIndexBufferOffset,
  assertNonNegativeInteger,
} from '../api/validation';
import type {
  PipelineVertexBufferLayout,
  ResolvedPipelineOptions,
} from '../api/validation';
import type { PlannedTexture, PlannedUniformBlock, WebGL2BindingPlan } from './binding-plan';
import {
  ARRAY_BUFFER,
  BLEND,
  CCW,
  COLOR_BUFFER_BIT,
  CULL_FACE,
  DEPTH_BUFFER_BIT,
  DEPTH_TEST,
  ELEMENT_ARRAY_BUFFER,
  FRAMEBUFFER,
  FUNC_ADD,
  LESS,
  SCISSOR_TEST,
  STENCIL_BUFFER_BIT,
  TEXTURE0,
  TEXTURE_2D,
  UNIFORM_BUFFER,
} from './constants';
import type {
  GLBuffer,
  GLFramebuffer,
  GLProgram,
  GLSampler,
  GLTexture,
  GLVertexArray,
  WebGL2Context,
} from './context';
import {
  blendModeToGL,
  cullModeToGL,
  indexFormatByteSize,
  indexFormatToGLType,
  primitiveTopologyToGL,
  vertexFormatToGL,
} from './formats';

/** 绘制路径需要的管线状态（由设备资源表提供）。 */
export interface WebGL2PipelineState {
  readonly glProgram: GLProgram;
  readonly bindGroupLayouts: readonly BindGroupLayoutHandle[];
  readonly bindingPlan: WebGL2BindingPlan;
  readonly vertexBuffers: readonly PipelineVertexBufferLayout[];
  readonly options: ResolvedPipelineOptions;
}

/** BindGroup 条目在 draw 时解析的规范化记录。 */
export interface WebGL2BindGroupBufferEntry {
  readonly kind: 'buffer';
  readonly entryKind: 'uniform-buffer' | 'storage-buffer';
  readonly handle: BufferHandle;
  readonly offsetBytes: number;
  readonly sizeBytes: number;
}

export interface WebGL2BindGroupTextureEntry {
  readonly kind: 'texture';
  readonly entryKind: 'texture' | 'storage-texture';
  readonly handle: TextureHandle;
}

export interface WebGL2BindGroupSamplerEntry {
  readonly kind: 'sampler';
  readonly entryKind: 'sampler';
  readonly handle: SamplerHandle;
}

export type WebGL2BindGroupEntry =
  | WebGL2BindGroupBufferEntry
  | WebGL2BindGroupTextureEntry
  | WebGL2BindGroupSamplerEntry;

export interface WebGL2BindGroupState {
  readonly layout: BindGroupLayoutHandle;
  readonly entries: ReadonlyMap<number, WebGL2BindGroupEntry>;
}

export type WebGL2BufferBindingTarget = 'vertex' | 'index' | 'uniform';

export interface WebGL2BufferState {
  readonly glBuffers: Readonly<Partial<Record<WebGL2BufferBindingTarget, GLBuffer>>>;
  readonly size: number;
  readonly usage: readonly BufferUsage[];
}

function requireBufferForTarget(
  buffer: WebGL2BufferState,
  target: WebGL2BufferBindingTarget,
): GLBuffer {
  const glBuffer = buffer.glBuffers[target];
  if (glBuffer === undefined) {
    throw new EngineError(
      'INVALID_STATE',
      `Buffer 缺少 ${target} 绑定目标的 GL 对象（WebGL2 后端内部状态不一致）`,
      { hint: 'Buffer 必须按 usage 在同一设备上创建；请报告此错误' },
    );
  }
  return glBuffer;
}

export interface WebGL2TextureState {
  /** 目标颜色纹理 resize 后会被替换为新的 GL 纹理对象（ADR-0018）。 */
  readonly glTexture: GLTexture;
}

export interface WebGL2SamplerState {
  readonly glSampler: GLSampler;
}

/** 某个 Pass 主目标解析后的 GL 绑定信息与当前像素尺寸。 */
export interface WebGL2PassTarget {
  readonly framebuffer: GLFramebuffer | null;
  readonly width: number;
  readonly height: number;
}

/**
 * 设备注入给绘制路径的宿主接口。
 *
 * 所有资源查找都会在句柄不存在 / 已销毁时抛 `NOT_FOUND`；实现方负责 context loss 检查。
 */
export interface WebGL2DrawHost {
  readonly gl: WebGL2Context;
  readonly limits: GraphicsLimits;
  readonly caps: GraphicsCapabilities;
  /** context 丢失终态守卫（丢失 → `INVALID_STATE`）。 */
  assertContextAlive(): void;
  /** 解析 Pass 目标（归属 + 存活 → `NOT_FOUND`），返回当前 FBO 与尺寸。 */
  resolvePassTarget(targetId: RenderTargetId): WebGL2PassTarget;
  /** 校验目标数量（空 / 超过 limits / 超过 caps.mrt）。 */
  validateTargetCount(count: number): void;
  getPipeline(handle: PipelineHandle): WebGL2PipelineState;
  getBindGroup(handle: BindGroupHandle): WebGL2BindGroupState;
  getBuffer(handle: BufferHandle): WebGL2BufferState;
  getTexture(handle: TextureHandle): WebGL2TextureState;
  getSampler(handle: SamplerHandle): WebGL2SamplerState;
  /** 取得并绑定全局动态 VAO；首次调用创建，createVertexArray 返回 null 时抛 `OUT_OF_MEMORY`。 */
  acquireVertexArray(): GLVertexArray;
  /** 关闭上一管线启用而本次管线未使用的属性位置（VAO 已绑定），并更新已启用集合。 */
  syncVertexAttributes(usedLocations: ReadonlySet<number>): void;
  getDepthMask(): boolean;
  /** 调用 `gl.depthMask(flag)` 并更新设备跟踪的当前 depthMask 状态。 */
  setDepthMask(flag: boolean): void;
}

interface VertexBufferBinding {
  readonly handle: BufferHandle;
  readonly offsetBytes: number;
}

interface IndexBufferBinding {
  readonly handle: BufferHandle;
  readonly format: IndexFormat;
  readonly offsetBytes: number;
}

interface BoundBindGroup {
  readonly handle: BindGroupHandle;
  readonly layout: BindGroupLayoutHandle;
}

interface ResolvedVertexBuffer {
  readonly layout: PipelineVertexBufferLayout;
  readonly binding: VertexBufferBinding;
  readonly buffer: WebGL2BufferState;
}

interface ResolvedUniformBinding {
  readonly block: PlannedUniformBlock;
  readonly buffer: WebGL2BufferState;
  readonly offsetBytes: number;
  readonly sizeBytes: number;
}

interface ResolvedTextureBinding {
  readonly planned: PlannedTexture;
  readonly texture: WebGL2TextureState;
  readonly glSampler: GLSampler | null;
}

interface ResolvedDrawBindings {
  readonly uniformBlocks: readonly ResolvedUniformBinding[];
  readonly textures: readonly ResolvedTextureBinding[];
}

export class WebGL2FrameEncoder implements FrameEncoder {
  private activePass: WebGL2PassEncoder | null = null;
  private submitted = false;
  private aborted = false;

  constructor(private readonly host: WebGL2DrawHost) {}

  beginPass(desc: PassDesc): PassEncoder {
    this.host.assertContextAlive();
    if (this.submitted || this.aborted) {
      throw new EngineError(
        'INVALID_STATE',
        this.submitted ? '帧已提交，不能再 beginPass' : '帧已中止，不能再 beginPass',
        { hint: '下一帧请重新 beginFrame()' },
      );
    }
    if (this.activePass !== null) {
      throw new EngineError('INVALID_STATE', '上一个 Pass 尚未 endPass', {
        hint: '先调用 FrameEncoder.endPass()',
      });
    }
    assertArgument(
      Array.isArray(desc.targets),
      'PassDesc.targets 必须是数组',
      '至少传入一个 RenderTargetId',
    );

    const seen = new Set<RenderTargetId>();
    for (const targetId of desc.targets) {
      this.host.resolvePassTarget(targetId);
      assertArgument(
        !seen.has(targetId),
        `Pass 重复写入 RenderTarget #${targetId}`,
        '同一个 Pass 的 targets 不能出现重复目标',
      );
      seen.add(targetId);
    }
    this.host.validateTargetCount(desc.targets.length);
    if (desc.clearColor !== undefined) {
      assertClearColor(desc.clearColor);
    }
    if (desc.clearDepth !== undefined) {
      assertArgument(
        typeof desc.clearDepth === 'number' && Number.isFinite(desc.clearDepth),
        'clearDepth 必须是有限数字',
        '深度应在 [0, 1] 内（按后端约定）',
      );
    }
    if (desc.clearStencil !== undefined) {
      assertArgument(
        Number.isInteger(desc.clearStencil) && desc.clearStencil >= 0,
        'clearStencil 必须是非负整数',
        '传入模板清除值',
      );
    }

    const primaryTargetId = desc.targets[0];
    if (primaryTargetId === undefined) {
      // validateTargetCount 已拒绝空数组；这里只是满足类型收窄。
      throw new EngineError('INVALID_ARGUMENT', 'Pass 至少需要一个 RenderTarget', {
        hint: 'PassDesc.targets 不能为空',
      });
    }
    const target = this.host.resolvePassTarget(primaryTargetId);
    const gl = this.host.gl;

    // Pass 开始默认状态（ADR-0019 §1 / §2）：绑定目标 FBO、整目标 viewport、关闭 scissor。
    gl.bindFramebuffer(FRAMEBUFFER, target.framebuffer);
    gl.viewport(0, 0, target.width, target.height);
    gl.disable(SCISSOR_TEST);

    let clearMask = 0;
    if (desc.clearColor !== undefined) {
      const [red, green, blue, alpha] = desc.clearColor;
      gl.clearColor(red, green, blue, alpha);
      clearMask |= COLOR_BUFFER_BIT;
    }
    if (desc.clearDepth !== undefined) {
      gl.clearDepth(desc.clearDepth);
      clearMask |= DEPTH_BUFFER_BIT;
    }
    if (desc.clearStencil !== undefined) {
      gl.clearStencil(desc.clearStencil);
      clearMask |= STENCIL_BUFFER_BIT;
    }
    if (clearMask !== 0) {
      // 清除时颜色掩码视为全开（ADR-0019 §2）。
      gl.colorMask(true, true, true, true);
      const hasDepthClear = desc.clearDepth !== undefined;
      let previousDepthMask = true;
      if (hasDepthClear) {
        // 清除深度时临时打开 depthMask，清除后恢复之前的深度写入状态。
        previousDepthMask = this.host.getDepthMask();
        this.host.setDepthMask(true);
      }
      gl.clear(clearMask);
      if (hasDepthClear) {
        this.host.setDepthMask(previousDepthMask);
      }
    }

    const pass = new WebGL2PassEncoder(this.host, primaryTargetId, target.framebuffer);
    this.activePass = pass;
    return pass;
  }

  endPass(): void {
    this.host.assertContextAlive();
    if (this.activePass === null) {
      throw new EngineError('INVALID_STATE', '没有进行中的 Pass，无法 endPass', {
        hint: 'endPass 必须与 beginPass 成对调用',
      });
    }
    this.activePass.close();
    this.activePass = null;
  }

  complete(): void {
    this.host.assertContextAlive();
    if (this.activePass !== null) {
      throw new EngineError('INVALID_STATE', '帧内仍有 Pass 未 endPass，不能 submit', {
        hint: '先调用 FrameEncoder.endPass()',
      });
    }
    if (this.aborted) {
      throw new EngineError('INVALID_STATE', 'FrameEncoder 已经中止，不能 submit', {
        hint: '被 abortFrame 丢弃的帧不会再被提交；下一帧请重新 beginFrame()',
      });
    }
    if (this.submitted) {
      throw new EngineError('INVALID_STATE', 'FrameEncoder 已经提交', {
        hint: '每帧只能 submit 一次',
      });
    }
    this.submitted = true;
  }

  /** 丢弃未提交帧（ADR-0017）：WebGL2 已发出的 GL 命令不回滚（best-effort）。 */
  discard(): void {
    this.host.assertContextAlive();
    if (this.activePass !== null) {
      throw new EngineError('INVALID_STATE', '帧内仍有 Pass 未 endPass，不能 abortFrame', {
        hint: '先调用 FrameEncoder.endPass()，再 abortFrame()',
      });
    }
    if (this.submitted) {
      throw new EngineError('INVALID_STATE', 'FrameEncoder 已经提交，不能 abortFrame', {
        hint: '已提交的帧只能 present()；abortFrame 只丢弃尚未提交的帧',
      });
    }
    if (this.aborted) {
      throw new EngineError('INVALID_STATE', 'FrameEncoder 已经中止，不能重复 abortFrame', {
        hint: '每帧只能 abortFrame 一次',
      });
    }
    this.aborted = true;
  }
}

class WebGL2PassEncoder implements PassEncoder {
  private closed = false;
  private pipeline: WebGL2PipelineState | null = null;
  private readonly boundBindGroups = new Map<number, BoundBindGroup>();
  private readonly vertexBuffers = new Map<number, VertexBufferBinding>();
  private indexBuffer: IndexBufferBinding | null = null;
  /** 当前已绑定的 FBO（用于检测 Pass 进行中目标 resize 后的重绑）。 */
  private boundFramebuffer: GLFramebuffer | null;

  constructor(
    private readonly host: WebGL2DrawHost,
    /** 当前 Pass 主目标 id；视口换算与 FBO 重绑按目标的**当前**状态解析（ADR-0019 §1）。 */
    private readonly primaryTargetId: RenderTargetId,
    initialFramebuffer: GLFramebuffer | null,
  ) {
    this.boundFramebuffer = initialFramebuffer;
  }

  setPipeline(pipeline: PipelineHandle): void {
    this.assertAliveOpen();
    const state = this.host.getPipeline(pipeline);
    const layouts = state.bindGroupLayouts;
    for (const [index, bound] of this.boundBindGroups) {
      const expected = layouts[index];
      if (expected === undefined) {
        throw new EngineError(
          'INVALID_ARGUMENT',
          `已绑定的 bind group 槽位 ${index} 超出管线声明的布局数量 ${layouts.length}`,
          {
            details: { index, pipelineLayoutCount: layouts.length },
            hint: '切换到布局数量足够的新管线，或先按新管线重新绑定 BindGroup',
          },
        );
      }
      if (expected !== bound.layout) {
        throw new EngineError(
          'INVALID_ARGUMENT',
          `bind group 槽位 ${index} 的 layout #${bound.layout} 与管线声明的 layout #${expected} 不匹配`,
          {
            details: { index, bindGroupLayout: bound.layout, pipelineLayout: expected },
            hint: '按 pipeline.bindGroupLayouts 的顺序绑定匹配的 BindGroup',
          },
        );
      }
    }
    this.pipeline = state;
    this.applyPipelineState(state);
  }

  setBindGroup(index: number, bindGroup: BindGroupHandle): void {
    this.assertAliveOpen();
    assertArgument(
      Number.isInteger(index) && index >= 0 && index < this.host.limits.maxBindGroups,
      `BindGroup 索引 ${String(index)} 越界（maxBindGroups=${this.host.limits.maxBindGroups}）`,
      `index 必须是 0–${this.host.limits.maxBindGroups - 1} 的整数`,
    );
    const group = this.host.getBindGroup(bindGroup);
    if (this.pipeline !== null) {
      const expected = this.pipeline.bindGroupLayouts[index];
      if (expected === undefined) {
        throw new EngineError(
          'INVALID_ARGUMENT',
          `bind group 槽位 ${index} 未在管线中声明（管线共声明 ${this.pipeline.bindGroupLayouts.length} 个布局）`,
          {
            details: { index, pipelineLayoutCount: this.pipeline.bindGroupLayouts.length },
            hint: '只能绑定 pipeline.bindGroupLayouts 声明范围内的槽位',
          },
        );
      }
      if (expected !== group.layout) {
        throw new EngineError(
          'INVALID_ARGUMENT',
          `bind group 槽位 ${index} 的 layout #${group.layout} 与管线声明的 layout #${expected} 不匹配`,
          {
            details: { index, bindGroupLayout: group.layout, pipelineLayout: expected },
            hint: '传入与该管线 layout 声明一致的 BindGroup',
          },
        );
      }
    }
    this.boundBindGroups.set(index, { handle: bindGroup, layout: group.layout });
  }

  setViewport(x: number, y: number, width: number, height: number): void {
    this.assertAliveOpen();
    assertFiniteNumber(x, 'viewport.x');
    assertFiniteNumber(y, 'viewport.y');
    assertFiniteNumber(width, 'viewport.width');
    assertFiniteNumber(height, 'viewport.height');
    assertArgument(
      width > 0 && height > 0,
      `viewport 宽高必须 > 0，收到 ${width}×${height}`,
      'width / height 必须是正数',
    );
    this.host.gl.viewport(x, this.toGlY(y, height), width, height);
  }

  setScissorRect(x: number, y: number, width: number, height: number): void {
    this.assertAliveOpen();
    assertFiniteNumber(x, 'scissor.x');
    assertFiniteNumber(y, 'scissor.y');
    assertFiniteNumber(width, 'scissor.width');
    assertFiniteNumber(height, 'scissor.height');
    assertArgument(
      width >= 0 && height >= 0,
      `scissor 宽高必须 >= 0，收到 ${width}×${height}`,
      'width / height 不能为负数',
    );
    this.host.gl.scissor(x, this.toGlY(y, height), width, height);
    this.host.gl.enable(SCISSOR_TEST);
  }

  setVertexBuffer(slot: number, buffer: BufferHandle, offsetBytes = 0): void {
    this.assertAliveOpen();
    assertArgument(
      Number.isInteger(slot) && slot >= 0 && slot < this.host.limits.maxVertexBuffers,
      `顶点缓冲槽位 ${String(slot)} 越界（maxVertexBuffers=${this.host.limits.maxVertexBuffers}）`,
      `slot 必须是 0–${this.host.limits.maxVertexBuffers - 1} 的整数`,
    );
    const resource = this.host.getBuffer(buffer);
    assertArgument(
      resource.usage.includes('vertex'),
      "setVertexBuffer 绑定的 Buffer 缺少 'vertex' 用途",
      "setVertexBuffer 要求 Buffer 创建时 usage 含 'vertex'",
    );
    assertNonNegativeInteger(offsetBytes, 'offsetBytes');
    assertArgument(
      offsetBytes % 4 === 0,
      `setVertexBuffer.offsetBytes ${offsetBytes} 未 4 字节对齐`,
      'offsetBytes 必须是 4 的倍数（WebGPU / WebGL2 共同子集）',
    );
    this.vertexBuffers.set(slot, { handle: buffer, offsetBytes });
  }

  setIndexBuffer(buffer: BufferHandle, format: IndexFormat, offsetBytes = 0): void {
    this.assertAliveOpen();
    const resource = this.host.getBuffer(buffer);
    assertArgument(
      resource.usage.includes('index'),
      "setIndexBuffer 绑定的 Buffer 缺少 'index' 用途",
      "setIndexBuffer 要求 Buffer 创建时 usage 含 'index'",
    );
    assertArgument(
      INDEX_FORMATS.includes(format),
      `不支持的索引格式: ${String(format)}`,
      `可用值：${INDEX_FORMATS.join(' / ')}`,
    );
    assertIndexBufferOffset(format, offsetBytes);
    this.indexBuffer = { handle: buffer, format, offsetBytes };
  }

  draw(
    vertexCount: number,
    instanceCount = 1,
    firstVertex = 0,
    firstInstance = 0,
  ): void {
    this.assertAliveOpen();
    this.assertDrawReady();
    assertNonNegativeInteger(vertexCount, 'vertexCount');
    assertNonNegativeInteger(instanceCount, 'instanceCount');
    assertNonNegativeInteger(firstVertex, 'firstVertex');
    assertNonNegativeInteger(firstInstance, 'firstInstance');

    const vertexInputs = this.resolveVertexBuffers(
      'draw',
      firstVertex,
      vertexCount,
      firstInstance,
      instanceCount,
    );
    const bindings = this.resolveDrawBindings();

    if (vertexCount === 0 || instanceCount === 0) return;

    this.applyVertexInputs(vertexInputs, false, 0, firstInstance);
    this.applyDrawBindings(bindings);
    this.syncFramebuffer();

    const gl = this.host.gl;
    const mode = primitiveTopologyToGL(this.requirePipeline().options.primitive);
    if (instanceCount === 1) {
      gl.drawArrays(mode, firstVertex, vertexCount);
    } else {
      gl.drawArraysInstanced(mode, firstVertex, vertexCount, instanceCount);
    }
  }

  drawIndexed(
    indexCount: number,
    instanceCount = 1,
    firstIndex = 0,
    baseVertex = 0,
    firstInstance = 0,
  ): void {
    this.assertAliveOpen();
    this.assertDrawReady();
    assertNonNegativeInteger(indexCount, 'indexCount');
    assertNonNegativeInteger(instanceCount, 'instanceCount');
    assertNonNegativeInteger(firstIndex, 'firstIndex');
    assertNonNegativeInteger(baseVertex, 'baseVertex');
    assertNonNegativeInteger(firstInstance, 'firstInstance');

    if (this.indexBuffer === null) {
      throw new EngineError('INVALID_STATE', 'drawIndexed 之前必须先 setIndexBuffer', {
        hint: '先调用 setIndexBuffer(buffer, format, offsetBytes)',
      });
    }
    const indexBuffer = this.indexBuffer;
    const indexSize = indexFormatByteSize(indexBuffer.format);
    const indexBufferState = this.host.getBuffer(indexBuffer.handle);
    const requiredIndexBytes =
      indexBuffer.offsetBytes + (firstIndex + indexCount) * indexSize;
    assertArgument(
      requiredIndexBytes <= indexBufferState.size,
      `drawIndexed 索引缓冲越界：需要 ${requiredIndexBytes} 字节（offset ${indexBuffer.offsetBytes} + (firstIndex ${firstIndex} + indexCount ${indexCount}) × ${indexSize}），buffer.size ${indexBufferState.size}`,
      '缩小索引绘制范围或创建更大的索引 Buffer',
    );

    // 已知限制：命令流不读回索引值，只能校验最小顶点（baseVertex）处的访问范围。
    const vertexInputs = this.resolveVertexBuffers(
      'drawIndexed',
      baseVertex,
      indexCount > 0 ? 1 : 0,
      firstInstance,
      instanceCount,
    );
    const bindings = this.resolveDrawBindings();

    if (indexCount === 0 || instanceCount === 0) return;

    this.applyVertexInputs(vertexInputs, true, baseVertex, firstInstance);
    this.applyDrawBindings(bindings);
    this.syncFramebuffer();

    const gl = this.host.gl;
    // ELEMENT_ARRAY_BUFFER 绑定属于 VAO 状态，必须在 VAO 绑定后设置。
    gl.bindBuffer(ELEMENT_ARRAY_BUFFER, requireBufferForTarget(indexBufferState, 'index'));
    const mode = primitiveTopologyToGL(this.requirePipeline().options.primitive);
    const offset = indexBuffer.offsetBytes + firstIndex * indexSize;
    const type = indexFormatToGLType(indexBuffer.format);
    if (instanceCount === 1) {
      gl.drawElements(mode, indexCount, type, offset);
    } else {
      gl.drawElementsInstanced(mode, indexCount, type, offset, instanceCount);
    }
  }

  close(): void {
    this.closed = true;
  }

  private toGlY(y: number, height: number): number {
    // 每次换算按目标当前高度：Pass 进行中目标 resize 后仍符合「当前 Pass 写目标」（ADR-0019 §1）。
    const targetHeight = this.host.resolvePassTarget(this.primaryTargetId).height;
    return targetHeight - y - height;
  }

  /**
   * 目标 resize 会替换离屏 FBO；在下一次绘制前把帧缓冲重绑到最新 FBO。
   * 目标已销毁时由 `resolvePassTarget` 抛 `NOT_FOUND`，不向已释放 FBO 绘制。
   */
  private syncFramebuffer(): void {
    const target = this.host.resolvePassTarget(this.primaryTargetId);
    if (target.framebuffer === this.boundFramebuffer) return;
    this.host.gl.bindFramebuffer(FRAMEBUFFER, target.framebuffer);
    this.boundFramebuffer = target.framebuffer;
  }

  private assertAliveOpen(): void {
    this.host.assertContextAlive();
    this.assertOpen();
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new EngineError('INVALID_STATE', 'PassEncoder 已结束，不能再发出指令', {
        hint: '在 endPass 之后再 setPipeline / setBindGroup / setViewport / draw 是无效的',
      });
    }
  }

  private requirePipeline(): WebGL2PipelineState {
    if (this.pipeline === null) {
      throw new EngineError('INVALID_STATE', 'draw 之前必须先 setPipeline', {
        hint: '先 setPipeline(pipelineHandle)',
      });
    }
    return this.pipeline;
  }

  private assertDrawReady(): void {
    this.assertOpen();
    const pipeline = this.requirePipeline();
    for (let index = 0; index < pipeline.bindGroupLayouts.length; index += 1) {
      if (this.boundBindGroups.has(index)) continue;
      throw new EngineError(
        'INVALID_STATE',
        `draw 前必须为管线声明的 bind group 槽位 ${index} 调用 setBindGroup`,
        {
          details: { index, pipelineLayoutCount: pipeline.bindGroupLayouts.length },
          hint: '管线的每个 bindGroupLayout 都必须先绑定对应的 BindGroup',
        },
      );
    }
    for (const layout of pipeline.vertexBuffers) {
      if (this.vertexBuffers.has(layout.slot)) continue;
      throw new EngineError(
        'INVALID_STATE',
        `draw 前必须为管线声明的 vertex buffer 槽位 ${layout.slot} 调用 setVertexBuffer`,
        {
          details: {
            slot: layout.slot,
            declaredSlots: pipeline.vertexBuffers.map((item) => item.slot),
          },
          hint: '管线的每个 vertexBuffers.slot 都必须先用 setVertexBuffer 设置',
        },
      );
    }
  }

  private applyPipelineState(state: WebGL2PipelineState): void {
    const gl = this.host.gl;
    const { options } = state;
    gl.useProgram(state.glProgram);
    // 正面绕序固定为 CCW（ADR-0019 §3）。
    gl.frontFace(CCW);

    const blend = blendModeToGL(options.blend);
    if (blend.enabled) {
      gl.enable(BLEND);
      gl.blendEquation(FUNC_ADD);
      gl.blendFuncSeparate(blend.srcRGB, blend.dstRGB, blend.srcAlpha, blend.dstAlpha);
    } else {
      gl.disable(BLEND);
    }

    const cull = cullModeToGL(options.cullMode);
    if (cull.face !== null) {
      gl.enable(CULL_FACE);
      gl.cullFace(cull.face);
    } else {
      gl.disable(CULL_FACE);
    }

    if (options.depthTest) {
      gl.enable(DEPTH_TEST);
      gl.depthFunc(LESS);
    } else {
      gl.disable(DEPTH_TEST);
    }
    this.host.setDepthMask(options.depthWrite);
  }

  /**
   * 解析顶点缓冲并校验本次 draw 的访问范围（与 Null 的边界规则一致）。
   */
  private resolveVertexBuffers(
    context: string,
    firstVertexElement: number,
    vertexElementCount: number,
    firstInstance: number,
    instanceCount: number,
  ): readonly ResolvedVertexBuffer[] {
    const pipeline = this.requirePipeline();
    const resolved: ResolvedVertexBuffer[] = [];
    for (const layout of pipeline.vertexBuffers) {
      const binding = this.vertexBuffers.get(layout.slot);
      if (binding === undefined) {
        throw new EngineError(
          'INVALID_STATE',
          `draw 前必须为管线声明的 vertex buffer 槽位 ${layout.slot} 调用 setVertexBuffer`,
          { hint: '管线的每个 vertexBuffers.slot 都必须先用 setVertexBuffer 设置' },
        );
      }
      const buffer = this.host.getBuffer(binding.handle);
      if (layout.stepMode === 'instance') {
        this.assertVertexBufferRange(
          context,
          layout,
          binding,
          buffer.size,
          firstInstance,
          instanceCount,
        );
      } else {
        this.assertVertexBufferRange(
          context,
          layout,
          binding,
          buffer.size,
          firstVertexElement,
          vertexElementCount,
        );
      }
      resolved.push({ layout, binding, buffer });
    }
    return resolved;
  }

  /** 与 NullPassEncoder.assertVertexBufferRange 同一规则（ADR-0019 §4）。 */
  private assertVertexBufferRange(
    context: string,
    layout: PipelineVertexBufferLayout,
    binding: VertexBufferBinding,
    bufferSize: number,
    firstElement: number,
    elementCount: number,
  ): void {
    const base = binding.offsetBytes;
    assertArgument(
      base <= bufferSize,
      `${context} 的顶点缓冲 slot ${layout.slot} offsetBytes ${base} 超过 buffer.size ${bufferSize}`,
      '缩小 offsetBytes 或创建更大的顶点 Buffer',
    );
    if (layout.attributes.length === 0 || elementCount === 0) return;
    let maxAttributeEnd = 0;
    for (const attribute of layout.attributes) {
      maxAttributeEnd = Math.max(
        maxAttributeEnd,
        attribute.offset + VERTEX_FORMAT_BYTE_SIZES[attribute.format],
      );
    }
    const requiredBytes =
      base + (firstElement + elementCount - 1) * layout.arrayStride + maxAttributeEnd;
    assertArgument(
      requiredBytes <= bufferSize,
      `${context} 顶点缓冲越界：slot ${layout.slot} 需要 ${requiredBytes} 字节（offset ${base}，stepMode ${layout.stepMode}，stride ${layout.arrayStride}，元素 [${firstElement}, ${firstElement + elementCount})），buffer.size ${bufferSize}`,
      '缩小 first* / count、减小 offsetBytes，或创建更大的顶点 Buffer',
    );
  }

  /**
   * draw 时按 BindingPlan 解析 BindGroup（ADR-0019 §7）。
   *
   * 纯描述不钉住资源：任何已销毁的 Buffer / Sampler / 目标颜色纹理都显式报
   * `NOT_FOUND`；UBO 绑定范围不足 block 大小时报 `INVALID_ARGUMENT`。
   */
  private resolveDrawBindings(): ResolvedDrawBindings {
    const pipeline = this.requirePipeline();
    const groupCache = new Map<number, WebGL2BindGroupState>();
    const getGroup = (index: number): WebGL2BindGroupState => {
      const cached = groupCache.get(index);
      if (cached !== undefined) return cached;
      const bound = this.boundBindGroups.get(index);
      if (bound === undefined) {
        throw new EngineError(
          'INVALID_STATE',
          `draw 前必须为管线声明的 bind group 槽位 ${index} 调用 setBindGroup`,
          { hint: '管线的每个 bindGroupLayout 都必须先绑定对应的 BindGroup' },
        );
      }
      const state = this.host.getBindGroup(bound.handle);
      groupCache.set(index, state);
      return state;
    };

    const uniformBlocks: ResolvedUniformBinding[] = [];
    for (const block of pipeline.bindingPlan.uniformBlocks) {
      const group = getGroup(block.group);
      const entry = group.entries.get(block.binding);
      if (entry === undefined || entry.kind !== 'buffer' || entry.entryKind !== 'uniform-buffer') {
        throw new EngineError(
          'INVALID_ARGUMENT',
          `group ${block.group} binding ${block.binding} 未解析到 uniform buffer 绑定（uniform block "${block.glslName}"）`,
          { hint: '确认 BindGroup 条目与 BindGroupLayout / shader binding meta 一致' },
        );
      }
      assertArgument(
        entry.sizeBytes >= block.dataSizeBytes,
        `group ${block.group} binding ${block.binding} 的 uniform buffer 绑定范围 ${entry.sizeBytes} 字节小于 uniform block "${block.glslName}" 的 UNIFORM_BLOCK_DATA_SIZE=${block.dataSizeBytes}`,
        '扩大 BindGroup 中该 buffer 条目的 sizeBytes，使绑定范围覆盖整个 uniform block（ADR-0019 §7）',
      );
      const buffer = this.host.getBuffer(entry.handle);
      uniformBlocks.push({
        block,
        buffer,
        offsetBytes: entry.offsetBytes,
        sizeBytes: entry.sizeBytes,
      });
    }

    const textures: ResolvedTextureBinding[] = [];
    for (const planned of pipeline.bindingPlan.textures) {
      const group = getGroup(planned.group);
      const textureEntry = group.entries.get(planned.binding);
      if (
        textureEntry === undefined ||
        textureEntry.kind !== 'texture' ||
        textureEntry.entryKind !== 'texture'
      ) {
        throw new EngineError(
          'INVALID_ARGUMENT',
          `group ${planned.group} binding ${planned.binding} 未解析到 texture 绑定（texture "${planned.glslName}"）`,
          { hint: '确认 BindGroup 条目与 BindGroupLayout / shader binding meta 一致' },
        );
      }
      const texture = this.host.getTexture(textureEntry.handle);
      let glSampler: GLSampler | null = null;
      if (planned.sampler !== undefined) {
        const samplerGroup = getGroup(planned.sampler.group);
        const samplerEntry = samplerGroup.entries.get(planned.sampler.binding);
        if (
          samplerEntry === undefined ||
          samplerEntry.kind !== 'sampler' ||
          samplerEntry.entryKind !== 'sampler'
        ) {
          throw new EngineError(
            'INVALID_ARGUMENT',
            `group ${planned.sampler.group} binding ${planned.sampler.binding} 未解析到 sampler 绑定（texture "${planned.glslName}"）`,
            { hint: '确认 BindGroup 条目与 BindGroupLayout / shader binding meta 一致' },
          );
        }
        glSampler = this.host.getSampler(samplerEntry.handle).glSampler;
      }
      textures.push({ planned, texture, glSampler });
    }

    return { uniformBlocks, textures };
  }

  private applyVertexInputs(
    resolved: readonly ResolvedVertexBuffer[],
    indexed: boolean,
    baseVertex: number,
    firstInstance: number,
  ): void {
    // 全局动态 VAO：首次 draw 创建，之后复用；已启用属性位置由设备跟踪。
    this.host.acquireVertexArray();
    const usedLocations = new Set<number>();
    for (const item of resolved) {
      for (const attribute of item.layout.attributes) {
        usedLocations.add(attribute.shaderLocation);
      }
    }
    this.host.syncVertexAttributes(usedLocations);

    const gl = this.host.gl;
    for (const item of resolved) {
      const { layout, binding, buffer } = item;
      gl.bindBuffer(ARRAY_BUFFER, requireBufferForTarget(buffer, 'vertex'));
      for (const attribute of layout.attributes) {
        // ADR-0019 §6：baseVertex 仅作用于索引绘制的 vertex-step 属性；
        // firstInstance 作用于所有 instance-step 属性；firstVertex 不改指针。
        let offset = binding.offsetBytes + attribute.offset;
        if (layout.stepMode === 'vertex' && indexed) {
          offset += baseVertex * layout.arrayStride;
        }
        if (layout.stepMode === 'instance') {
          offset += firstInstance * layout.arrayStride;
        }
        const format = vertexFormatToGL(attribute.format);
        gl.enableVertexAttribArray(attribute.shaderLocation);
        if (format.integer) {
          gl.vertexAttribIPointer(
            attribute.shaderLocation,
            format.size,
            format.type,
            layout.arrayStride,
            offset,
          );
        } else {
          gl.vertexAttribPointer(
            attribute.shaderLocation,
            format.size,
            format.type,
            false,
            layout.arrayStride,
            offset,
          );
        }
        gl.vertexAttribDivisor(attribute.shaderLocation, layout.stepMode === 'instance' ? 1 : 0);
      }
    }
  }

  private applyDrawBindings(bindings: ResolvedDrawBindings): void {
    const gl = this.host.gl;
    for (const uniform of bindings.uniformBlocks) {
      gl.bindBufferRange(
        UNIFORM_BUFFER,
        uniform.block.bindingPoint,
        requireBufferForTarget(uniform.buffer, 'uniform'),
        uniform.offsetBytes,
        uniform.sizeBytes,
      );
    }
    for (const texture of bindings.textures) {
      const unit = texture.planned.textureUnit;
      gl.activeTexture(TEXTURE0 + unit);
      gl.bindTexture(TEXTURE_2D, texture.texture.glTexture);
      // meta 无 sampler 时必须显式 bindSampler(unit, null)，使用纹理对象自身采样参数（ADR-0019 §7）。
      gl.bindSampler(unit, texture.glSampler);
    }
  }
}
