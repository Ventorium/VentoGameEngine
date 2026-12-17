/**
 * WebGPU L0 绘制路径：FrameEncoder / RenderPassEncoder 与 ADR-0019 绘制契约（G4b-2a）。
 *
 * 职责：
 * - 实现 ADR-0017 的帧状态机（`beginFrame → beginPass → endPass → submit → present`，
 *   以及失败路径 `abortFrame`）；WebGPU 延迟提交：submit 时 `CommandEncoder.finish()`
 *   → `Queue.submit([commandBuffer])`，abort 不 finish / 不 submit；
 * - Pass 开始：校验目标 / clear，组装 `WebGPURenderPassDescriptor`（颜色 clearValue /
 *   loadOp / storeOp，深度 / 模板 clear / load），获取原生 RenderPassEncoder，显式设置
 *   整目标 viewport 与等价的整目标 scissor（WebGPU 没有关闭 scissor 的开关）；
 * - PassEncoder：setPipeline / setBindGroup / setVertexBuffer / setIndexBuffer /
 *   setViewport / setScissorRect / draw / drawIndexed，校验与 Null / WebGL2 同一契约；
 * - draw 时按句柄解析 BindGroup（条目存活校验；目标 resize 后重建 native bind group）；
 * - `firstIndex` 原样传给原生 drawIndexed；`baseVertex` / `firstInstance` 归零传原生，
 *   改为对 vertex-step / instance-step 属性做指针偏移仿真（ADR-0019 §6 / ADR-0038）：
 *   使 shader 的 vertex_index / instance_index builtin 在 WebGPU 与 WebGL2 双后端一致
 *   （均不含 baseVertex，instance_index 从 0 起），WebGPU 原生 builtin 不加偏移。
 *
 * 本模块不持有设备资源表；资源查找、目标附件、命令编码器创建通过 `WebGPUFrameHost`
 * 注入，由 `WebGPUDevice` 实现。
 *
 * 已知差异 / 限制（G4b-2a）：
 * - WebGPU `setScissorRect` 使用无符号整数坐标（`GPUIntegerCoordinate`）。引擎共享契约
 *   允许有限数字；本后端在共享校验后额外要求 x/y/width/height 为非负 32 位整数，
 *   对负数 / 小数显式报 `INVALID_ARGUMENT`，不静默取整或钳制。
 * - WebGPU viewport 接受浮点坐标；x/y/width/height 按引擎契约（有限数字，宽高 > 0）
 *   原样传入，minDepth=0 / maxDepth=1；不做 Y 翻转（WebGPU 与引擎同为左上原点）。
 * - RenderPass 的附件在 `beginRenderPass` 时固定：Pass 进行中对目标调用 `resize()`
 *   不会改变当前 native pass 的附件视图（与 WebGL2 的自动重绑不同）；请在 Pass 之间
 *   resize。目标在 Pass 中 destroy 后，后续 draw / viewport 操作报 `NOT_FOUND`。
 * - `clearDepth` / `clearStencil` 需要主目标具备对应附件：无深度附件或格式不含模板
 *   时显式报 `INVALID_ARGUMENT`（不伪造 / 不静默忽略清除请求）。
 * - 不实现 MRT（多目标在设备层被拒绝）、MSAA resolve、mipmap 生成、compute pass。
 */

import { EngineError, assertArgument } from '@ventogame/core';

import type { GraphicsCapabilities } from '../api/capabilities';
import type { FrameEncoder, GraphicsLimits, PassDesc, PassEncoder } from '../api/device';
import type {
  BindGroupHandle,
  BindGroupLayoutHandle,
  BufferHandle,
  PipelineHandle,
} from '../api/handles';
import type { IndexFormat } from '../api/resources';
import type { DepthFormat, PixelFormat, RenderTargetId } from '../api/render-target';
import {
  INDEX_FORMATS,
  INDEX_FORMAT_BYTE_SIZES,
  VERTEX_FORMAT_BYTE_SIZES,
  assertClearColor,
  assertFiniteNumber,
  assertIndexBufferOffset,
  assertNonNegativeInteger,
} from '../api/validation';
import type { PipelineVertexBufferLayout } from '../api/validation';
import type {
  WebGPUBindGroup,
  WebGPUBuffer,
  WebGPUCommandBuffer,
  WebGPUCommandEncoder,
  WebGPUDeviceLike,
  WebGPURenderPassDescriptor,
  WebGPURenderPassEncoder,
} from './context';
import type {
  WebGPUBindGroupInfo,
  WebGPUBufferInfo,
  WebGPUPipelineInfo,
} from './resources';

/** Pass 目标的元数据（仅归属 / 存活校验结果，不触发 GPU 资源获取）。 */
export interface WebGPUPassTargetInfo {
  readonly targetId: RenderTargetId;
  readonly isScreen: boolean;
  readonly width: number;
  readonly height: number;
  readonly colorFormat: PixelFormat;
  readonly depthFormat: DepthFormat | null;
}

/** `beginPass` 的 clear 参数（与 `PassDesc` 同名）。 */
export interface WebGPUPassClearValues {
  readonly clearColor?: readonly [number, number, number, number];
  readonly clearDepth?: number;
  readonly clearStencil?: number;
}

/**
 * 设备注入给绘制路径的宿主接口。
 *
 * 所有资源查找在句柄不存在 / 已销毁时抛 `NOT_FOUND`；类型不符抛 `INVALID_ARGUMENT`。
 */
export interface WebGPUFrameHost {
  readonly device: WebGPUDeviceLike;
  readonly limits: GraphicsLimits;
  readonly caps: GraphicsCapabilities;
  /** 仅校验目标归属 / 存活并返回元数据（NOT_FOUND）。 */
  resolveTargetMetadata(targetId: RenderTargetId): WebGPUPassTargetInfo;
  /** 校验目标数量（空 / 超过 limits / 超过 caps.mrt / 本后端单附件限制）。 */
  validateTargetCount(count: number): void;
  /** 构建 RenderPass 描述符（屏幕目标在此按帧获取当前纹理；可抛错）。 */
  buildRenderPassDescriptor(
    targets: readonly WebGPUPassTargetInfo[],
    clear: WebGPUPassClearValues,
    label?: string,
  ): WebGPURenderPassDescriptor;
  /** 创建命令编码器（包装设备错误为 EngineError）。 */
  createCommandEncoder(): WebGPUCommandEncoder;
  /** 目标存活守卫（目标在 Pass 中 destroy 后抛 NOT_FOUND）。 */
  assertTargetAlive(targetId: RenderTargetId): void;
  getPipelineInfo(handle: PipelineHandle): WebGPUPipelineInfo;
  getBindGroupInfo(handle: BindGroupHandle): WebGPUBindGroupInfo;
  resolveBindGroupForDraw(handle: BindGroupHandle): WebGPUBindGroup;
  getBufferInfo(handle: BufferHandle): WebGPUBufferInfo;
}

/** 原生 WebGPU 调用的错误包装（保留 EngineError，其它异常包装为 INTERNAL）。 */
function invokeNative<T>(operation: string, action: () => T): T {
  let result: T;
  try {
    result = action();
  } catch (error) {
    if (error instanceof EngineError) throw error;
    throw new EngineError('INTERNAL', `WebGPU ${operation} 调用失败`, {
      cause: error,
      details: { operation },
      hint: 'WebGPU 设备 / 编码器抛出了非 EngineError；确认设备状态与描述符，或由适配器转换为 EngineError',
    });
  }
  if (result === null || result === undefined) {
    throw new EngineError('INTERNAL', `WebGPU ${operation} 返回空句柄`, {
      details: { operation },
      hint: 'WebGPU 编码器必须返回有效句柄；检查适配器实现或设备是否已丢失',
    });
  }
  return result;
}

function invokeNativeVoid(operation: string, action: () => void): void {
  try {
    action();
  } catch (error) {
    if (error instanceof EngineError) throw error;
    throw new EngineError('INTERNAL', `WebGPU ${operation} 调用失败`, {
      cause: error,
      details: { operation },
      hint: 'WebGPU 设备 / 编码器抛出了非 EngineError；确认设备状态与描述符，或由适配器转换为 EngineError',
    });
  }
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
  readonly native: WebGPUBuffer;
}

export class WebGPUFrameEncoder implements FrameEncoder {
  private readonly commandEncoder: WebGPUCommandEncoder;
  private activePass: WebGPUConcretePassEncoder | null = null;
  private submitted = false;
  private aborted = false;

  constructor(private readonly host: WebGPUFrameHost) {
    this.commandEncoder = host.createCommandEncoder();
  }

  beginPass(desc: PassDesc): PassEncoder {
    this.assertFrameOpen();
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

    const infos: WebGPUPassTargetInfo[] = [];
    const seen = new Set<RenderTargetId>();
    for (const targetId of desc.targets) {
      const info = this.host.resolveTargetMetadata(targetId);
      assertArgument(
        !seen.has(targetId),
        `Pass 重复写入 RenderTarget #${targetId}`,
        '同一个 Pass 的 targets 不能出现重复目标',
      );
      seen.add(targetId);
      infos.push(info);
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

    const primary = infos[0];
    if (primary === undefined) {
      throw new EngineError('INVALID_ARGUMENT', 'Pass 至少需要一个 RenderTarget', {
        hint: 'PassDesc.targets 不能为空',
      });
    }
    if (desc.clearDepth !== undefined && primary.depthFormat === null) {
      throw new EngineError(
        'INVALID_ARGUMENT',
        `Pass 请求 clearDepth，但 RenderTarget #${primary.targetId} 没有深度附件（depthFormat = null）`,
        {
          details: { targetId: primary.targetId, clearDepth: desc.clearDepth },
          hint: '创建 RenderTarget 时指定 depthFormat，或省略 clearDepth',
        },
      );
    }
    if (desc.clearStencil !== undefined) {
      if (primary.depthFormat === null) {
        throw new EngineError(
          'INVALID_ARGUMENT',
          `Pass 请求 clearStencil，但 RenderTarget #${primary.targetId} 没有深度 / 模板附件（depthFormat = null）`,
          {
            details: { targetId: primary.targetId, clearStencil: desc.clearStencil },
            hint: '创建 RenderTarget 时指定 depthFormat: Depth24Stencil8，或省略 clearStencil',
          },
        );
      }
      if (primary.depthFormat !== 'Depth24Stencil8') {
        throw new EngineError(
          'INVALID_ARGUMENT',
          `Pass 请求 clearStencil，但 RenderTarget #${primary.targetId} 的深度格式 ${primary.depthFormat} 不含模板位`,
          {
            details: { targetId: primary.targetId, depthFormat: primary.depthFormat },
            hint: '使用 Depth24Stencil8 目标清除模板，或省略 clearStencil',
          },
        );
      }
    }

    const descriptor = this.host.buildRenderPassDescriptor(
      infos,
      {
        ...(desc.clearColor === undefined ? {} : { clearColor: desc.clearColor }),
        ...(desc.clearDepth === undefined ? {} : { clearDepth: desc.clearDepth }),
        ...(desc.clearStencil === undefined ? {} : { clearStencil: desc.clearStencil }),
      },
      desc.label,
    );
    const nativePass = invokeNative('CommandEncoder.beginRenderPass', () =>
      this.commandEncoder.beginRenderPass(descriptor),
    );
    try {
      // Pass 开始默认状态（ADR-0019 §1）：整目标 viewport；scissor 设为整目标（等价于关闭裁剪）。
      invokeNativeVoid('RenderPassEncoder.setViewport', () =>
        nativePass.setViewport(0, 0, primary.width, primary.height, 0, 1),
      );
      invokeNativeVoid('RenderPassEncoder.setScissorRect', () =>
        nativePass.setScissorRect(0, 0, primary.width, primary.height),
      );
    } catch (error) {
      // 默认状态设置失败时尽量收尾刚创建的 native pass，避免悬挂编码状态。
      try {
        nativePass.end();
      } catch {
        // 保留原始错误。
      }
      throw error;
    }

    const pass = new WebGPUConcretePassEncoder(this.host, nativePass, primary.targetId);
    this.activePass = pass;
    return pass;
  }

  endPass(): void {
    if (this.activePass === null) {
      throw new EngineError('INVALID_STATE', '没有进行中的 Pass，无法 endPass', {
        hint: 'endPass 必须与 beginPass 成对调用',
      });
    }
    const pass = this.activePass;
    this.activePass = null;
    pass.close();
  }

  /** device.submit 调用：finish → queue.submit；失败时不标记 submitted（仍可 abortFrame）。 */
  complete(): void {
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
    const commandBuffer: WebGPUCommandBuffer = invokeNative('CommandEncoder.finish', () =>
      this.commandEncoder.finish(),
    );
    invokeNativeVoid('Queue.submit', () => {
      this.host.device.queue.submit([commandBuffer]);
    });
    this.submitted = true;
  }

  /** device.abortFrame 调用：丢弃未提交 command encoder（不 finish / 不 submit）。 */
  discard(): void {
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

  private assertFrameOpen(): void {
    if (this.submitted || this.aborted) {
      throw new EngineError(
        'INVALID_STATE',
        this.submitted ? '帧已提交，不能再 beginPass' : '帧已中止，不能再 beginPass',
        { hint: '下一帧请重新 beginFrame()' },
      );
    }
  }
}

class WebGPUConcretePassEncoder implements PassEncoder {
  private closed = false;
  private pipeline: WebGPUPipelineInfo | null = null;
  private readonly boundBindGroups = new Map<number, BoundBindGroup>();
  private readonly nativeBindGroups = new Map<number, WebGPUBindGroup>();
  private readonly vertexBuffers = new Map<number, VertexBufferBinding>();
  private indexBuffer: IndexBufferBinding | null = null;

  constructor(
    private readonly host: WebGPUFrameHost,
    private readonly nativePass: WebGPURenderPassEncoder,
    private readonly primaryTargetId: RenderTargetId,
  ) {}

  setPipeline(pipeline: PipelineHandle): void {
    this.assertAliveOpen();
    const state = this.host.getPipelineInfo(pipeline);
    const target = this.host.resolveTargetMetadata(this.primaryTargetId);
    const options = state.options;
    if (options.colorFormat !== target.colorFormat || options.depthFormat !== target.depthFormat) {
      throw new EngineError(
        'INVALID_ARGUMENT',
        `管线目标格式 (${options.colorFormat}, ${String(options.depthFormat)}) 与 Pass 目标 #${target.targetId} (${target.colorFormat}, ${String(target.depthFormat)}) 不匹配`,
        {
          details: {
            pipelineColorFormat: options.colorFormat,
            pipelineDepthFormat: options.depthFormat,
            targetColorFormat: target.colorFormat,
            targetDepthFormat: target.depthFormat,
          },
          hint: '用与 RenderTarget colorFormat/depthFormat 相同的管线描述符创建管线；不依赖驱动隐式转换',
        },
      );
    }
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
    invokeNativeVoid('RenderPassEncoder.setPipeline', () =>
      this.nativePass.setPipeline(state.native),
    );
  }

  setBindGroup(index: number, bindGroup: BindGroupHandle): void {
    this.assertAliveOpen();
    assertArgument(
      Number.isInteger(index) && index >= 0 && index < this.host.limits.maxBindGroups,
      `BindGroup 索引 ${String(index)} 越界（maxBindGroups=${this.host.limits.maxBindGroups}）`,
      `index 必须是 0–${this.host.limits.maxBindGroups - 1} 的整数`,
    );
    const group = this.host.getBindGroupInfo(bindGroup);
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
    // 仅登记句柄；原生 setBindGroup 延迟到 draw 时：按句柄解析条目存活、必要时重建
    // native BindGroup（目标 resize 后的新视图），再按「变更槽位 → 顶点缓冲 → 索引缓冲
    // → draw」顺序发出原生调用（ADR-0019 §7）。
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
    this.host.assertTargetAlive(this.primaryTargetId);
    // WebGPU 与引擎同为左上原点，无 Y 翻转；minDepth=0 / maxDepth=1。
    invokeNativeVoid('RenderPassEncoder.setViewport', () =>
      this.nativePass.setViewport(x, y, width, height, 0, 1),
    );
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
    // WebGPU setScissorRect 的坐标 / 尺寸是 GPUIntegerCoordinate（无符号 32 位整数）。
    // 引擎共享契约允许有限数字（WebGL2 接受负数 / 小数并由 GL 裁剪）；WebGPU 后端对
    // 无法无损表示的输入显式拒绝，不静默取整或钳制。
    assertScissorCoordinate(x, 'scissor.x');
    assertScissorCoordinate(y, 'scissor.y');
    assertScissorCoordinate(width, 'scissor.width');
    assertScissorCoordinate(height, 'scissor.height');
    this.host.assertTargetAlive(this.primaryTargetId);
    const target = this.host.resolveTargetMetadata(this.primaryTargetId);
    if (
      !Number.isSafeInteger(x + width) ||
      !Number.isSafeInteger(y + height) ||
      x + width > target.width ||
      y + height > target.height
    ) {
      throw new EngineError(
        'INVALID_ARGUMENT',
        `scissor 矩形 [${x}, ${x + width}) × [${y}, ${y + height}) 超出目标 ${target.width}×${target.height}`,
        {
          details: { x, y, width, height, targetWidth: target.width, targetHeight: target.height },
          hint: '把 scissor 限制在 RenderTarget 尺寸内；WebGPU 不静默裁剪越界矩形',
        },
      );
    }
    invokeNativeVoid('RenderPassEncoder.setScissorRect', () =>
      this.nativePass.setScissorRect(x, y, width, height),
    );
  }

  setVertexBuffer(slot: number, buffer: BufferHandle, offsetBytes = 0): void {
    this.assertAliveOpen();
    assertArgument(
      Number.isInteger(slot) && slot >= 0 && slot < this.host.limits.maxVertexBuffers,
      `顶点缓冲槽位 ${String(slot)} 越界（maxVertexBuffers=${this.host.limits.maxVertexBuffers}）`,
      `slot 必须是 0–${this.host.limits.maxVertexBuffers - 1} 的整数`,
    );
    const resource = this.host.getBufferInfo(buffer);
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
    // 仅校验与登记；原生 setVertexBuffer 在 draw 时按管线声明的槽位调用。
    this.vertexBuffers.set(slot, { handle: buffer, offsetBytes });
  }

  setIndexBuffer(buffer: BufferHandle, format: IndexFormat, offsetBytes = 0): void {
    this.assertAliveOpen();
    const resource = this.host.getBufferInfo(buffer);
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
    // 仅校验与登记；原生 setIndexBuffer 在 drawIndexed 时调用。
    this.indexBuffer = { handle: buffer, format, offsetBytes };
  }

  draw(
    vertexCount: number,
    instanceCount = 1,
    firstVertex = 0,
    firstInstance = 0,
  ): void {
    this.assertAliveOpen();
    const pipeline = this.requirePipeline();
    this.assertStructuralReady(pipeline);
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
    const nativeGroups = this.resolveDrawBindings(pipeline);

    if (vertexCount === 0 || instanceCount === 0) return;

    this.host.assertTargetAlive(this.primaryTargetId);
    this.bindNativeBindGroups(nativeGroups);
    // ADR-0019 §6：instance_index 契约是从 0 起（不含 firstInstance）。WebGPU 原生 draw
    // 会把 firstInstance 加进 builtin，故归零 + 对 instance-step 属性做指针偏移仿真，
    // 与 WebGL2 一致。firstVertex 保留原生（契约：非索引 vertex_index = firstVertex + i）。
    this.bindNativeVertexBuffers(vertexInputs, false, 0, firstInstance);
    invokeNativeVoid('RenderPassEncoder.draw', () =>
      this.nativePass.draw(vertexCount, instanceCount, firstVertex, 0),
    );
  }

  drawIndexed(
    indexCount: number,
    instanceCount = 1,
    firstIndex = 0,
    baseVertex = 0,
    firstInstance = 0,
  ): void {
    this.assertAliveOpen();
    const pipeline = this.requirePipeline();
    this.assertStructuralReady(pipeline);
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
    const indexSize = INDEX_FORMAT_BYTE_SIZES[indexBuffer.format];
    const indexBufferInfo = this.host.getBufferInfo(indexBuffer.handle);
    const requiredIndexBytes =
      indexBuffer.offsetBytes + (firstIndex + indexCount) * indexSize;
    assertArgument(
      requiredIndexBytes <= indexBufferInfo.size,
      `drawIndexed 索引缓冲越界：需要 ${requiredIndexBytes} 字节（offset ${indexBuffer.offsetBytes} + (firstIndex ${firstIndex} + indexCount ${indexCount}) × ${indexSize}），buffer.size ${indexBufferInfo.size}`,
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
    const nativeGroups = this.resolveDrawBindings(pipeline);

    if (indexCount === 0 || instanceCount === 0) return;

    this.host.assertTargetAlive(this.primaryTargetId);
    this.bindNativeBindGroups(nativeGroups);
    // ADR-0019 §6：vertex_index 不含 baseVertex、instance_index 从 0 起。WebGPU 原生
    // drawIndexed 会把 baseVertex/firstInstance 加进 builtin，故归零 + 指针偏移仿真，
    // 与 WebGL2 的 applyVertexInputs 语义一致，双后端 builtin 值相同。
    this.bindNativeVertexBuffers(vertexInputs, true, baseVertex, firstInstance);
    invokeNativeVoid('RenderPassEncoder.setIndexBuffer', () =>
      this.nativePass.setIndexBuffer(
        indexBufferInfo.native,
        indexBuffer.format,
        indexBuffer.offsetBytes,
      ),
    );
    invokeNativeVoid('RenderPassEncoder.drawIndexed', () =>
      this.nativePass.drawIndexed(
        indexCount,
        instanceCount,
        firstIndex,
        0,
        0,
      ),
    );
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    invokeNativeVoid('RenderPassEncoder.end', () => this.nativePass.end());
  }

  private assertAliveOpen(): void {
    if (this.closed) {
      throw new EngineError('INVALID_STATE', 'PassEncoder 已结束，不能再发出指令', {
        hint: '在 endPass 之后再 setPipeline / setBindGroup / setViewport / draw 是无效的',
      });
    }
  }

  private requirePipeline(): WebGPUPipelineInfo {
    if (this.pipeline === null) {
      throw new EngineError('INVALID_STATE', 'draw 之前必须先 setPipeline', {
        hint: '先 setPipeline(pipelineHandle)',
      });
    }
    return this.pipeline;
  }

  /** 结构性完整性校验：管线声明的 BindGroup 与 vertex buffer 槽位均已绑定。 */
  private assertStructuralReady(pipeline: WebGPUPipelineInfo): void {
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

  /** 解析管线声明顶点缓冲并校验访问范围（与 Null / WebGL2 同一规则）。 */
  private resolveVertexBuffers(
    context: string,
    firstElement: number,
    elementCount: number,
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
      const buffer = this.host.getBufferInfo(binding.handle);
      if (layout.stepMode === 'instance') {
        assertVertexBufferRange(
          context,
          layout,
          binding,
          buffer.size,
          firstInstance,
          instanceCount,
        );
      } else {
        assertVertexBufferRange(
          context,
          layout,
          binding,
          buffer.size,
          firstElement,
          elementCount,
        );
      }
      resolved.push({
        layout,
        binding,
        native: buffer.native,
      });
    }
    return resolved;
  }

  /** draw 时按句柄解析 BindGroup（条目存活校验 + 目标 resize 后重建 native）。 */
  private resolveDrawBindings(
    pipeline: WebGPUPipelineInfo,
  ): ReadonlyMap<number, WebGPUBindGroup> {
    const nativeGroups = new Map<number, WebGPUBindGroup>();
    for (let index = 0; index < pipeline.bindGroupLayouts.length; index += 1) {
      const bound = this.boundBindGroups.get(index);
      if (bound === undefined) {
        throw new EngineError(
          'INVALID_STATE',
          `draw 前必须为管线声明的 bind group 槽位 ${index} 调用 setBindGroup`,
          { hint: '管线的每个 bindGroupLayout 都必须先绑定对应的 BindGroup' },
        );
      }
      nativeGroups.set(index, this.host.resolveBindGroupForDraw(bound.handle));
    }
    return nativeGroups;
  }

  private bindNativeBindGroups(nativeGroups: ReadonlyMap<number, WebGPUBindGroup>): void {
    for (const [index, native] of nativeGroups) {
      if (this.nativeBindGroups.get(index) === native) continue;
      invokeNativeVoid('RenderPassEncoder.setBindGroup', () =>
        this.nativePass.setBindGroup(index, native),
      );
      this.nativeBindGroups.set(index, native);
    }
  }

  private bindNativeVertexBuffers(
    resolved: readonly ResolvedVertexBuffer[],
    indexed: boolean,
    baseVertex: number,
    firstInstance: number,
  ): void {
    for (const item of resolved) {
      // ADR-0019 §6：以属性指针偏移仿真 baseVertex / firstInstance，使原生 builtin
      // （vertex_index / instance_index）保持 GLSL ES 3.00 语义，与 WebGL2 双后端一致。
      // baseVertex 仅作用于索引绘制的 vertex-step 属性；firstInstance 作用于 instance-step。
      let offset = item.binding.offsetBytes;
      if (item.layout.stepMode === 'vertex' && indexed) {
        offset += baseVertex * item.layout.arrayStride;
      }
      if (item.layout.stepMode === 'instance') {
        offset += firstInstance * item.layout.arrayStride;
      }
      invokeNativeVoid('RenderPassEncoder.setVertexBuffer', () =>
        this.nativePass.setVertexBuffer(item.layout.slot, item.native, offset),
      );
    }
  }
}

function assertScissorCoordinate(value: number, name: string): void {
  assertArgument(
    Number.isInteger(value) && value >= 0 && value <= 0xffff_ffff,
    `${name} 必须是非负 32 位整数（WebGPU scissor 使用 GPUIntegerCoordinate），收到 ${String(value)}`,
    'WebGPU setScissorRect 的坐标 / 尺寸是无符号整数；负数或小数无法无损表示，不静默取整或钳制',
  );
}

/** 与 Null / WebGL2 同一顶点缓冲容量规则（ADR-0019 §4）。 */
function assertVertexBufferRange(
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
