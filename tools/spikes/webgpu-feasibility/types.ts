/**
 * Structural WebGPU types + report contract for the WebGPU feasibility spike.
 *
 * The repository tsconfig uses `lib: ["ES2022"]` (no DOM / WebGPU lib types).
 * Page code reads `navigator.gpu` through `globalThis` with these minimal
 * structural interfaces; no `any` is used anywhere. These are spike-local types,
 * not part of `packages/graphics` (which has its own DOM-free boundary).
 */

export type RgbaTuple = readonly [number, number, number, number];

export interface GpuErrorLike {
  readonly message?: string;
}

export interface GpuBufferLike {
  readonly size?: number;
  readonly usage?: number;
  mapAsync(mode: number, offset?: number, size?: number): Promise<void>;
  getMappedRange(offset?: number, size?: number): ArrayBuffer;
  unmap(): void;
  destroy?(): void;
}

export interface GpuTextureViewLike {
  readonly __ventoTextureView?: never;
}

export interface GpuTextureLike {
  readonly width?: number;
  readonly height?: number;
  readonly format?: string;
  readonly mipLevelCount?: number;
  createView(desc?: Record<string, unknown>): GpuTextureViewLike;
  destroy?(): void;
}

export interface GpuQueueLike {
  submit(commandBuffers: readonly unknown[]): void;
  writeBuffer(
    buffer: GpuBufferLike,
    bufferOffset: number,
    data: ArrayBuffer | ArrayBufferView,
    dataOffset?: number,
    size?: number,
  ): void;
  writeTexture(
    destination: Record<string, unknown>,
    data: ArrayBuffer | ArrayBufferView,
    dataLayout: Record<string, unknown>,
    size: Record<string, unknown>,
  ): void;
}

export interface GpuCompilationMessageLike {
  readonly type?: string;
  readonly message?: string;
  readonly lineNum?: number;
  readonly linePos?: number;
  readonly offset?: number;
  readonly length?: number;
}

export interface GpuCompilationInfoLike {
  readonly messages?: readonly GpuCompilationMessageLike[];
}

export interface GpuShaderModuleLike {
  getCompilationInfo?(): Promise<GpuCompilationInfoLike>;
}

export interface GpuBindGroupLayoutLike {
  readonly __ventoBindGroupLayout?: never;
}

export interface GpuPipelineLayoutLike {
  readonly __ventoPipelineLayout?: never;
}

export interface GpuRenderPipelineLike {
  readonly __ventoRenderPipeline?: never;
}

export interface GpuBindGroupLike {
  readonly __ventoBindGroup?: never;
}

export interface GpuSamplerLike {
  readonly __ventoSampler?: never;
}

export interface GpuRenderPassEncoderLike {
  setPipeline(pipeline: GpuRenderPipelineLike): void;
  setBindGroup(index: number, bindGroup: GpuBindGroupLike, dynamicOffsets?: readonly number[]): void;
  setVertexBuffer(slot: number, buffer: GpuBufferLike, offset?: number, size?: number): void;
  setIndexBuffer(buffer: GpuBufferLike, format: 'uint16' | 'uint32', offset?: number, size?: number): void;
  drawIndexed(
    indexCount: number,
    instanceCount?: number,
    firstIndex?: number,
    baseVertex?: number,
    firstInstance?: number,
  ): void;
  draw(
    vertexCount: number,
    instanceCount?: number,
    firstVertex?: number,
    firstInstance?: number,
  ): void;
  end(): void;
}

export interface GpuCommandEncoderLike {
  beginRenderPass(desc: Record<string, unknown>): GpuRenderPassEncoderLike;
  copyTextureToBuffer(source: Record<string, unknown>, destination: Record<string, unknown>, size: Record<string, unknown>): void;
  copyBufferToBuffer(
    source: GpuBufferLike,
    sourceOffset: number,
    destination: GpuBufferLike,
    destinationOffset: number,
    size: number,
  ): void;
  finish(): unknown;
}

export interface GpuDeviceLike {
  readonly features: unknown;
  readonly limits: Record<string, unknown>;
  readonly queue: GpuQueueLike;
  readonly lost?: Promise<unknown>;
  addEventListener?(type: string, listener: (event: unknown) => void): void;
  pushErrorScope?(filter: string): void;
  popErrorScope?(): Promise<GpuErrorLike | null>;
  createShaderModule(desc: Record<string, unknown>): GpuShaderModuleLike;
  createBindGroupLayout(desc: Record<string, unknown>): GpuBindGroupLayoutLike;
  createPipelineLayout(desc: Record<string, unknown>): GpuPipelineLayoutLike;
  createRenderPipeline(desc: Record<string, unknown>): GpuRenderPipelineLike;
  createRenderPipelineAsync?(desc: Record<string, unknown>): Promise<GpuRenderPipelineLike>;
  createBindGroup(desc: Record<string, unknown>): GpuBindGroupLike;
  createBuffer(desc: Record<string, unknown>): GpuBufferLike;
  createTexture(desc: Record<string, unknown>): GpuTextureLike;
  createSampler(desc: Record<string, unknown>): GpuSamplerLike;
  createCommandEncoder(desc?: Record<string, unknown>): GpuCommandEncoderLike;
  destroy?(): void;
}

export interface GpuAdapterInfoLike {
  readonly vendor?: string;
  readonly architecture?: string;
  readonly device?: string;
  readonly description?: string;
  readonly subgroupMinSize?: number;
  readonly subgroupMaxSize?: number;
  readonly isFallbackAdapter?: boolean;
}

export interface GpuAdapterLike {
  readonly info?: GpuAdapterInfoLike;
  readonly features?: unknown;
  readonly limits?: Record<string, unknown>;
  readonly isFallbackAdapter?: boolean;
  requestDevice(desc?: Record<string, unknown>): Promise<GpuDeviceLike>;
  requestAdapterInfo?(): Promise<GpuAdapterInfoLike>;
}

export interface GpuLike {
  requestAdapter(options?: Record<string, unknown>): Promise<GpuAdapterLike | null>;
  getPreferredCanvasFormat(): string;
  readonly wgslLanguageFeatures?: unknown;
}

export interface GpuCanvasContextLike {
  configure(config: Record<string, unknown>): void;
  unconfigure?(): void;
  getCurrentTexture(): GpuTextureLike;
}

export interface CanvasLike {
  width: number;
  height: number;
  readonly style: Record<string, string>;
  getContext(contextId: string, options?: unknown): unknown;
  addEventListener(type: string, listener: (event: unknown) => void): void;
  remove?(): void;
}

export interface DocumentLike {
  createElement(tagName: string): unknown;
  readonly body: { appendChild(node: unknown): void } | null;
  getElementById?(id: string): { textContent: string | null } | null;
}

export interface BrowserNavigatorLike {
  readonly userAgent?: string;
  readonly gpu?: GpuLike;
}

export interface BrowserGlobalScope {
  readonly navigator?: BrowserNavigatorLike;
  readonly document?: DocumentLike;
  readonly location?: { readonly href?: string };
  __VENTO_WEBGPU_FEASIBILITY_RESULT__?: WebGPUFeasibilityPageResult;
}

export interface CheckRecord {
  readonly name: string;
  readonly category: 'required' | 'observation';
  readonly pass: boolean;
  readonly expected: unknown;
  readonly actual: unknown;
  readonly detail?: string;
}

export interface WebGPUFeasibilityPageResult {
  readonly ok: boolean;
  readonly checks: readonly CheckRecord[];
  readonly facts: Record<string, unknown>;
  readonly canvasFormat: Record<string, unknown>;
  readonly offscreenReadback: Record<string, unknown>;
  readonly uploads: Record<string, unknown>;
  readonly spriteWgsl: Record<string, unknown>;
  readonly pixels: Record<string, unknown>;
  readonly diagnostics: Record<string, unknown>;
  readonly error?: string;
}

export interface ShaderAssetFile {
  readonly name: string;
  readonly bytes: number;
}

export interface ShaderAssetStatus {
  readonly dir: string;
  readonly files: readonly ShaderAssetFile[];
  readonly allWgsl: boolean;
  readonly spriteWgslBytes: number;
}

export interface WebGPUFeasibilityDiagnostics {
  readonly consoleLines: readonly string[];
  readonly exceptions: readonly string[];
}

export interface WebGPUFeasibilityJsonReport {
  readonly spike: 'webgpu-feasibility';
  readonly evidenceLevel: 'headless-browser-webgpu';
  readonly ok: boolean;
  readonly exitCode: number;
  readonly error?: string;
  readonly browser?: { readonly path: string; readonly version: string };
  readonly chromeFlags?: readonly string[];
  readonly headless?: boolean;
  readonly pageUrl?: string;
  readonly shaderAssets?: ShaderAssetStatus;
  readonly bundleBytes?: number;
  readonly durationMs?: number;
  readonly tempDir?: string;
  readonly page?: WebGPUFeasibilityPageResult;
  readonly diagnostics?: WebGPUFeasibilityDiagnostics;
}
