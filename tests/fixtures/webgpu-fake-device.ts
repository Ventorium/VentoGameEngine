/**
 * WebGPU fake device 测试夹具（仅测试，不进入生产构建）。
 *
 * 用途：给 `WebGPUDeviceLike` 边界、Capability / Limits 探测与求交、以及 G4b-1 的
 * `WebGPUResources` 资源 / 管线 / BindGroup 单测提供一个不依赖 DOM / 浏览器 /
 * 第三方库、可配置、可观察的 fake 设备。
 *
 * 设计要点：
 * - 完整实现 `WebGPUDeviceLike` 的必需成员（`features` / `limits` / `queue` 与同步
 *   `create*` 方法，返回本地 opaque 句柄）；方法参数接受 `Partial<...>` 以兼容
 *   G4a 探针测试里 `createBuffer({})` 一类的空描述符调用；
 * - 可选方法（`createRenderPipelineAsync` / `createComputePipelineAsync` /
 *   `pushErrorScope` / `popErrorScope`）按开关决定是否存在于实例上，以便验证
 *   `asyncPipelineCompile` / `errorScope` 的"方法存在才报告"规则；
 * - `features` 支持数组或 `Set` 两种形态（数组会被冻结复制；`Set` 原样暴露 `has`）；
 * - `limits` 以 WebGPU 规范默认 limits 为基线，可部分覆盖（传 `undefined` 可模拟字段缺失）；
 * - 记录可观察调用：`created`（创建的资源 / 编码器 / 渲染通道句柄 + 描述符，句柄保留
 *   引用、普通对象深拷贝）、`queueCalls`（writeBuffer / writeTexture / submit）、
 *   `destroyed`（buffer / texture 的 destroy 调用）、`commandCalls`（CommandEncoder 创建 /
 *   beginRenderPass / finish）、`renderPassCalls` / `passCalls`（RenderPassEncoder 上的每次
 *   方法调用及参数快照）；纹理句柄的 `createView()` 会创建并记录 `texture-view` 句柄；
 * - 可配置失败：`failNext(kind, error)` 让下一次对应操作抛错、`failOn(kind, error)`
 *   让对应操作持续抛错；构造选项 `failures` 可直接配置持续失败；
 * - 创建方法只返回带品牌字段的不透明句柄 / 最小 stub 编码器，不校验描述符、不模拟 GPU
 *   资源状态；需要真实语义的测试应基于真实设备（证据等级 2+）。
 *
 * 稳定性：`FakeWebGPUDevice` 的必需成员来自 `WebGPUDeviceLike`，配置 API 供后续切片复用，
 * 请尽量保持兼容。
 */

import type { DepthFormat, PixelFormat } from '../../packages/graphics/src/api/render-target';
import {
  WEBGPU_SPEC_LIMIT_DEFAULTS,
  WebGPUTextureUsage,
  pixelFormatToWebGPUFormat,
  type WebGPUBindGroup,
  type WebGPUBindGroupDescriptor,
  type WebGPUBindGroupLayout,
  type WebGPUBindGroupLayoutDescriptor,
  type WebGPUBuffer,
  type WebGPUBufferDescriptor,
  type WebGPUBufferSource,
  type WebGPUCommandBuffer,
  type WebGPUCommandEncoder,
  type WebGPUComputePassEncoder,
  type WebGPUComputePipeline,
  type WebGPUDeviceLike,
  type WebGPUExtent3D,
  type WebGPUHandle,
  type WebGPUImageDataLayout,
  type WebGPULimitsLike,
  type WebGPUObjectKind,
  type WebGPUPipelineLayout,
  type WebGPUPipelineLayoutDescriptor,
  type WebGPUQueueLike,
  type WebGPURenderPassDescriptorInput,
  type WebGPURenderPassEncoder,
  type WebGPURenderPipeline,
  type WebGPURenderPipelineDescriptor,
  type WebGPUSampler,
  type WebGPUSamplerDescriptor,
  type WebGPUScreenProvider,
  type WebGPUShaderModule,
  type WebGPUShaderModuleDescriptor,
  type WebGPUSupportedFeaturesLike,
  type WebGPUTexture,
  type WebGPUTextureCopyDestination,
  type WebGPUTextureDescriptor,
  type WebGPUTextureView,
  type WebGPUTextureViewDescriptor,
} from '../../packages/graphics/src/webgpu';

/**
 * fake 设备默认 limits：WebGPU 规范 `GPUSupportedLimits` 默认值。
 * 不是任何特定宿主（浏览器 / 小游戏）的实测值；测试可覆盖任意字段。
 */
export const FAKE_WEBGPU_DEFAULT_LIMITS: Readonly<Required<WebGPULimitsLike>> =
  WEBGPU_SPEC_LIMIT_DEFAULTS;

/** fake 设备可注入失败的操作品类。 */
export type FakeWebGPUFailureKind =
  | 'buffer'
  | 'texture'
  | 'texture-view'
  | 'sampler'
  | 'shader-module'
  | 'bind-group-layout'
  | 'pipeline-layout'
  | 'bind-group'
  | 'render-pipeline'
  | 'buffer-destroy'
  | 'texture-destroy'
  | 'write-buffer'
  | 'write-texture'
  | 'command-encoder'
  | 'command-buffer'
  | 'render-pass'
  | 'render-pass-end'
  | 'submit';

/** 一次资源创建记录（`created` 数组元素）。 */
export interface FakeWebGPUCreatedRecord {
  readonly id: number;
  readonly kind: WebGPUObjectKind;
  /** 描述符副本（普通对象 / 数组深拷贝；带 `__webgpuObjectKind` 的句柄保持引用）。 */
  readonly descriptor: unknown;
  /** 创建出的 opaque 句柄对象（与返回给调用方的引用相同）。 */
  readonly handle: unknown;
}

/** 一次底层 destroy 记录（`destroyed` 数组元素）。 */
export interface FakeWebGPUDestroyedRecord {
  readonly id: number;
  readonly kind: 'buffer' | 'texture';
  readonly handle: unknown;
}

/** `queue.writeBuffer` 调用记录。 */
export interface FakeWebGPUWriteBufferCall {
  readonly kind: 'writeBuffer';
  readonly buffer: WebGPUBuffer;
  readonly bufferOffset: number;
  readonly data: WebGPUBufferSource;
  readonly dataOffset?: number;
  readonly size?: number;
}

/** `queue.writeTexture` 调用记录。 */
export interface FakeWebGPUWriteTextureCall {
  readonly kind: 'writeTexture';
  readonly destination: WebGPUTextureCopyDestination;
  readonly data: WebGPUBufferSource;
  readonly dataLayout: WebGPUImageDataLayout;
  readonly size: WebGPUExtent3D;
}

/** `queue.submit` 调用记录。 */
export interface FakeWebGPUSubmitCall {
  readonly kind: 'submit';
  readonly commandBuffers: readonly WebGPUCommandBuffer[];
}

export type FakeWebGPUQueueCall =
  | FakeWebGPUWriteBufferCall
  | FakeWebGPUWriteTextureCall
  | FakeWebGPUSubmitCall;

/** `CommandEncoder` 创建 / beginRenderPass / finish 调用记录。 */
export interface FakeWebGPUCommandCall {
  readonly kind: 'createCommandEncoder' | 'beginRenderPass' | 'finish';
  readonly encoder: WebGPUCommandEncoder;
  /** 传给 createCommandEncoder / beginRenderPass / finish 的描述符快照（缺省时省略）。 */
  readonly descriptor?: unknown;
  /** beginRenderPass 创建的 RenderPassEncoder。 */
  readonly pass?: WebGPURenderPassEncoder;
  /** finish 创建的 CommandBuffer。 */
  readonly commandBuffer?: WebGPUCommandBuffer;
}

export type FakeWebGPURenderPassMethod =
  | 'setPipeline'
  | 'setBindGroup'
  | 'setVertexBuffer'
  | 'setIndexBuffer'
  | 'setViewport'
  | 'setScissorRect'
  | 'draw'
  | 'drawIndexed'
  | 'end';

/** RenderPassEncoder 方法调用记录（参数为传入时的快照；句柄保持引用）。 */
export interface FakeWebGPURenderPassCall {
  readonly pass: WebGPURenderPassEncoder;
  readonly method: FakeWebGPURenderPassMethod;
  readonly args: readonly unknown[];
}

/** `FakeWebGPUDevice` 构造选项。 */
export interface FakeWebGPUDeviceOptions {
  /** 支持的 feature 名单；缺省为空数组（不假定任何可选 feature）。 */
  readonly features?: readonly string[] | ReadonlySet<string>;
  /** 覆盖默认 limits（与 `FAKE_WEBGPU_DEFAULT_LIMITS` 浅合并）。 */
  readonly limits?: Partial<WebGPULimitsLike>;
  /**
   * 是否提供 `pushErrorScope` 与 `popErrorScope`；缺省 true。
   * 设为 false 可模拟平台禁用错误作用域（两个方法都不存在）。
   */
  readonly errorScope?: boolean;
  /** 单独覆盖 `pushErrorScope` 是否存在；缺省跟随 `errorScope`。 */
  readonly pushErrorScope?: boolean;
  /** 单独覆盖 `popErrorScope` 是否存在；缺省跟随 `errorScope`。 */
  readonly popErrorScope?: boolean;
  /**
   * 是否提供异步管线编译方法（`createRenderPipelineAsync` /
   * `createComputePipelineAsync`）；缺省 true。设为 false 可模拟平台不支持。
   */
  readonly asyncPipelineCompile?: boolean;
  /** 单独覆盖 `createRenderPipelineAsync` 是否存在；缺省跟随 `asyncPipelineCompile`。 */
  readonly renderPipelineAsync?: boolean;
  /** 单独覆盖 `createComputePipelineAsync` 是否存在；缺省跟随 `asyncPipelineCompile`。 */
  readonly computePipelineAsync?: boolean;
  /** 持续失败的操作品类（键为操作品类，值为抛出值；缺省为 `Error`）。 */
  readonly failures?: Partial<Record<FakeWebGPUFailureKind, unknown>>;
}

function makeHandle<Kind extends WebGPUObjectKind>(kind: Kind): WebGPUHandle<Kind> {
  const handle: WebGPUHandle<Kind> = { __webgpuObjectKind: kind };
  return Object.freeze(handle);
}

function makeComputePassEncoder(): WebGPUComputePassEncoder {
  const encoder: WebGPUComputePassEncoder = {
    __webgpuObjectKind: 'compute-pass-encoder',
    setPipeline: (): void => {},
    setBindGroup: (): void => {},
    dispatchWorkgroups: (): void => {},
    end: (): void => {},
  };
  return Object.freeze(encoder);
}

function trimTrailingUndefined(args: readonly unknown[]): readonly unknown[] {
  let end = args.length;
  while (end > 0 && args[end - 1] === undefined) end -= 1;
  return args.slice(0, end);
}

function isHandleLike(value: object): boolean {
  return typeof (value as { readonly __webgpuObjectKind?: unknown }).__webgpuObjectKind === 'string';
}

/** 复制描述符中的普通对象 / 数组；保留句柄对象（带品牌字段）的引用。 */
function cloneRecordedValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => cloneRecordedValue(item));
  }
  if (value !== null && typeof value === 'object') {
    if (isHandleLike(value)) {
      return value;
    }
    const source = value as Record<string, unknown>;
    const copy: Record<string, unknown> = {};
    for (const key of Object.keys(source)) {
      copy[key] = cloneRecordedValue(source[key]);
    }
    return copy;
  }
  return value;
}

function defaultFailure(kind: FakeWebGPUFailureKind): Error {
  return new Error(`fake WebGPU failure injected: ${kind}`);
}

/**
 * 可配置的 fake WebGPU 设备（实现 `WebGPUDeviceLike`）。
 *
 * 默认代表"具备标准异步管线编译与错误作用域方法、规范默认 limits、无额外 feature"的设备；
 * 小游戏限制（无 MRT、无异步管线、无 errorScope、无 timestamp）由选项覆盖模拟。
 */
export class FakeWebGPUDevice implements WebGPUDeviceLike {
  readonly features: WebGPUSupportedFeaturesLike;
  readonly limits: WebGPULimitsLike;
  readonly queue: WebGPUQueueLike;

  /** 资源创建记录（按调用顺序）。 */
  readonly created: FakeWebGPUCreatedRecord[] = [];
  /** 队列调用记录（writeBuffer / writeTexture / submit，按调用顺序）。 */
  readonly queueCalls: FakeWebGPUQueueCall[] = [];
  /** 底层 destroy 调用记录（buffer / texture）。 */
  readonly destroyed: FakeWebGPUDestroyedRecord[] = [];
  /** CommandEncoder 创建 / beginRenderPass / finish 调用记录。 */
  readonly commandCalls: FakeWebGPUCommandCall[] = [];
  /** RenderPassEncoder 方法调用记录（按调用顺序）。 */
  readonly renderPassCalls: FakeWebGPURenderPassCall[] = [];
  /** `renderPassCalls` 的别名（便于测试按统一命名读取）。 */
  get passCalls(): readonly FakeWebGPURenderPassCall[] {
    return this.renderPassCalls;
  }
  /** `commandCalls` 的别名（CommandEncoder 相关调用记录）。 */
  get commandEncoderCalls(): readonly FakeWebGPUCommandCall[] {
    return this.commandCalls;
  }

  readonly createRenderPipelineAsync?: (
    descriptor: Partial<WebGPURenderPipelineDescriptor>,
  ) => Promise<WebGPURenderPipeline>;
  readonly createComputePipelineAsync?: (descriptor: unknown) => Promise<WebGPUComputePipeline>;
  readonly pushErrorScope?: (filter: string) => Promise<void> | void;
  readonly popErrorScope?: () => Promise<unknown>;

  private nextId = 1;
  private readonly nextFailures = new Map<FakeWebGPUFailureKind, unknown[]>();
  private readonly persistentFailures = new Map<FakeWebGPUFailureKind, unknown>();
  private readonly endedPasses = new WeakSet<WebGPURenderPassEncoder>();

  constructor(options: FakeWebGPUDeviceOptions = {}) {
    const features = options.features;
    if (features === undefined) {
      this.features = Object.freeze([] as const);
    } else if (Array.isArray(features)) {
      this.features = Object.freeze([...(features as readonly string[])]);
    } else {
      this.features = features as unknown as ReadonlySet<string>;
    }

    this.limits = Object.freeze({
      ...FAKE_WEBGPU_DEFAULT_LIMITS,
      ...(options.limits ?? {}),
    });

    const queue: WebGPUQueueLike = {
      writeBuffer: (buffer, bufferOffset, data, dataOffset, size): void => {
        this.maybeFail('write-buffer');
        this.queueCalls.push({
          kind: 'writeBuffer',
          buffer,
          bufferOffset,
          data,
          ...(dataOffset === undefined ? {} : { dataOffset }),
          ...(size === undefined ? {} : { size }),
        });
      },
      writeTexture: (destination, data, dataLayout, size): void => {
        this.maybeFail('write-texture');
        this.queueCalls.push({
          kind: 'writeTexture',
          destination: cloneRecordedValue(destination) as WebGPUTextureCopyDestination,
          data,
          dataLayout: cloneRecordedValue(dataLayout) as WebGPUImageDataLayout,
          size: cloneRecordedValue(size) as WebGPUExtent3D,
        });
      },
      submit: (commandBuffers): void => {
        this.maybeFail('submit');
        this.queueCalls.push({ kind: 'submit', commandBuffers: [...commandBuffers] });
      },
    };
    this.queue = Object.freeze(queue);

    for (const [kind, error] of Object.entries(options.failures ?? {})) {
      if (error !== undefined) {
        this.persistentFailures.set(kind as FakeWebGPUFailureKind, error);
      }
    }

    const enableRenderAsync = options.renderPipelineAsync ?? options.asyncPipelineCompile ?? true;
    const enableComputeAsync = options.computePipelineAsync ?? options.asyncPipelineCompile ?? true;
    if (enableRenderAsync) {
      this.createRenderPipelineAsync = async (
        descriptor: Partial<WebGPURenderPipelineDescriptor>,
      ): Promise<WebGPURenderPipeline> => this.createRenderPipeline(descriptor);
    }
    if (enableComputeAsync) {
      this.createComputePipelineAsync = (_descriptor: unknown) =>
        Promise.resolve(makeHandle('compute-pipeline'));
    }

    const enablePushErrorScope = options.pushErrorScope ?? options.errorScope ?? true;
    const enablePopErrorScope = options.popErrorScope ?? options.errorScope ?? true;
    if (enablePushErrorScope) {
      this.pushErrorScope = (_filter: string) => Promise.resolve();
    }
    if (enablePopErrorScope) {
      this.popErrorScope = () => Promise.resolve(null);
    }
  }

  /** 让下一次指定操作品类抛错（只生效一次）。 */
  failNext(kind: FakeWebGPUFailureKind, error: unknown = defaultFailure(kind)): void {
    const queue = this.nextFailures.get(kind);
    if (queue === undefined) {
      this.nextFailures.set(kind, [error]);
    } else {
      queue.push(error);
    }
  }

  /** 让指定操作品类持续抛错（直到 `clearFailures()`）。 */
  failOn(kind: FakeWebGPUFailureKind, error: unknown = defaultFailure(kind)): void {
    this.persistentFailures.set(kind, error);
  }

  /** 清除所有注入的失败。 */
  clearFailures(): void {
    this.nextFailures.clear();
    this.persistentFailures.clear();
  }

  /** 返回指定种类的全部创建记录。 */
  createdOf(kind: WebGPUObjectKind): readonly FakeWebGPUCreatedRecord[] {
    return this.created.filter((record) => record.kind === kind);
  }

  /** 返回指定种类最近一次创建记录（没有则 undefined）。 */
  lastCreated(kind: WebGPUObjectKind): FakeWebGPUCreatedRecord | undefined {
    for (let index = this.created.length - 1; index >= 0; index -= 1) {
      const record = this.created[index];
      if (record !== undefined && record.kind === kind) {
        return record;
      }
    }
    return undefined;
  }

  createBuffer(descriptor: Partial<WebGPUBufferDescriptor> = {}): WebGPUBuffer {
    this.maybeFail('buffer');
    const id = this.allocateId();
    const handle: WebGPUBuffer = {
      __webgpuObjectKind: 'buffer',
      destroy: (): void => {
        this.maybeFail('buffer-destroy');
        this.destroyed.push({ id, kind: 'buffer', handle });
      },
    };
    Object.freeze(handle);
    this.created.push({
      id,
      kind: 'buffer',
      descriptor: cloneRecordedValue(descriptor),
      handle,
    });
    return handle;
  }

  createTexture(descriptor: Partial<WebGPUTextureDescriptor> = {}): WebGPUTexture {
    this.maybeFail('texture');
    const id = this.allocateId();
    const textureHandle: WebGPUTexture = {
      __webgpuObjectKind: 'texture',
      createView: (viewDescriptor?: WebGPUTextureViewDescriptor): WebGPUTextureView => {
        this.maybeFail('texture-view');
        const viewId = this.allocateId();
        const view = makeHandle('texture-view');
        this.created.push({
          id: viewId,
          kind: 'texture-view',
          descriptor: cloneRecordedValue(viewDescriptor ?? {}),
          handle: view,
        });
        return view;
      },
      destroy: (): void => {
        this.maybeFail('texture-destroy');
        this.destroyed.push({ id, kind: 'texture', handle: textureHandle });
      },
    };
    Object.freeze(textureHandle);
    this.created.push({
      id,
      kind: 'texture',
      descriptor: cloneRecordedValue(descriptor),
      handle: textureHandle,
    });
    return textureHandle;
  }

  createSampler(descriptor: Partial<WebGPUSamplerDescriptor> = {}): WebGPUSampler {
    this.maybeFail('sampler');
    const id = this.allocateId();
    const handle = makeHandle('sampler');
    this.created.push({ id, kind: 'sampler', descriptor: cloneRecordedValue(descriptor), handle });
    return handle;
  }

  createShaderModule(descriptor: Partial<WebGPUShaderModuleDescriptor> = {}): WebGPUShaderModule {
    this.maybeFail('shader-module');
    const id = this.allocateId();
    const handle = makeHandle('shader-module');
    this.created.push({
      id,
      kind: 'shader-module',
      descriptor: cloneRecordedValue(descriptor),
      handle,
    });
    return handle;
  }

  createBindGroupLayout(
    descriptor: Partial<WebGPUBindGroupLayoutDescriptor> = {},
  ): WebGPUBindGroupLayout {
    this.maybeFail('bind-group-layout');
    const id = this.allocateId();
    const handle = makeHandle('bind-group-layout');
    this.created.push({
      id,
      kind: 'bind-group-layout',
      descriptor: cloneRecordedValue(descriptor),
      handle,
    });
    return handle;
  }

  createPipelineLayout(
    descriptor: Partial<WebGPUPipelineLayoutDescriptor> = {},
  ): WebGPUPipelineLayout {
    this.maybeFail('pipeline-layout');
    const id = this.allocateId();
    const handle = makeHandle('pipeline-layout');
    this.created.push({
      id,
      kind: 'pipeline-layout',
      descriptor: cloneRecordedValue(descriptor),
      handle,
    });
    return handle;
  }

  createBindGroup(descriptor: Partial<WebGPUBindGroupDescriptor> = {}): WebGPUBindGroup {
    this.maybeFail('bind-group');
    const id = this.allocateId();
    const handle = makeHandle('bind-group');
    this.created.push({
      id,
      kind: 'bind-group',
      descriptor: cloneRecordedValue(descriptor),
      handle,
    });
    return handle;
  }

  createRenderPipeline(
    descriptor: Partial<WebGPURenderPipelineDescriptor> = {},
  ): WebGPURenderPipeline {
    this.maybeFail('render-pipeline');
    const id = this.allocateId();
    const handle = makeHandle('render-pipeline');
    this.created.push({
      id,
      kind: 'render-pipeline',
      descriptor: cloneRecordedValue(descriptor),
      handle,
    });
    return handle;
  }

  /** 指定 RenderPassEncoder 是否已调用 `end()`。 */
  isRenderPassEnded(pass: WebGPURenderPassEncoder): boolean {
    return this.endedPasses.has(pass);
  }

  createCommandEncoder(descriptor?: unknown): WebGPUCommandEncoder {
    this.maybeFail('command-encoder');
    const id = this.allocateId();
    const descriptorSnapshot =
      descriptor === undefined ? undefined : cloneRecordedValue(descriptor);
    let encoder!: WebGPUCommandEncoder;
    encoder = {
      __webgpuObjectKind: 'command-encoder',
      beginRenderPass: (passDescriptor: WebGPURenderPassDescriptorInput): WebGPURenderPassEncoder =>
        this.beginFakeRenderPass(encoder, passDescriptor),
      beginComputePass: () => makeComputePassEncoder(),
      finish: (finishDescriptor?: unknown): WebGPUCommandBuffer =>
        this.finishFakeCommandBuffer(encoder, finishDescriptor),
    };
    Object.freeze(encoder);
    this.created.push({
      id,
      kind: 'command-encoder',
      descriptor: descriptorSnapshot ?? {},
      handle: encoder,
    });
    this.commandCalls.push({
      kind: 'createCommandEncoder',
      encoder,
      ...(descriptorSnapshot === undefined ? {} : { descriptor: descriptorSnapshot }),
    });
    return encoder;
  }

  private beginFakeRenderPass(
    encoder: WebGPUCommandEncoder,
    descriptorInput: WebGPURenderPassDescriptorInput,
  ): WebGPURenderPassEncoder {
    this.maybeFail('render-pass');
    const id = this.allocateId();
    const descriptor = cloneRecordedValue(descriptorInput);
    let pass!: WebGPURenderPassEncoder;
    const record = (method: FakeWebGPURenderPassMethod, rawArgs: readonly unknown[]): void => {
      this.renderPassCalls.push({
        pass,
        method,
        args: trimTrailingUndefined(rawArgs).map((arg) => cloneRecordedValue(arg)),
      });
    };
    pass = {
      __webgpuObjectKind: 'render-pass-encoder',
      setPipeline: (pipeline): void => {
        record('setPipeline', [pipeline]);
      },
      setBindGroup: (index, bindGroup, dynamicOffsets): void => {
        record(
          'setBindGroup',
          dynamicOffsets === undefined ? [index, bindGroup] : [index, bindGroup, dynamicOffsets],
        );
      },
      setVertexBuffer: (slot, buffer, offset, size): void => {
        record('setVertexBuffer', [slot, buffer, offset, size]);
      },
      setIndexBuffer: (buffer, format, offset, size): void => {
        record('setIndexBuffer', [buffer, format, offset, size]);
      },
      setViewport: (x, y, width, height, minDepth, maxDepth): void => {
        record('setViewport', [x, y, width, height, minDepth, maxDepth]);
      },
      setScissorRect: (x, y, width, height): void => {
        record('setScissorRect', [x, y, width, height]);
      },
      draw: (vertexCount, instanceCount, firstVertex, firstInstance): void => {
        record('draw', [vertexCount, instanceCount, firstVertex, firstInstance]);
      },
      drawIndexed: (
        indexCount,
        instanceCount,
        firstIndex,
        baseVertex,
        firstInstance,
      ): void => {
        record('drawIndexed', [
          indexCount,
          instanceCount,
          firstIndex,
          baseVertex,
          firstInstance,
        ]);
      },
      end: (): void => {
        this.maybeFail('render-pass-end');
        record('end', []);
        this.endedPasses.add(pass);
      },
    };
    Object.freeze(pass);
    this.created.push({
      id,
      kind: 'render-pass-encoder',
      descriptor,
      handle: pass,
    });
    this.commandCalls.push({
      kind: 'beginRenderPass',
      encoder,
      descriptor,
      pass,
    });
    return pass;
  }

  private finishFakeCommandBuffer(
    encoder: WebGPUCommandEncoder,
    descriptor?: unknown,
  ): WebGPUCommandBuffer {
    this.maybeFail('command-buffer');
    const id = this.allocateId();
    const commandBuffer = makeHandle('command-buffer');
    const descriptorSnapshot =
      descriptor === undefined ? undefined : cloneRecordedValue(descriptor);
    this.created.push({
      id,
      kind: 'command-buffer',
      descriptor: descriptorSnapshot ?? {},
      handle: commandBuffer,
    });
    this.commandCalls.push({
      kind: 'finish',
      encoder,
      ...(descriptorSnapshot === undefined ? {} : { descriptor: descriptorSnapshot }),
      commandBuffer,
    });
    return commandBuffer;
  }

  private allocateId(): number {
    const id = this.nextId;
    this.nextId += 1;
    return id;
  }

  private maybeFail(kind: FakeWebGPUFailureKind): void {
    const queue = this.nextFailures.get(kind);
    if (queue !== undefined && queue.length > 0) {
      const error = queue.shift();
      throw error;
    }
    if (this.persistentFailures.has(kind)) {
      throw this.persistentFailures.get(kind);
    }
  }
}

/** `FakeWebGPUScreenProvider` 构造选项。 */
export interface FakeWebGPUScreenProviderOptions {
  readonly width?: number;
  readonly height?: number;
  /** 省略时由设备按缺省 `'RGBA8'` 处理；provider 对象上省略该字段。 */
  readonly format?: PixelFormat;
  /** 省略时由设备按缺省 `null` 处理；provider 对象上省略该字段。 */
  readonly depthFormat?: DepthFormat | null;
  /** 用于创建帧纹理的 fake 设备；省略时内部自建一个。 */
  readonly device?: FakeWebGPUDevice;
  /** 自定义帧纹理工厂（抛错可模拟 provider 获取失败）。 */
  readonly textureFactory?: (provider: FakeWebGPUScreenProvider) => WebGPUTexture;
}

/** 一次 `getCurrentTexture()` 调用记录。 */
export interface FakeWebGPUScreenTextureCall {
  readonly width: number;
  readonly height: number;
}

/**
 * DOM-free fake 屏幕 provider：按当前 width/height 每次返回新的 fake 交换链纹理，
 * 并记录 `getCurrentTexture()` 调用次数与请求时尺寸（用于验证每帧懒获取 / 缓存）。
 */
export class FakeWebGPUScreenProvider implements WebGPUScreenProvider {
  readonly format?: PixelFormat;
  readonly depthFormat?: DepthFormat | null;
  readonly calls: FakeWebGPUScreenTextureCall[] = [];

  private widthValue: number;
  private heightValue: number;
  private readonly device: FakeWebGPUDevice;
  private readonly textureFactory:
    | ((provider: FakeWebGPUScreenProvider) => WebGPUTexture)
    | undefined;

  constructor(options: FakeWebGPUScreenProviderOptions = {}) {
    this.widthValue = options.width ?? 320;
    this.heightValue = options.height ?? 180;
    if (options.format !== undefined) this.format = options.format;
    if (options.depthFormat !== undefined) this.depthFormat = options.depthFormat;
    this.device = options.device ?? new FakeWebGPUDevice();
    this.textureFactory = options.textureFactory;
  }

  get width(): number {
    return this.widthValue;
  }

  get height(): number {
    return this.heightValue;
  }

  setSize(width: number, height: number): void {
    this.widthValue = width;
    this.heightValue = height;
  }

  getCurrentTexture(): WebGPUTexture {
    this.calls.push({ width: this.widthValue, height: this.heightValue });
    if (this.textureFactory !== undefined) {
      return this.textureFactory(this);
    }
    const format = this.format ?? 'RGBA8';
    return this.device.createTexture({
      label: `screen-frame-${this.calls.length}`,
      size: { width: this.widthValue, height: this.heightValue, depthOrArrayLayers: 1 },
      format: pixelFormatToWebGPUFormat(format),
      usage:
        WebGPUTextureUsage.RENDER_ATTACHMENT |
        WebGPUTextureUsage.TEXTURE_BINDING |
        WebGPUTextureUsage.COPY_SRC |
        WebGPUTextureUsage.COPY_DST,
    });
  }
}
