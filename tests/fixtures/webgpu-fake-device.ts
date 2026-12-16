/**
 * WebGPU fake device 测试夹具（仅测试，不进入生产构建）。
 *
 * 用途：给 `WebGPUDeviceLike` 边界、Capability / Limits 探测与求交单测提供一个不依赖 DOM /
 * 浏览器 / 第三方库、可配置的 fake 设备；后续 G4b 也可复用。
 *
 * 设计要点：
 * - 完整实现 `WebGPUDeviceLike` 的必需成员（`features` / `limits` / `queue` 与同步
 *   `create*` 方法，返回本地 opaque 句柄）；
 * - 可选方法（`createRenderPipelineAsync` / `createComputePipelineAsync` /
 *   `pushErrorScope` / `popErrorScope`）按开关决定是否存在于实例上，以便验证
 *   `asyncPipelineCompile` / `errorScope` 的"方法存在才报告"规则；
 * - `features` 支持数组或 `Set` 两种形态（数组会被冻结复制；`Set` 原样暴露 `has`）；
 * - `limits` 以 WebGPU 规范默认 limits 为基线，可部分覆盖（传 `undefined` 可模拟字段缺失）；
 * - 创建方法只返回带品牌字段的不透明句柄 / 最小 stub 编码器，不校验描述符、不模拟 GPU
 *   资源状态；需要真实语义的测试应基于真实设备（证据等级 2+）。
 *
 * 稳定性：`FakeWebGPUDevice` 的必需成员来自 `WebGPUDeviceLike`，配置 API 供后续切片复用，
 * 请尽量保持兼容。
 */

import {
  WEBGPU_SPEC_LIMIT_DEFAULTS,
  type WebGPUBindGroup,
  type WebGPUBindGroupLayout,
  type WebGPUBuffer,
  type WebGPUCommandEncoder,
  type WebGPUComputePassEncoder,
  type WebGPUComputePipeline,
  type WebGPUDeviceLike,
  type WebGPUHandle,
  type WebGPULimitsLike,
  type WebGPUObjectKind,
  type WebGPUQueueLike,
  type WebGPURenderPassEncoder,
  type WebGPURenderPipeline,
  type WebGPUSampler,
  type WebGPUShaderModule,
  type WebGPUSupportedFeaturesLike,
  type WebGPUTexture,
} from '../../packages/graphics/src/webgpu';

/**
 * fake 设备默认 limits：WebGPU 规范 `GPUSupportedLimits` 默认值。
 * 不是任何特定宿主（浏览器 / 小游戏）的实测值；测试可覆盖任意字段。
 */
export const FAKE_WEBGPU_DEFAULT_LIMITS: Readonly<Required<WebGPULimitsLike>> =
  WEBGPU_SPEC_LIMIT_DEFAULTS;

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
}

function makeHandle<Kind extends WebGPUObjectKind>(kind: Kind): WebGPUHandle<Kind> {
  const handle: WebGPUHandle<Kind> = { __webgpuObjectKind: kind };
  return Object.freeze(handle);
}

function makeRenderPassEncoder(): WebGPURenderPassEncoder {
  const encoder: WebGPURenderPassEncoder = {
    __webgpuObjectKind: 'render-pass-encoder',
    setPipeline: (): void => {},
    setBindGroup: (): void => {},
    setVertexBuffer: (): void => {},
    setIndexBuffer: (): void => {},
    setViewport: (): void => {},
    setScissorRect: (): void => {},
    draw: (): void => {},
    drawIndexed: (): void => {},
    end: (): void => {},
  };
  return Object.freeze(encoder);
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

function makeCommandEncoder(): WebGPUCommandEncoder {
  const encoder: WebGPUCommandEncoder = {
    __webgpuObjectKind: 'command-encoder',
    beginRenderPass: () => makeRenderPassEncoder(),
    beginComputePass: () => makeComputePassEncoder(),
    finish: () => makeHandle('command-buffer'),
  };
  return Object.freeze(encoder);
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

  readonly createRenderPipelineAsync?: (descriptor: unknown) => Promise<WebGPURenderPipeline>;
  readonly createComputePipelineAsync?: (descriptor: unknown) => Promise<WebGPUComputePipeline>;
  readonly pushErrorScope?: (filter: string) => Promise<void> | void;
  readonly popErrorScope?: () => Promise<unknown>;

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
      writeBuffer: (): void => {},
      writeTexture: (): void => {},
      submit: (): void => {},
    };
    this.queue = Object.freeze(queue);

    const enableRenderAsync = options.renderPipelineAsync ?? options.asyncPipelineCompile ?? true;
    const enableComputeAsync = options.computePipelineAsync ?? options.asyncPipelineCompile ?? true;
    if (enableRenderAsync) {
      this.createRenderPipelineAsync = (_descriptor: unknown) =>
        Promise.resolve(makeHandle('render-pipeline'));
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

  createBuffer(_descriptor: unknown): WebGPUBuffer {
    return makeHandle('buffer');
  }

  createTexture(_descriptor: unknown): WebGPUTexture {
    return makeHandle('texture');
  }

  createSampler(_descriptor: unknown): WebGPUSampler {
    return makeHandle('sampler');
  }

  createShaderModule(_descriptor: unknown): WebGPUShaderModule {
    return makeHandle('shader-module');
  }

  createBindGroupLayout(_descriptor: unknown): WebGPUBindGroupLayout {
    return makeHandle('bind-group-layout');
  }

  createBindGroup(_descriptor: unknown): WebGPUBindGroup {
    return makeHandle('bind-group');
  }

  createRenderPipeline(_descriptor: unknown): WebGPURenderPipeline {
    return makeHandle('render-pipeline');
  }

  createCommandEncoder(_descriptor?: unknown): WebGPUCommandEncoder {
    return makeCommandEncoder();
  }
}
