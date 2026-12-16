/**
 * VentoGame WebGPU feasibility spike (browser entry, bundled by run.ts).
 *
 * This page is NOT engine code. It uses raw browser WebGPU APIs only (never the
 * `packages/graphics` `WebGPUDevice`) to record real platform facts on the host
 * browser:
 *   1. navigator.gpu / adapter / device / features / limits / errorScope / async pipeline;
 *   2. canvas format compatibility (rgba8unorm vs bgra8unorm) with clear + readback;
 *   3. offscreen RGBA8 render target clear + readback (top-left row order);
 *   4. copyTextureToBuffer / mapAsync details (256-byte row alignment, padding,
 *      sub-region origin, failure path); writeTexture (no 256 alignment) and
 *      writeBuffer (4-byte alignment) behaviour;
 *   5. the real `assets/shaders/sprite-batch.wgsl` source injected at bundle time
 *      (`__VENTO_SPRITE_WGSL__`), compiled by the real WebGPU driver and drawn with
 *      hand-built raw WebGPU descriptors mirroring the engine G4b-1 mapping.
 *
 * Evidence level: level 2 (real headless Chrome WebGPU on this host). It does NOT
 * prove WeChat MiniGame WebGPU / Android WebView / iOS / real-device behaviour, and
 * does NOT exercise the engine `WebGPUDevice` implementation.
 *
 * Checks are tagged `category: 'required'` (must pass for page.ok) or
 * `category: 'observation'` (records platform facts; pass=true when the probe
 * completed, with the actual support/rejection facts in `actual`).
 */

import type {
  BrowserGlobalScope,
  CanvasLike,
  CheckRecord,
  DocumentLike,
  GpuAdapterInfoLike,
  GpuAdapterLike,
  GpuBindGroupLayoutLike,
  GpuBindGroupLike,
  GpuBufferLike,
  GpuCanvasContextLike,
  GpuDeviceLike,
  GpuPipelineLayoutLike,
  GpuRenderPipelineLike,
  GpuSamplerLike,
  GpuShaderModuleLike,
  GpuTextureLike,
  RgbaTuple,
  WebGPUFeasibilityPageResult,
} from './types';

declare const __VENTO_SPRITE_WGSL__: string;

const GPU_BUFFER_USAGE = {
  MAP_READ: 0x0001,
  COPY_SRC: 0x0004,
  COPY_DST: 0x0008,
  INDEX: 0x0010,
  VERTEX: 0x0020,
  UNIFORM: 0x0040,
} as const;

const GPU_TEXTURE_USAGE = {
  COPY_SRC: 0x01,
  COPY_DST: 0x02,
  TEXTURE_BINDING: 0x04,
  RENDER_ATTACHMENT: 0x10,
} as const;

const GPU_SHADER_STAGE = {
  VERTEX: 0x1,
  FRAGMENT: 0x2,
} as const;

const GPU_MAP_MODE_READ = 1;

const TARGET_SIZE = 16;
const CLEAR_COLOR = { r: 0.2, g: 0.4, b: 0.6, a: 1 } as const;
const CLEAR_RGBA: RgbaTuple = [51, 102, 153, 255];
const CANVAS_CLEAR_COLOR = { r: 0.25, g: 0.5, b: 0.75, a: 1 } as const;
const CANVAS_CLEAR_RGBA: RgbaTuple = [64, 128, 191, 255];
const CANVAS_CLEAR_BGRA: RgbaTuple = [191, 128, 64, 255];
const CANVAS_WIDTH = 64;
const CANVAS_HEIGHT = 32;

const LIMIT_NAMES: readonly string[] = [
  'maxColorAttachments',
  'maxTextureDimension2D',
  'maxTextureArrayLayers',
  'maxBindGroups',
  'maxBindingsPerBindGroup',
  'maxVertexAttributes',
  'maxVertexBuffers',
  'maxVertexBufferArrayStride',
  'maxSampledTexturesPerShaderStage',
  'maxUniformBuffersPerShaderStage',
  'maxUniformBufferBindingSize',
  'minUniformBufferOffsetAlignment',
  'maxBufferSize',
  'maxStorageBuffersPerShaderStage',
  'maxComputeWorkgroupStorageSize',
  'maxTextureDimension1D',
  'maxTextureDimension3D',
];

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (isRecord(error) && typeof error.message === 'string') return error.message;
  return String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function field(value: unknown, key: string): unknown {
  if (isRecord(value)) return value[key];
  return undefined;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function asFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function asBoolean(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

function align256(value: number): number {
  return Math.ceil(value / 256) * 256;
}

function readFeatures(features: unknown): string[] {
  if (features === null || features === undefined) return [];
  const iterable = features as { [Symbol.iterator]?: unknown };
  if (typeof iterable[Symbol.iterator] !== 'function') return [];
  const result: string[] = [];
  for (const item of features as Iterable<unknown>) {
    if (typeof item === 'string') result.push(item);
  }
  return result;
}

function readLimits(limits: unknown): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  for (const name of LIMIT_NAMES) {
    out[name] = asFiniteNumber(field(limits, name));
  }
  return out;
}

function extractTightRgba(data: Uint8Array, width: number, height: number, bytesPerRow: number): number[] {
  const rowBytes = width * 4;
  const out: number[] = [];
  for (let y = 0; y < height; y += 1) {
    const base = y * bytesPerRow;
    for (let i = 0; i < rowBytes; i += 1) {
      out.push(data[base + i] ?? 0);
    }
  }
  return out;
}

function samplePixel(
  pixels: readonly number[] | null,
  width: number,
  x: number,
  y: number,
): RgbaTuple | null {
  if (pixels === null) return null;
  const offset = (y * width + x) * 4;
  if (offset < 0 || offset + 4 > pixels.length) return null;
  return [
    pixels[offset] ?? -1,
    pixels[offset + 1] ?? -1,
    pixels[offset + 2] ?? -1,
    pixels[offset + 3] ?? -1,
  ];
}

function colorsMatch(actual: RgbaTuple | null, expected: RgbaTuple, tolerance = 1): boolean {
  if (actual === null) return false;
  for (let channel = 0; channel < 4; channel += 1) {
    const a = actual[channel] ?? -1;
    const e = expected[channel] ?? 0;
    if (Math.abs(a - e) > tolerance) return false;
  }
  return true;
}

function classifyChannels(bytes: readonly number[] | null): string {
  if (bytes === null || bytes.length < 4) return 'missing';
  const r = bytes[0] ?? -1;
  const g = bytes[1] ?? -1;
  const b = bytes[2] ?? -1;
  const a = bytes[3] ?? -1;
  if (r === 64 && g === 128 && b === 191 && a === 255) return 'rgba(R,G,B,A)';
  if (r === 191 && g === 128 && b === 64 && a === 255) return 'bgra(B,G,R,A bytes)';
  return 'other';
}

interface ScopedOutcome<T> {
  readonly value: T | undefined;
  readonly error: string | null;
  readonly threw: string | null;
  readonly scopeSupported: boolean;
}

async function withValidationScope<T>(
  device: GpuDeviceLike,
  fn: () => T | Promise<T>,
): Promise<ScopedOutcome<T>> {
  const scopeSupported =
    typeof device.pushErrorScope === 'function' && typeof device.popErrorScope === 'function';
  let error: string | null = null;
  let threw: string | null = null;
  let value: T | undefined;
  if (scopeSupported) device.pushErrorScope?.('validation');
  try {
    value = await fn();
  } catch (captured) {
    threw = errorMessage(captured);
  }
  if (scopeSupported) {
    try {
      const captured = await device.popErrorScope?.();
      if (captured !== null && captured !== undefined) {
        error = captured.message ?? String(captured);
      }
    } catch (captured) {
      error = `popErrorScope failed: ${errorMessage(captured)}`;
    }
  }
  return { value, error, threw, scopeSupported };
}

interface ReadbackResult {
  readonly ok: boolean;
  readonly validationError: string | null;
  readonly threw: string | null;
  readonly mapError: string | null;
  readonly mapResolved: boolean;
  readonly mapMode: number;
  readonly mapOffset: number;
  readonly mapSize: number;
  readonly bytesPerRow: number;
  readonly bufferSize: number;
  readonly mappedBytes: number;
  readonly width: number;
  readonly height: number;
  readonly rowBytes: number;
  readonly rowPadding: number;
  readonly paddingAllZero: boolean;
  readonly firstRowPaddingSample: readonly number[];
  readonly pixels: readonly number[] | null;
}

async function readTextureRegion(
  device: GpuDeviceLike,
  texture: GpuTextureLike,
  region: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
  options: { readonly bytesPerRow?: number } = {},
): Promise<ReadbackResult> {
  const rowBytes = region.width * 4;
  const bytesPerRow = options.bytesPerRow ?? align256(rowBytes);
  const bufferSize = bytesPerRow * region.height;
  const buffer = device.createBuffer({
    label: 'webgpu-feasibility-readback-buffer',
    size: bufferSize,
    usage: GPU_BUFFER_USAGE.MAP_READ | GPU_BUFFER_USAGE.COPY_DST,
  });
  const scope = await withValidationScope(device, () => {
    const encoder = device.createCommandEncoder({ label: 'webgpu-feasibility-readback-encoder' });
    encoder.copyTextureToBuffer(
      {
        texture,
        mipLevel: 0,
        origin: { x: region.x, y: region.y, z: 0 },
        aspect: 'all',
      },
      { buffer, offset: 0, bytesPerRow, rowsPerImage: region.height },
      { width: region.width, height: region.height, depthOrArrayLayers: 1 },
    );
    device.queue.submit([encoder.finish()]);
    return true;
  });
  let mapResolved = false;
  let mapError: string | null = null;
  let mappedBytes = 0;
  let pixels: number[] | null = null;
  let paddingAllZero = true;
  let firstRowPaddingSample: number[] = [];
  const mapMode = GPU_MAP_MODE_READ;
  const mapOffset = 0;
  const mapSize = bufferSize;
  try {
    await buffer.mapAsync(mapMode, mapOffset, mapSize);
    mapResolved = true;
    const range = buffer.getMappedRange(mapOffset, mapSize);
    const view = new Uint8Array(range);
    mappedBytes = view.byteLength;
    if (mapOffset === 0 && view.byteLength >= bufferSize) {
      pixels = extractTightRgba(view, region.width, region.height, bytesPerRow);
      const sampleEnd = Math.min(bytesPerRow, rowBytes + 8);
      for (let i = rowBytes; i < sampleEnd; i += 1) {
        firstRowPaddingSample.push(view[i] ?? 0);
      }
      for (let y = 0; y < region.height; y += 1) {
        const rowStart = y * bytesPerRow;
        for (let i = rowBytes; i < bytesPerRow; i += 1) {
          if ((view[rowStart + i] ?? 0) !== 0) paddingAllZero = false;
        }
      }
    }
    buffer.unmap();
  } catch (captured) {
    mapError = errorMessage(captured);
    try {
      buffer.unmap();
    } catch {
      // already unmapped
    }
  }
  try {
    buffer.destroy?.();
  } catch {
    // best-effort cleanup
  }
  const ok =
    scope.error === null &&
    scope.threw === null &&
    mapResolved &&
    mapError === null &&
    pixels !== null;
  return {
    ok,
    validationError: scope.error,
    threw: scope.threw,
    mapError,
    mapResolved,
    mapMode,
    mapOffset,
    mapSize,
    bytesPerRow,
    bufferSize,
    mappedBytes,
    width: region.width,
    height: region.height,
    rowBytes,
    rowPadding: bytesPerRow - rowBytes,
    paddingAllZero,
    firstRowPaddingSample,
    pixels,
  };
}

function createOffscreenTexture(
  device: GpuDeviceLike,
  label: string,
  width: number,
  height: number,
  usage: number,
): GpuTextureLike {
  return device.createTexture({
    label,
    size: { width, height, depthOrArrayLayers: 1 },
    format: 'rgba8unorm',
    usage,
    mipLevelCount: 1,
    sampleCount: 1,
    dimension: '2d',
  });
}

async function clearTexture(
  device: GpuDeviceLike,
  texture: GpuTextureLike,
  clearValue: Record<string, number>,
): Promise<{ validationError: string | null; threw: string | null }> {
  const scope = await withValidationScope(device, () => {
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: texture.createView(),
          clearValue,
          loadOp: 'clear',
          storeOp: 'store',
        },
      ],
    });
    pass.end();
    device.queue.submit([encoder.finish()]);
    return true;
  });
  return { validationError: scope.error, threw: scope.threw };
}

interface CanvasReadbackSummary {
  readonly validationError: string | null;
  readonly threw: string | null;
  readonly mapError: string | null;
  readonly mapResolved: boolean;
  readonly bytesPerRow: number;
  readonly bufferSize: number;
  readonly topLeftBytes: RgbaTuple | null;
  readonly centerBytes: RgbaTuple | null;
  readonly bottomRightBytes: RgbaTuple | null;
  readonly channelOrder: string;
  readonly pixels: readonly number[] | null;
}

interface CanvasFormatProbe {
  readonly format: string;
  readonly preferred: boolean;
  readonly canvasWidth: number;
  readonly canvasHeight: number;
  readonly contextCreated: boolean;
  readonly configureScopeSupported: boolean;
  readonly configureError: string | null;
  readonly configureThrew: string | null;
  readonly currentTexture: {
    readonly width: number | null;
    readonly height: number | null;
    readonly format: string | null;
  } | null;
  readonly currentTextureThrew: string | null;
  readonly readback: CanvasReadbackSummary | null;
  readonly readbackThrew: string | null;
}

function byteTuple(bytes: readonly number[] | null, offset: number): RgbaTuple | null {
  if (bytes === null || offset + 4 > bytes.length) return null;
  return [
    bytes[offset] ?? -1,
    bytes[offset + 1] ?? -1,
    bytes[offset + 2] ?? -1,
    bytes[offset + 3] ?? -1,
  ];
}

async function probeCanvasFormat(
  device: GpuDeviceLike,
  doc: DocumentLike,
  format: string,
  preferred: string | null,
): Promise<CanvasFormatProbe> {
  const base: Omit<
    CanvasFormatProbe,
    'contextCreated' | 'configureScopeSupported' | 'configureError' | 'configureThrew' | 'currentTexture' | 'currentTextureThrew' | 'readback' | 'readbackThrew'
  > = {
    format,
    preferred: preferred === format,
    canvasWidth: CANVAS_WIDTH,
    canvasHeight: CANVAS_HEIGHT,
  };
  const canvas = doc.createElement('canvas') as CanvasLike;
  canvas.width = CANVAS_WIDTH;
  canvas.height = CANVAS_HEIGHT;
  canvas.style.width = `${CANVAS_WIDTH}px`;
  canvas.style.height = `${CANVAS_HEIGHT}px`;
  canvas.style.display = 'none';
  doc.body?.appendChild(canvas);
  let context: GpuCanvasContextLike | null = null;
  try {
    const raw = canvas.getContext('webgpu');
    if (raw !== null && raw !== undefined) context = raw as GpuCanvasContextLike;
  } catch {
    context = null;
  }
  if (context === null) {
    try {
      canvas.remove?.();
    } catch {
      // ignore
    }
    return {
      ...base,
      contextCreated: false,
      configureScopeSupported: false,
      configureError: null,
      configureThrew: null,
      currentTexture: null,
      currentTextureThrew: 'canvas.getContext("webgpu") returned null',
      readback: null,
      readbackThrew: null,
    };
  }
  const configureScope = await withValidationScope(device, () => {
    context.configure({
      device,
      format,
      alphaMode: 'opaque',
      usage: GPU_TEXTURE_USAGE.RENDER_ATTACHMENT | GPU_TEXTURE_USAGE.COPY_SRC,
    });
    return true;
  });

  let currentTexture: GpuTextureLike | null = null;
  let currentTextureThrew: string | null = null;
  try {
    currentTexture = context.getCurrentTexture();
  } catch (captured) {
    currentTextureThrew = errorMessage(captured);
  }
  const textureInfo =
    currentTexture === null
      ? null
      : {
          width: asFiniteNumber(currentTexture.width),
          height: asFiniteNumber(currentTexture.height),
          format: asString(currentTexture.format),
        };

  let readback: CanvasReadbackSummary | null = null;
  let readbackThrew: string | null = null;
  if (currentTexture !== null) {
    try {
      const bytesPerRow = align256(CANVAS_WIDTH * 4);
      const bufferSize = bytesPerRow * CANVAS_HEIGHT;
      const buffer = device.createBuffer({
        label: `webgpu-feasibility-canvas-readback-${format}`,
        size: bufferSize,
        usage: GPU_BUFFER_USAGE.MAP_READ | GPU_BUFFER_USAGE.COPY_DST,
      });
      const readScope = await withValidationScope(device, () => {
        const encoder = device.createCommandEncoder();
        const view = currentTexture?.createView();
        const pass = encoder.beginRenderPass({
          colorAttachments: [
            {
              view,
              clearValue: CANVAS_CLEAR_COLOR,
              loadOp: 'clear',
              storeOp: 'store',
            },
          ],
        });
        pass.end();
        encoder.copyTextureToBuffer(
          {
            texture: currentTexture,
            mipLevel: 0,
            origin: { x: 0, y: 0, z: 0 },
            aspect: 'all',
          },
          { buffer, offset: 0, bytesPerRow, rowsPerImage: CANVAS_HEIGHT },
          { width: CANVAS_WIDTH, height: CANVAS_HEIGHT, depthOrArrayLayers: 1 },
        );
        device.queue.submit([encoder.finish()]);
        return true;
      });
      let mapResolved = false;
      let mapError: string | null = null;
      let pixels: number[] | null = null;
      try {
        await buffer.mapAsync(GPU_MAP_MODE_READ, 0, bufferSize);
        mapResolved = true;
        const range = buffer.getMappedRange(0, bufferSize);
        const view = new Uint8Array(range);
        pixels = extractTightRgba(view, CANVAS_WIDTH, CANVAS_HEIGHT, bytesPerRow);
        buffer.unmap();
      } catch (captured) {
        mapError = errorMessage(captured);
        try {
          buffer.unmap();
        } catch {
          // already unmapped
        }
      }
      try {
        buffer.destroy?.();
      } catch {
        // best-effort
      }
      const topLeftBytes = byteTuple(pixels, 0);
      const centerBytes = byteTuple(pixels, ((CANVAS_HEIGHT / 2) * CANVAS_WIDTH + CANVAS_WIDTH / 2) * 4);
      const bottomRightBytes = byteTuple(
        pixels,
        ((CANVAS_HEIGHT - 1) * CANVAS_WIDTH + (CANVAS_WIDTH - 1)) * 4,
      );
      readback = {
        validationError: readScope.error,
        threw: readScope.threw,
        mapError,
        mapResolved,
        bytesPerRow,
        bufferSize,
        topLeftBytes,
        centerBytes,
        bottomRightBytes,
        channelOrder: classifyChannels(topLeftBytes),
        pixels,
      };
    } catch (captured) {
      readbackThrew = errorMessage(captured);
    }
  }

  try {
    context.unconfigure?.();
  } catch {
    // best-effort
  }
  try {
    canvas.remove?.();
  } catch {
    // best-effort
  }
  return {
    ...base,
    contextCreated: true,
    configureScopeSupported: configureScope.scopeSupported,
    configureError: configureScope.error,
    configureThrew: configureScope.threw,
    currentTexture: textureInfo,
    currentTextureThrew,
    readback,
    readbackThrew,
  };
}

function buildQuadVertices(
  uvMode: 'gl' | 'webgpu',
  color: readonly [number, number, number, number],
): Float32Array {
  const positions: readonly (readonly [number, number])[] = [
    [-0.5, 0.5],
    [0.5, 0.5],
    [0.5, -0.5],
    [-0.5, -0.5],
  ];
  const uvs: readonly (readonly [number, number])[] =
    uvMode === 'gl'
      ? [
          [0, 1],
          [1, 1],
          [1, 0],
          [0, 0],
        ]
      : [
          [0, 0],
          [1, 0],
          [1, 1],
          [0, 1],
        ];
  const data = new Float32Array(4 * 8);
  for (let i = 0; i < 4; i += 1) {
    const position = positions[i];
    const uv = uvs[i];
    if (position === undefined || uv === undefined) continue;
    const base = i * 8;
    data[base] = position[0];
    data[base + 1] = position[1];
    data[base + 2] = uv[0];
    data[base + 3] = uv[1];
    data[base + 4] = color[0];
    data[base + 5] = color[1];
    data[base + 6] = color[2];
    data[base + 7] = color[3];
  }
  return data;
}

function buildSpritePipelineDesc(
  label: string,
  pipelineLayout: GpuPipelineLayoutLike,
  shaderModule: GpuShaderModuleLike,
): Record<string, unknown> {
  return {
    label,
    layout: pipelineLayout,
    vertex: {
      module: shaderModule,
      entryPoint: 'vs_main',
      buffers: [
        {
          arrayStride: 32,
          stepMode: 'vertex',
          attributes: [
            { shaderLocation: 0, offset: 0, format: 'float32x2' },
            { shaderLocation: 1, offset: 8, format: 'float32x2' },
            { shaderLocation: 2, offset: 16, format: 'float32x4' },
          ],
        },
      ],
    },
    fragment: {
      module: shaderModule,
      entryPoint: 'fs_main',
      targets: [
        {
          format: 'rgba8unorm',
          blend: {
            color: {
              operation: 'add',
              srcFactor: 'src-alpha',
              dstFactor: 'one-minus-src-alpha',
            },
            alpha: {
              operation: 'add',
              srcFactor: 'one',
              dstFactor: 'one-minus-src-alpha',
            },
          },
        },
      ],
    },
    primitive: {
      topology: 'triangle-list',
      cullMode: 'none',
      frontFace: 'ccw',
    },
    multisample: { count: 1 },
  };
}

interface PipelineOutcome {
  readonly pipeline: GpuRenderPipelineLike | null;
  readonly viaAsync: boolean;
  readonly validationError: string | null;
  readonly threw: string | null;
}

async function createSpritePipeline(
  device: GpuDeviceLike,
  label: string,
  pipelineLayout: GpuPipelineLayoutLike,
  shaderModule: GpuShaderModuleLike,
): Promise<PipelineOutcome> {
  const desc = buildSpritePipelineDesc(label, pipelineLayout, shaderModule);
  const viaAsync = typeof device.createRenderPipelineAsync === 'function';
  const scope = await withValidationScope(device, async () => {
    if (viaAsync) {
      return await device.createRenderPipelineAsync?.(desc);
    }
    return device.createRenderPipeline(desc);
  });
  return {
    pipeline: scope.value ?? null,
    viaAsync,
    validationError: scope.error,
    threw: scope.threw,
  };
}

interface BindGroupOutcome {
  readonly bindGroup: GpuBindGroupLike | null;
  readonly validationError: string | null;
  readonly threw: string | null;
}

async function makeSpriteBindGroup(
  device: GpuDeviceLike,
  label: string,
  layout: GpuBindGroupLayoutLike,
  uniformBuffer: GpuBufferLike,
  texture: GpuTextureLike,
  sampler: GpuSamplerLike,
): Promise<BindGroupOutcome> {
  const scope = await withValidationScope(device, () =>
    device.createBindGroup({
      label,
      layout,
      entries: [
        { binding: 0, resource: { buffer: uniformBuffer, offset: 0, size: 64 } },
        { binding: 1, resource: texture.createView() },
        { binding: 2, resource: sampler },
      ],
    }),
  );
  return {
    bindGroup: scope.value ?? null,
    validationError: scope.error,
    threw: scope.threw,
  };
}

interface DrawOutcome {
  readonly validationError: string | null;
  readonly threw: string | null;
  readonly readback: ReadbackResult;
}

async function drawSpriteQuad(
  device: GpuDeviceLike,
  target: GpuTextureLike,
  pipeline: GpuRenderPipelineLike,
  bindGroup: GpuBindGroupLike,
  vertexBuffer: GpuBufferLike,
  indexBuffer: GpuBufferLike,
  clearValue: Record<string, number>,
): Promise<DrawOutcome> {
  const scope = await withValidationScope(device, () => {
    const encoder = device.createCommandEncoder({ label: 'webgpu-feasibility-sprite-encoder' });
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: target.createView(),
          clearValue,
          loadOp: 'clear',
          storeOp: 'store',
        },
      ],
    });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindGroup);
    pass.setVertexBuffer(0, vertexBuffer);
    pass.setIndexBuffer(indexBuffer, 'uint32');
    pass.drawIndexed(6, 1, 0, 0, 0);
    pass.end();
    device.queue.submit([encoder.finish()]);
    return true;
  });
  const readback = await readTextureRegion(device, target, {
    x: 0,
    y: 0,
    width: TARGET_SIZE,
    height: TARGET_SIZE,
  });
  return { validationError: scope.error, threw: scope.threw, readback };
}

function sampleQuadrants16(
  pixels: readonly number[] | null,
  width: number,
): {
  readonly topLeft: RgbaTuple | null;
  readonly topRight: RgbaTuple | null;
  readonly bottomLeft: RgbaTuple | null;
  readonly bottomRight: RgbaTuple | null;
  readonly center: RgbaTuple | null;
} {
  return {
    topLeft: samplePixel(pixels, width, 5, 5),
    topRight: samplePixel(pixels, width, 10, 5),
    bottomLeft: samplePixel(pixels, width, 5, 10),
    bottomRight: samplePixel(pixels, width, 10, 10),
    center: samplePixel(pixels, width, 7, 7),
  };
}

function quadrantsMatch(
  actual: {
    readonly topLeft: RgbaTuple | null;
    readonly topRight: RgbaTuple | null;
    readonly bottomLeft: RgbaTuple | null;
    readonly bottomRight: RgbaTuple | null;
  },
  expected: {
    readonly topLeft: RgbaTuple;
    readonly topRight: RgbaTuple;
    readonly bottomLeft: RgbaTuple;
    readonly bottomRight: RgbaTuple;
  },
  tolerance = 1,
): boolean {
  return (
    colorsMatch(actual.topLeft, expected.topLeft, tolerance) &&
    colorsMatch(actual.topRight, expected.topRight, tolerance) &&
    colorsMatch(actual.bottomLeft, expected.bottomLeft, tolerance) &&
    colorsMatch(actual.bottomRight, expected.bottomRight, tolerance)
  );
}

async function runSuite(): Promise<WebGPUFeasibilityPageResult> {
  const checks: CheckRecord[] = [];
  const facts: Record<string, unknown> = {};
  let canvasFormat: Record<string, unknown> = {};
  const offscreenReadback: Record<string, unknown> = {};
  const uploads: Record<string, unknown> = {};
  const spriteWgsl: Record<string, unknown> = {};
  const pixels: Record<string, unknown> = {};
  const uncapturedErrors: string[] = [];
  const lostState: { value: unknown } = { value: null };
  const cleanupErrors: string[] = [];
  let destroyedCount = 0;
  const destroyables: Array<{ readonly label: string; readonly destroy: () => void }> = [];
  const track = <T extends { destroy?(): void }>(label: string, resource: T): T => {
    if (typeof resource.destroy === 'function') {
      destroyables.push({ label, destroy: () => resource.destroy?.() });
    }
    return resource;
  };
  let error: string | undefined;
  let device: GpuDeviceLike | null = null;

  try {
    const scope = globalThis as unknown as BrowserGlobalScope;
    const navigatorLike = scope.navigator;
    const doc = scope.document;
    facts.userAgent = navigatorLike?.userAgent ?? null;
    facts.pageUrl = scope.location?.href ?? null;
    const gpu = navigatorLike?.gpu;
    facts.navigatorGpu = gpu !== undefined && gpu !== null;
    checks.push({
      name: 'env.navigator-gpu',
      category: 'required',
      pass: facts.navigatorGpu === true,
      expected: true,
      actual: facts.navigatorGpu,
      detail: 'navigator.gpu present in the real browser global',
    });
    if (gpu === undefined || gpu === null) {
      throw new Error('navigator.gpu is unavailable (launch Chrome with --enable-unsafe-webgpu)');
    }
    if (doc === undefined || doc === null) {
      throw new Error('document is unavailable in page');
    }

    let preferredCanvasFormat: string | null = null;
    try {
      preferredCanvasFormat = asString(gpu.getPreferredCanvasFormat());
    } catch {
      preferredCanvasFormat = null;
    }
    facts.preferredCanvasFormat = preferredCanvasFormat;
    checks.push({
      name: 'env.preferred-canvas-format',
      category: 'observation',
      pass: true,
      expected: 'navigator.gpu.getPreferredCanvasFormat() returns a string',
      actual: preferredCanvasFormat,
      detail: 'preferred canvas format reported by the host browser',
    });

    let adapter: GpuAdapterLike | null = null;
    let adapterError: string | null = null;
    try {
      adapter = await gpu.requestAdapter();
    } catch (captured) {
      adapterError = errorMessage(captured);
    }
    checks.push({
      name: 'env.adapter',
      category: 'required',
      pass: adapter !== null,
      expected: { adapterAvailable: true },
      actual: { adapterAvailable: adapter !== null, error: adapterError },
      detail: 'navigator.gpu.requestAdapter()',
    });
    if (adapter === null) {
      throw new Error(`requestAdapter() returned null${adapterError === null ? '' : `: ${adapterError}`}`);
    }

    let adapterInfoRaw: GpuAdapterInfoLike | null = null;
    let adapterInfoSource = 'none';
    try {
      if (adapter.info !== undefined && adapter.info !== null) {
        adapterInfoRaw = adapter.info;
        adapterInfoSource = 'adapter.info';
      } else if (typeof adapter.requestAdapterInfo === 'function') {
        adapterInfoRaw = await adapter.requestAdapterInfo();
        adapterInfoSource = 'adapter.requestAdapterInfo()';
      }
    } catch (captured) {
      facts.adapterInfoError = errorMessage(captured);
    }
    facts.adapterInfo = {
      source: adapterInfoSource,
      available: adapterInfoRaw !== null,
      vendor: asString(field(adapterInfoRaw, 'vendor')),
      architecture: asString(field(adapterInfoRaw, 'architecture')),
      device: asString(field(adapterInfoRaw, 'device')),
      description: asString(field(adapterInfoRaw, 'description')),
      subgroupMinSize: asFiniteNumber(field(adapterInfoRaw, 'subgroupMinSize')),
      subgroupMaxSize: asFiniteNumber(field(adapterInfoRaw, 'subgroupMaxSize')),
      isFallbackAdapter: asBoolean(adapter.isFallbackAdapter ?? field(adapterInfoRaw, 'isFallbackAdapter')),
    };

    let deviceError: string | null = null;
    try {
      device = await adapter.requestDevice({ label: 'vento-webgpu-feasibility' });
    } catch (captured) {
      deviceError = errorMessage(captured);
    }
    checks.push({
      name: 'env.device',
      category: 'required',
      pass: device !== null,
      expected: { deviceAvailable: true },
      actual: { deviceAvailable: device !== null, error: deviceError },
      detail: 'adapter.requestDevice()',
    });
    if (device === null) {
      throw new Error(`requestDevice() failed${deviceError === null ? '' : `: ${deviceError}`}`);
    }
    const activeDevice: GpuDeviceLike = device;

    facts.features = readFeatures(activeDevice.features);
    facts.limits = readLimits(activeDevice.limits);
    const errorScopeFacts = {
      pushErrorScope: typeof activeDevice.pushErrorScope === 'function',
      popErrorScope: typeof activeDevice.popErrorScope === 'function',
    };
    facts.errorScope = errorScopeFacts;
    facts.createRenderPipelineAsync = typeof activeDevice.createRenderPipelineAsync === 'function';
    facts.deviceLostPromise = activeDevice.lost !== undefined;
    const uncapturedListenerAttached = typeof activeDevice.addEventListener === 'function';
    if (uncapturedListenerAttached) {
      try {
        activeDevice.addEventListener?.('uncapturederror', (event) => {
          const message = field(field(event, 'error'), 'message');
          uncapturedErrors.push(typeof message === 'string' ? message : 'uncapturederror');
        });
      } catch {
        // listener is diagnostic only
      }
    }
    facts.uncapturederrorListener = uncapturedListenerAttached;
    if (activeDevice.lost !== undefined) {
      void activeDevice.lost.then(
        (info) => {
          lostState.value = {
            reason: asString(field(info, 'reason')),
            message: asString(field(info, 'message')),
          };
        },
        () => {
          lostState.value = { reason: 'rejected', message: null };
        },
      );
    }

    const emptyScope = await withValidationScope(activeDevice, () => true);
    checks.push({
      name: 'env.error-scope',
      category: 'observation',
      pass: true,
      expected: 'record pushErrorScope/popErrorScope availability and empty-scope result',
      actual: {
        ...errorScopeFacts,
        emptyScopeError: emptyScope.error,
        emptyScopeThrew: emptyScope.threw,
      },
    });
    checks.push({
      name: 'env.create-render-pipeline-async',
      category: 'observation',
      pass: true,
      expected: 'record createRenderPipelineAsync availability',
      actual: facts.createRenderPipelineAsync,
    });

    // ── Resources before any canvas.configure (browser does not require configure) ──
    const preConfigureScope = await withValidationScope(activeDevice, () => {
      const buffer = activeDevice.createBuffer({
        label: 'pre-configure-buffer',
        size: 16,
        usage: GPU_BUFFER_USAGE.COPY_DST | GPU_BUFFER_USAGE.UNIFORM,
      });
      const texture = activeDevice.createTexture({
        label: 'pre-configure-texture',
        size: { width: 1, height: 1, depthOrArrayLayers: 1 },
        format: 'rgba8unorm',
        usage: GPU_TEXTURE_USAGE.TEXTURE_BINDING | GPU_TEXTURE_USAGE.COPY_DST,
      });
      buffer.destroy?.();
      texture.destroy?.();
      return true;
    });
    checks.push({
      name: 'canvas.resources-before-configure',
      category: 'observation',
      pass: true,
      expected: 'browser allows device resources before any canvas.configure',
      actual: {
        created: preConfigureScope.error === null && preConfigureScope.threw === null && preConfigureScope.value === true,
        validationError: preConfigureScope.error,
        threw: preConfigureScope.threw,
        note: 'WeChat MiniGame requires context.configure before creating resources; browser does not',
      },
    });

    // ── 1/2. Canvas format compatibility ──────────────────────────────────
    const rgbaCanvas = await probeCanvasFormat(activeDevice, doc, 'rgba8unorm', preferredCanvasFormat);
    const bgraCanvas = await probeCanvasFormat(activeDevice, doc, 'bgra8unorm', preferredCanvasFormat);
    canvasFormat = {
      canvasWidth: CANVAS_WIDTH,
      canvasHeight: CANVAS_HEIGHT,
      preferredCanvasFormat,
      rgba8unorm: rgbaCanvas,
      bgra8unorm: bgraCanvas,
      enginePixelFormatMapping: 'PixelFormat RGBA8 -> rgba8unorm (packages/graphics/src/webgpu/formats.ts)',
    };
    pixels['canvas.rgba8unorm.samples'] = rgbaCanvas.readback === null
      ? null
      : {
          topLeftBytes: rgbaCanvas.readback.topLeftBytes,
          centerBytes: rgbaCanvas.readback.centerBytes,
          bottomRightBytes: rgbaCanvas.readback.bottomRightBytes,
          channelOrder: rgbaCanvas.readback.channelOrder,
        };
    pixels['canvas.bgra8unorm.samples'] = bgraCanvas.readback === null
      ? null
      : {
          topLeftBytes: bgraCanvas.readback.topLeftBytes,
          centerBytes: bgraCanvas.readback.centerBytes,
          bottomRightBytes: bgraCanvas.readback.bottomRightBytes,
          channelOrder: bgraCanvas.readback.channelOrder,
        };

    checks.push({
      name: 'canvas.context-webgpu',
      category: 'observation',
      pass: true,
      expected: 'canvas.getContext("webgpu") returns a context',
      actual: {
        rgba8unormContext: rgbaCanvas.contextCreated,
        bgra8unormContext: bgraCanvas.contextCreated,
      },
    });
    checks.push({
      name: 'canvas.configure-rgba8unorm',
      category: 'observation',
      pass: true,
      expected: 'record configure({format:"rgba8unorm"}) result',
      actual: {
        configured: rgbaCanvas.configureError === null && rgbaCanvas.configureThrew === null,
        validationError: rgbaCanvas.configureError,
        threw: rgbaCanvas.configureThrew,
        currentTexture: rgbaCanvas.currentTexture,
        currentTextureThrew: rgbaCanvas.currentTextureThrew,
      },
      detail: 'engine PixelFormat RGBA8 maps to rgba8unorm; pipeline target format must match canvas format',
    });
    checks.push({
      name: 'canvas.configure-bgra8unorm',
      category: 'observation',
      pass: true,
      expected: 'record configure({format:"bgra8unorm"}) result',
      actual: {
        configured: bgraCanvas.configureError === null && bgraCanvas.configureThrew === null,
        validationError: bgraCanvas.configureError,
        threw: bgraCanvas.configureThrew,
        currentTexture: bgraCanvas.currentTexture,
        currentTextureThrew: bgraCanvas.currentTextureThrew,
      },
    });

    const canvasReadbackCheck = (
      name: string,
      probe: CanvasFormatProbe,
      expectedRgba: RgbaTuple,
      expectedBgra: RgbaTuple,
    ): void => {
      const readback = probe.readback;
      const topLeft = byteTuple(readback?.topLeftBytes ?? null, 0);
      const matchesRgba = colorsMatch(topLeft, expectedRgba, 0);
      const matchesBgra = colorsMatch(topLeft, expectedBgra, 0);
      checks.push({
        name,
        category: 'observation',
        pass: true,
        expected: {
          clearColor: CANVAS_CLEAR_COLOR,
          rgbaReadbackBytes: expectedRgba,
          bgraReadbackBytes: expectedBgra,
          probe: 'record actual bytes and channel order',
        },
        actual: {
          configOk:
            probe.configureError === null &&
            probe.configureThrew === null &&
            probe.currentTextureThrew === null,
          readbackOk: readback !== null && readback.validationError === null && readback.threw === null && readback.mapResolved && readback.mapError === null,
          validationError: readback?.validationError ?? null,
          threw: readback?.threw ?? probe.readbackThrew,
          mapError: readback?.mapError ?? null,
          mapResolved: readback?.mapResolved ?? false,
          bytesPerRow: readback?.bytesPerRow ?? null,
          bufferSize: readback?.bufferSize ?? null,
          topLeftBytes: topLeft,
          centerBytes: readback?.centerBytes ?? null,
          bottomRightBytes: readback?.bottomRightBytes ?? null,
          channelOrder: readback?.channelOrder ?? 'missing',
          matchesRgbaBytes: matchesRgba,
          matchesBgraBytes: matchesBgra,
        },
        detail: `canvas ${probe.format} clear+readback channel order`,
      });
    };
    canvasReadbackCheck('canvas.readback-rgba8unorm', rgbaCanvas, CANVAS_CLEAR_RGBA, CANVAS_CLEAR_BGRA);
    canvasReadbackCheck('canvas.readback-bgra8unorm', bgraCanvas, CANVAS_CLEAR_RGBA, CANVAS_CLEAR_BGRA);

    // ── 3. Offscreen RGBA8 render target clear + readback ─────────────────
    const offscreenTarget = track(
      'offscreen-target-64x32',
      createOffscreenTexture(
        activeDevice,
        'webgpu-feasibility-offscreen-64x32',
        64,
        32,
        GPU_TEXTURE_USAGE.RENDER_ATTACHMENT |
          GPU_TEXTURE_USAGE.TEXTURE_BINDING |
          GPU_TEXTURE_USAGE.COPY_SRC |
          GPU_TEXTURE_USAGE.COPY_DST,
      ),
    );
    const offscreenClearScope = await clearTexture(activeDevice, offscreenTarget, CANVAS_CLEAR_COLOR);
    const offscreenReadbackResult = await readTextureRegion(activeDevice, offscreenTarget, {
      x: 0,
      y: 0,
      width: 64,
      height: 32,
    });
    const offscreenTL = samplePixel(offscreenReadbackResult.pixels, 64, 0, 0);
    const offscreenCenter = samplePixel(offscreenReadbackResult.pixels, 64, 32, 16);
    const offscreenBR = samplePixel(offscreenReadbackResult.pixels, 64, 63, 31);
    const offscreenClearPass =
      offscreenClearScope.validationError === null &&
      offscreenClearScope.threw === null &&
      offscreenReadbackResult.ok &&
      colorsMatch(offscreenTL, CANVAS_CLEAR_RGBA, 0) &&
      colorsMatch(offscreenCenter, CANVAS_CLEAR_RGBA, 0) &&
      colorsMatch(offscreenBR, CANVAS_CLEAR_RGBA, 0);
    offscreenReadback.rgba8Clear = {
      width: 64,
      height: 32,
      format: 'rgba8unorm',
      usage: [GPU_TEXTURE_USAGE.RENDER_ATTACHMENT, GPU_TEXTURE_USAGE.TEXTURE_BINDING, GPU_TEXTURE_USAGE.COPY_SRC, GPU_TEXTURE_USAGE.COPY_DST],
      clearColor: CANVAS_CLEAR_COLOR,
      expectedRgba: CANVAS_CLEAR_RGBA,
      topLeft: offscreenTL,
      center: offscreenCenter,
      bottomRight: offscreenBR,
      readback: {
        validationError: offscreenReadbackResult.validationError,
        threw: offscreenReadbackResult.threw,
        mapResolved: offscreenReadbackResult.mapResolved,
        mapError: offscreenReadbackResult.mapError,
        mapMode: offscreenReadbackResult.mapMode,
        mapOffset: offscreenReadbackResult.mapOffset,
        mapSize: offscreenReadbackResult.mapSize,
        bytesPerRow: offscreenReadbackResult.bytesPerRow,
        bufferSize: offscreenReadbackResult.bufferSize,
        mappedBytes: offscreenReadbackResult.mappedBytes,
        rowBytes: offscreenReadbackResult.rowBytes,
        rowPadding: offscreenReadbackResult.rowPadding,
        paddingAllZero: offscreenReadbackResult.paddingAllZero,
        firstRowPaddingSample: offscreenReadbackResult.firstRowPaddingSample,
      },
      clearValidationError: offscreenClearScope.validationError,
      clearThrew: offscreenClearScope.threw,
    };
    pixels['offscreen.rgba8-clear'] = {
      width: 64,
      height: 32,
      topLeft: offscreenTL,
      center: offscreenCenter,
      bottomRight: offscreenBR,
    };
    checks.push({
      name: 'offscreen.readback-rgba8-clear',
      category: 'required',
      pass: offscreenClearPass,
      expected: {
        width: 64,
        height: 32,
        cornersAndCenter: CANVAS_CLEAR_RGBA,
      },
      actual: {
        topLeft: offscreenTL,
        center: offscreenCenter,
        bottomRight: offscreenBR,
        clearValidationError: offscreenClearScope.validationError,
        clearThrew: offscreenClearScope.threw,
        readbackValidationError: offscreenReadbackResult.validationError,
        readbackThrew: offscreenReadbackResult.threw,
        mapResolved: offscreenReadbackResult.mapResolved,
        mapError: offscreenReadbackResult.mapError,
        bytesPerRow: offscreenReadbackResult.bytesPerRow,
        bufferSize: offscreenReadbackResult.bufferSize,
      },
      detail: 'offscreen rgba8unorm RENDER_ATTACHMENT|TEXTURE_BINDING|COPY_SRC|COPY_DST; clear + copyTextureToBuffer + mapAsync',
    });

    // ── 4a. writeTexture (non-256 bytesPerRow) + row order ────────────────
    const rowTexture = track(
      'row-order-texture-4x4',
      createOffscreenTexture(
        activeDevice,
        'webgpu-feasibility-row-order-4x4',
        4,
        4,
        GPU_TEXTURE_USAGE.TEXTURE_BINDING | GPU_TEXTURE_USAGE.COPY_DST | GPU_TEXTURE_USAGE.COPY_SRC,
      ),
    );
    const rowData = new Uint8Array([
      255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255,
      0, 255, 0, 255, 0, 255, 0, 255, 0, 255, 0, 255, 0, 255, 0, 255,
      0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255, 255,
      255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255,
    ]);
    const writeTexScope = await withValidationScope(activeDevice, () => {
      activeDevice.queue.writeTexture(
        { texture: rowTexture },
        rowData,
        { offset: 0, bytesPerRow: 16, rowsPerImage: 4 },
        { width: 4, height: 4, depthOrArrayLayers: 1 },
      );
      return true;
    });
    const rowReadback = await readTextureRegion(activeDevice, rowTexture, {
      x: 0,
      y: 0,
      width: 4,
      height: 4,
    });
    const rowExpected: readonly RgbaTuple[] = [
      [255, 0, 0, 255],
      [0, 255, 0, 255],
      [0, 0, 255, 255],
      [255, 255, 255, 255],
    ];
    const rowSamples = [0, 1, 2, 3].map((row) => samplePixel(rowReadback.pixels, 4, 0, row));
    const rowOrderPass =
      writeTexScope.error === null &&
      writeTexScope.threw === null &&
      rowReadback.ok &&
      rowSamples.every((sample, index) => {
        const expected = rowExpected[index];
        return expected !== undefined && colorsMatch(sample, expected, 0);
      });
    const writeTextureRecord = {
      textureWidth: 4,
      textureHeight: 4,
      bytesPerRow: 16,
      rowsPerImage: 4,
      dataBytes: rowData.length,
      alignment256Required: false,
      accepted: writeTexScope.error === null && writeTexScope.threw === null && writeTexScope.value === true,
      validationError: writeTexScope.error,
      threw: writeTexScope.threw,
      readback: {
        validationError: rowReadback.validationError,
        threw: rowReadback.threw,
        mapResolved: rowReadback.mapResolved,
        mapError: rowReadback.mapError,
        bytesPerRow: rowReadback.bytesPerRow,
        bufferSize: rowReadback.bufferSize,
        rowPadding: rowReadback.rowPadding,
        rowSamples,
      },
    };
    uploads.writeTextureUnpaddedRow = writeTextureRecord;
    checks.push({
      name: 'upload.write-texture-unpadded-row',
      category: 'observation',
      pass: true,
      expected: 'record whether writeTexture accepts bytesPerRow=16 (non-256)',
      actual: {
        accepted: writeTextureRecord.accepted,
        validationError: writeTexScope.error,
        threw: writeTexScope.threw,
        readbackRowSamples: rowSamples,
        readbackMatches: rowOrderPass,
      },
      detail: 'G4b-1 assumption: writeTexture has no 256-byte bytesPerRow alignment requirement',
    });
    offscreenReadback.rowOrder = {
      bytesPerRow: rowReadback.bytesPerRow,
      bufferSize: rowReadback.bufferSize,
      rowPadding: rowReadback.rowPadding,
      expectedRows: rowExpected,
      actualRowSamples: rowSamples,
      writeTextureBytesPerRow: 16,
      writeTextureAccepted: writeTexScope.error === null && writeTexScope.threw === null,
      writeTextureValidationError: writeTexScope.error,
    };
    pixels['offscreen.row-order-4x4'] = { expectedRows: rowExpected, actualRowSamples: rowSamples };
    checks.push({
      name: 'async-readback.row-order-top-left',
      category: 'required',
      pass: rowOrderPass,
      expected: { rows: rowExpected, note: 'copyTextureToBuffer row 0 is texture row 0 (top-left), no flip' },
      actual: {
        rowSamples,
        writeTextureValidationError: writeTexScope.error,
        readbackValidationError: rowReadback.validationError,
        mapResolved: rowReadback.mapResolved,
        bytesPerRow: rowReadback.bytesPerRow,
        bufferSize: rowReadback.bufferSize,
      },
      detail: '4x4 top-down upload read back with 256-aligned rows; confirms top-left row-major order',
    });

    // ── 4b. Sub-region origin readback ────────────────────────────────────
    const patternTexture = track(
      'pattern-texture-4x4',
      createOffscreenTexture(
        activeDevice,
        'webgpu-feasibility-pattern-4x4',
        4,
        4,
        GPU_TEXTURE_USAGE.TEXTURE_BINDING | GPU_TEXTURE_USAGE.COPY_DST | GPU_TEXTURE_USAGE.COPY_SRC,
      ),
    );
    const patternData = new Uint8Array(4 * 4 * 4);
    for (let y = 0; y < 4; y += 1) {
      for (let x = 0; x < 4; x += 1) {
        const offset = (y * 4 + x) * 4;
        patternData[offset] = x * 60;
        patternData[offset + 1] = y * 60;
        patternData[offset + 2] = 100;
        patternData[offset + 3] = 255;
      }
    }
    const patternWriteScope = await withValidationScope(activeDevice, () => {
      activeDevice.queue.writeTexture(
        { texture: patternTexture },
        patternData,
        { offset: 0, bytesPerRow: 16, rowsPerImage: 4 },
        { width: 4, height: 4, depthOrArrayLayers: 1 },
      );
      return true;
    });
    const subReadback = await readTextureRegion(activeDevice, patternTexture, {
      x: 1,
      y: 1,
      width: 2,
      height: 2,
    });
    const subExpected: Record<string, RgbaTuple> = {
      topLeft: [60, 60, 100, 255],
      topRight: [120, 60, 100, 255],
      bottomLeft: [60, 120, 100, 255],
      bottomRight: [120, 120, 100, 255],
    };
    const subActual = {
      topLeft: samplePixel(subReadback.pixels, 2, 0, 0),
      topRight: samplePixel(subReadback.pixels, 2, 1, 0),
      bottomLeft: samplePixel(subReadback.pixels, 2, 0, 1),
      bottomRight: samplePixel(subReadback.pixels, 2, 1, 1),
    };
    const subPass =
      patternWriteScope.error === null &&
      patternWriteScope.threw === null &&
      subReadback.ok &&
      quadrantsMatch(subActual, {
        topLeft: subExpected.topLeft ?? [0, 0, 0, 0],
        topRight: subExpected.topRight ?? [0, 0, 0, 0],
        bottomLeft: subExpected.bottomLeft ?? [0, 0, 0, 0],
        bottomRight: subExpected.bottomRight ?? [0, 0, 0, 0],
      }, 0);
    offscreenReadback.subRegionOrigin = {
      origin: { x: 1, y: 1 },
      size: { width: 2, height: 2 },
      bytesPerRow: subReadback.bytesPerRow,
      bufferSize: subReadback.bufferSize,
      mappedBytes: subReadback.mappedBytes,
      rowBytes: subReadback.rowBytes,
      rowPadding: subReadback.rowPadding,
      expected: subExpected,
      actual: subActual,
      writeValidationError: patternWriteScope.error,
      readbackValidationError: subReadback.validationError,
      mapResolved: subReadback.mapResolved,
      mapError: subReadback.mapError,
    };
    pixels['async-readback.subregion-origin'] = subActual;
    checks.push({
      name: 'async-readback.subregion-origin',
      category: 'required',
      pass: subPass,
      expected: { origin: { x: 1, y: 1 }, width: 2, height: 2, ...subExpected },
      actual: {
        ...subActual,
        writeValidationError: patternWriteScope.error,
        readbackValidationError: subReadback.validationError,
        mapResolved: subReadback.mapResolved,
        mapError: subReadback.mapError,
        bytesPerRow: subReadback.bytesPerRow,
        bufferSize: subReadback.bufferSize,
        rowPadding: subReadback.rowPadding,
      },
      detail: 'copyTextureToBuffer origin.x/y sub-region (2x2 from 4x4); rows start at offset 0 and 256',
    });

    // ── 4c. width 3/4/5 padding (256-aligned bytesPerRow) ────────────────
    for (const width of [3, 4, 5] as const) {
      const height = 2;
      const paddingTarget = track(
        `padding-width-${width}`,
        createOffscreenTexture(
          activeDevice,
          `webgpu-feasibility-padding-${width}`,
          width,
          height,
          GPU_TEXTURE_USAGE.RENDER_ATTACHMENT | GPU_TEXTURE_USAGE.COPY_SRC,
        ),
      );
      const paddingClearScope = await clearTexture(activeDevice, paddingTarget, CANVAS_CLEAR_COLOR);
      const paddingRead = await readTextureRegion(activeDevice, paddingTarget, {
        x: 0,
        y: 0,
        width,
        height,
      });
      const samples = {
        topLeft: samplePixel(paddingRead.pixels, width, 0, 0),
        topRight: samplePixel(paddingRead.pixels, width, width - 1, 0),
        bottomLeft: samplePixel(paddingRead.pixels, width, 0, 1),
        bottomRight: samplePixel(paddingRead.pixels, width, width - 1, 1),
      };
      const expectedRowBytes = width * 4;
      const paddingPass =
        paddingClearScope.validationError === null &&
        paddingClearScope.threw === null &&
        paddingRead.ok &&
        paddingRead.bytesPerRow === 256 &&
        paddingRead.bufferSize === 256 * height &&
        paddingRead.rowBytes === expectedRowBytes &&
        paddingRead.rowPadding === 256 - expectedRowBytes &&
        paddingRead.pixels !== null &&
        paddingRead.pixels.length === width * height * 4 &&
        colorsMatch(samples.topLeft, CANVAS_CLEAR_RGBA, 0) &&
        colorsMatch(samples.topRight, CANVAS_CLEAR_RGBA, 0) &&
        colorsMatch(samples.bottomLeft, CANVAS_CLEAR_RGBA, 0) &&
        colorsMatch(samples.bottomRight, CANVAS_CLEAR_RGBA, 0);
      const key = `paddingWidth${width}`;
      offscreenReadback[key] = {
        width,
        height,
        rowBytes: expectedRowBytes,
        bytesPerRow: paddingRead.bytesPerRow,
        bufferSize: paddingRead.bufferSize,
        mappedBytes: paddingRead.mappedBytes,
        rowPadding: paddingRead.rowPadding,
        paddingAllZero: paddingRead.paddingAllZero,
        firstRowPaddingSample: paddingRead.firstRowPaddingSample,
        samples,
        validationError: paddingRead.validationError,
        threw: paddingRead.threw,
        mapError: paddingRead.mapError,
        mapResolved: paddingRead.mapResolved,
      };
      pixels[`async-readback.padding-${width}px`] = samples;
      checks.push({
        name: `async-readback.padding-width-${width}`,
        category: 'required',
        pass: paddingPass,
        expected: {
          width,
          height,
          rowBytes: expectedRowBytes,
          bytesPerRow: 256,
          bufferSize: 256 * height,
          rowPadding: 256 - expectedRowBytes,
          pixels: CANVAS_CLEAR_RGBA,
        },
        actual: {
          samples,
          bytesPerRow: paddingRead.bytesPerRow,
          bufferSize: paddingRead.bufferSize,
          mappedBytes: paddingRead.mappedBytes,
          rowPadding: paddingRead.rowPadding,
          paddingAllZero: paddingRead.paddingAllZero,
          firstRowPaddingSample: paddingRead.firstRowPaddingSample,
          validationError: paddingRead.validationError,
          mapResolved: paddingRead.mapResolved,
          mapError: paddingRead.mapError,
        },
        detail: 'bytesPerRow=256 alignment with row padding after width*4 pixel bytes',
      });
    }

    // ── 4d. bytesPerRow non-256 validation failure path ───────────────────
    const unalignedCopy = await readTextureRegion(
      activeDevice,
      patternTexture,
      { x: 0, y: 0, width: 4, height: 4 },
      { bytesPerRow: 16 },
    );
    const unalignedBytesPerRowRecord = {
      requestedBytesPerRow: 16,
      bufferSize: unalignedCopy.bufferSize,
      validationError: unalignedCopy.validationError,
      threw: unalignedCopy.threw,
      mapResolved: unalignedCopy.mapResolved,
      mapError: unalignedCopy.mapError,
      mappedBytes: unalignedCopy.mappedBytes,
      rejected: unalignedCopy.validationError !== null || unalignedCopy.threw !== null,
    };
    offscreenReadback.unalignedBytesPerRow = unalignedBytesPerRowRecord;
    checks.push({
      name: 'async-readback.bytes-per-row-not-256',
      category: 'observation',
      pass: true,
      expected: 'record validation behaviour when copyTextureToBuffer bytesPerRow=16 (not 256-aligned)',
      actual: {
        rejected: unalignedBytesPerRowRecord.rejected,
        validationError: unalignedCopy.validationError,
        threw: unalignedCopy.threw,
        mapResolved: unalignedCopy.mapResolved,
        mapError: unalignedCopy.mapError,
        requestedBytesPerRow: 16,
        bufferSize: unalignedCopy.bufferSize,
      },
      detail: 'copyTextureToBuffer requires bytesPerRow multiple of 256; failure path stays catchable',
    });

    // ── 4e. mapAsync without a pending copy ──────────────────────────────
    const mapOnlyBuffer = track(
      'map-without-copy-buffer',
      activeDevice.createBuffer({
        label: 'webgpu-feasibility-map-without-copy',
        size: 16,
        usage: GPU_BUFFER_USAGE.MAP_READ | GPU_BUFFER_USAGE.COPY_DST,
      }),
    );
    let mapOnlyResolved = false;
    let mapOnlyError: string | null = null;
    let mapOnlyFirstBytes: number[] = [];
    try {
      await mapOnlyBuffer.mapAsync(GPU_MAP_MODE_READ);
      mapOnlyResolved = true;
      const range = mapOnlyBuffer.getMappedRange();
      const view = new Uint8Array(range);
      mapOnlyFirstBytes = Array.from(view.slice(0, Math.min(4, view.length)));
      mapOnlyBuffer.unmap();
    } catch (captured) {
      mapOnlyError = errorMessage(captured);
    }
    offscreenReadback.mapWithoutCopy = {
      mapMode: GPU_MAP_MODE_READ,
      resolved: mapOnlyResolved,
      error: mapOnlyError,
      firstBytes: mapOnlyFirstBytes,
    };
    checks.push({
      name: 'async-readback.map-without-copy',
      category: 'observation',
      pass: true,
      expected: 'record mapAsync(READ) on an unused MAP_READ buffer',
      actual: offscreenReadback.mapWithoutCopy,
    });

    // ── 4f. writeBuffer 4-byte alignment ─────────────────────────────────
    const alignedBuffer = track(
      'write-buffer-aligned',
      activeDevice.createBuffer({
        label: 'webgpu-feasibility-write-buffer-aligned',
        size: 64,
        usage: GPU_BUFFER_USAGE.UNIFORM | GPU_BUFFER_USAGE.COPY_DST | GPU_BUFFER_USAGE.COPY_SRC,
      }),
    );
    const alignedInput = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
    const alignedWriteScope = await withValidationScope(activeDevice, () => {
      activeDevice.queue.writeBuffer(alignedBuffer, 0, alignedInput);
      return true;
    });
    const alignedReadBuffer = track(
      'write-buffer-readback',
      activeDevice.createBuffer({
        label: 'webgpu-feasibility-write-buffer-readback',
        size: 16,
        usage: GPU_BUFFER_USAGE.MAP_READ | GPU_BUFFER_USAGE.COPY_DST,
      }),
    );
    const alignedCopyScope = await withValidationScope(activeDevice, () => {
      const encoder = activeDevice.createCommandEncoder();
      encoder.copyBufferToBuffer(alignedBuffer, 0, alignedReadBuffer, 0, 16);
      activeDevice.queue.submit([encoder.finish()]);
      return true;
    });
    let alignedBytes: number[] | null = null;
    let alignedMapError: string | null = null;
    try {
      await alignedReadBuffer.mapAsync(GPU_MAP_MODE_READ, 0, 16);
      const view = new Uint8Array(alignedReadBuffer.getMappedRange(0, 16));
      alignedBytes = Array.from(view);
      alignedReadBuffer.unmap();
    } catch (captured) {
      alignedMapError = errorMessage(captured);
      try {
        alignedReadBuffer.unmap();
      } catch {
        // ignore
      }
    }
    const alignedMatches =
      alignedBytes !== null &&
      alignedBytes.length === alignedInput.length &&
      alignedBytes.every((value, index) => value === alignedInput[index]);
    const alignedPass =
      alignedWriteScope.error === null &&
      alignedWriteScope.threw === null &&
      alignedCopyScope.error === null &&
      alignedCopyScope.threw === null &&
      alignedMatches;
    uploads.writeBufferAligned = {
      offset: 0,
      byteLength: 16,
      accepted: alignedWriteScope.error === null && alignedWriteScope.threw === null,
      validationError: alignedWriteScope.error,
      threw: alignedWriteScope.threw,
      roundTripBytes: alignedBytes,
      roundTripMatches: alignedMatches,
      copyValidationError: alignedCopyScope.error,
      mapError: alignedMapError,
    };
    checks.push({
      name: 'upload.write-buffer-aligned-4',
      category: 'required',
      pass: alignedPass,
      expected: { offset: 0, byteLength: 16, bytes: Array.from(alignedInput) },
      actual: uploads.writeBufferAligned,
      detail: 'queue.writeBuffer offset=0 length=16 (4-byte aligned) + copyBufferToBuffer round trip',
    });

    const unalignedOffsetScope = await withValidationScope(activeDevice, () => {
      activeDevice.queue.writeBuffer(alignedBuffer, 2, new Uint8Array(16));
      return true;
    });
    uploads.writeBufferUnalignedOffset = {
      offset: 2,
      byteLength: 16,
      accepted: unalignedOffsetScope.error === null && unalignedOffsetScope.threw === null,
      validationError: unalignedOffsetScope.error,
      threw: unalignedOffsetScope.threw,
    };
    checks.push({
      name: 'upload.write-buffer-unaligned-offset',
      category: 'observation',
      pass: true,
      expected: 'record validation behaviour for queue.writeBuffer offset=2',
      actual: uploads.writeBufferUnalignedOffset,
      detail: 'G4b-1 assumption: writeBuffer requires 4-byte aligned offset',
    });

    const unalignedLengthScope = await withValidationScope(activeDevice, () => {
      activeDevice.queue.writeBuffer(alignedBuffer, 0, new Uint8Array(6));
      return true;
    });
    uploads.writeBufferUnalignedLength = {
      offset: 0,
      byteLength: 6,
      accepted: unalignedLengthScope.error === null && unalignedLengthScope.threw === null,
      validationError: unalignedLengthScope.error,
      threw: unalignedLengthScope.threw,
    };
    checks.push({
      name: 'upload.write-buffer-unaligned-length',
      category: 'observation',
      pass: true,
      expected: 'record validation behaviour for queue.writeBuffer byteLength=6',
      actual: uploads.writeBufferUnalignedLength,
      detail: 'G4b-1 assumption: writeBuffer requires 4-byte aligned byte length',
    });

    // ── 4g. rgba16float renderable (clear-only probe) ─────────────────────
    const floatScope = await withValidationScope(activeDevice, () => {
      const tex = activeDevice.createTexture({
        label: 'webgpu-feasibility-rgba16float-8x8',
        size: { width: 8, height: 8, depthOrArrayLayers: 1 },
        format: 'rgba16float',
        usage: GPU_TEXTURE_USAGE.RENDER_ATTACHMENT | GPU_TEXTURE_USAGE.COPY_SRC,
        mipLevelCount: 1,
        sampleCount: 1,
        dimension: '2d',
      });
      const encoder = activeDevice.createCommandEncoder();
      const pass = encoder.beginRenderPass({
        colorAttachments: [
          {
            view: tex.createView(),
            clearValue: { r: 0.5, g: 0.25, b: 0.75, a: 1 },
            loadOp: 'clear',
            storeOp: 'store',
          },
        ],
      });
      pass.end();
      activeDevice.queue.submit([encoder.finish()]);
      tex.destroy?.();
      return true;
    });
    uploads.rgba16floatRenderable = {
      renderPassOk: floatScope.error === null && floatScope.threw === null && floatScope.value === true,
      validationError: floatScope.error,
      threw: floatScope.threw,
      note: 'rgba16float 8x8 RENDER_ATTACHMENT clear only; no pixel readback',
    };
    checks.push({
      name: 'offscreen.rgba16float-renderable',
      category: 'observation',
      pass: true,
      expected: 'record whether an rgba16float render pass clear validates',
      actual: uploads.rgba16floatRenderable,
    });

    // ── 5. Real engine sprite-batch.wgsl compile + pipeline + draw ────────
    const wgsl = __VENTO_SPRITE_WGSL__;
    const shaderSourceInfo = {
      injected: typeof wgsl === 'string' && wgsl.length > 0,
      bytes: typeof wgsl === 'string' ? new TextEncoder().encode(wgsl).length : 0,
      hasVsMain: typeof wgsl === 'string' && wgsl.includes('vs_main'),
      hasFsMain: typeof wgsl === 'string' && wgsl.includes('fs_main'),
      hasTextureSample: typeof wgsl === 'string' && wgsl.includes('textureSample'),
      file: 'assets/shaders/sprite-batch.wgsl',
    };
    spriteWgsl.shaderSource = shaderSourceInfo;

    const shaderScope = await withValidationScope(activeDevice, () =>
      activeDevice.createShaderModule({ label: 'vento-sprite-batch-wgsl', code: wgsl }),
    );
    const shaderModule = shaderScope.value ?? null;
    let compilationSupported = false;
    let compilationInfoError: string | null = null;
    let compilationMessages: Array<{
      readonly type: string;
      readonly message: string;
      readonly lineNum: number | null;
      readonly linePos: number | null;
    }> = [];
    if (shaderModule !== null && typeof shaderModule.getCompilationInfo === 'function') {
      compilationSupported = true;
      try {
        const info = await shaderModule.getCompilationInfo();
        const rawMessages = Array.isArray(info.messages) ? info.messages : [];
        compilationMessages = rawMessages.map((entry) => ({
          type: asString(field(entry, 'type')) ?? 'unknown',
          message: asString(field(entry, 'message')) ?? String(field(entry, 'message') ?? ''),
          lineNum: asFiniteNumber(field(entry, 'lineNum')),
          linePos: asFiniteNumber(field(entry, 'linePos')),
        }));
      } catch (captured) {
        compilationInfoError = errorMessage(captured);
      }
    }
    const compilationErrorCount = compilationMessages.filter((entry) => entry.type === 'error').length;
    const shaderModulePass =
      shaderModule !== null &&
      shaderScope.error === null &&
      shaderScope.threw === null &&
      compilationErrorCount === 0 &&
      shaderSourceInfo.injected;
    spriteWgsl.shaderModule = {
      created: shaderModule !== null,
      createValidationError: shaderScope.error,
      createThrew: shaderScope.threw,
      compilationInfoSupported: compilationSupported,
      compilationInfoError,
      messages: compilationMessages,
      errorCount: compilationErrorCount,
    };
    checks.push({
      name: 'sprite-wgsl.shader-module',
      category: 'required',
      pass: shaderModulePass,
      expected: {
        compiled: true,
        compilationErrors: 0,
        entryPoints: ['vs_main', 'fs_main'],
      },
      actual: {
        shaderSource: shaderSourceInfo,
        created: shaderModule !== null,
        createValidationError: shaderScope.error,
        createThrew: shaderScope.threw,
        compilationInfoSupported: compilationSupported,
        compilationInfoError,
        messages: compilationMessages,
        errorCount: compilationErrorCount,
      },
      detail: 'device.createShaderModule({ code: assets/shaders/sprite-batch.wgsl }) + getCompilationInfo()',
    });
    if (shaderModule === null) {
      throw new Error('createShaderModule returned null; cannot continue sprite WGSL pipeline checks');
    }

    // Bind group layouts mirroring G4b-1: uniform(VERTEX) + texture 2d float(FRAGMENT) + sampler(FRAGMENT).
    const layoutScope = await withValidationScope(activeDevice, () => {
      const filteringLayout = activeDevice.createBindGroupLayout({
        label: 'sprite-bgl-filtering',
        entries: [
          { binding: 0, visibility: GPU_SHADER_STAGE.VERTEX, buffer: { type: 'uniform' } },
          {
            binding: 1,
            visibility: GPU_SHADER_STAGE.FRAGMENT,
            texture: { sampleType: 'float', viewDimension: '2d' },
          },
          {
            binding: 2,
            visibility: GPU_SHADER_STAGE.FRAGMENT,
            sampler: { type: 'filtering' },
          },
        ],
      });
      const nonFilteringLayout = activeDevice.createBindGroupLayout({
        label: 'sprite-bgl-non-filtering',
        entries: [
          { binding: 0, visibility: GPU_SHADER_STAGE.VERTEX, buffer: { type: 'uniform' } },
          {
            binding: 1,
            visibility: GPU_SHADER_STAGE.FRAGMENT,
            texture: { sampleType: 'float', viewDimension: '2d' },
          },
          {
            binding: 2,
            visibility: GPU_SHADER_STAGE.FRAGMENT,
            sampler: { type: 'non-filtering' },
          },
        ],
      });
      return { filteringLayout, nonFilteringLayout };
    });
    const layouts = layoutScope.value ?? null;
    if (layouts === null) {
      throw new Error(
        `createBindGroupLayout failed: ${layoutScope.error ?? layoutScope.threw ?? 'unknown error'}`,
      );
    }
    spriteWgsl.bindGroupLayouts = {
      validationError: layoutScope.error,
      threw: layoutScope.threw,
      filtering: { binding0: 'uniform vertex', binding1: 'texture float 2d fragment', binding2: 'sampler filtering fragment' },
      nonFiltering: { binding0: 'uniform vertex', binding1: 'texture float 2d fragment', binding2: 'sampler non-filtering fragment' },
    };

    const pipelineLayoutScope = await withValidationScope(activeDevice, () => {
      const filtering = activeDevice.createPipelineLayout({
        label: 'sprite-pipeline-layout-filtering',
        bindGroupLayouts: [layouts.filteringLayout],
      });
      const nonFiltering = activeDevice.createPipelineLayout({
        label: 'sprite-pipeline-layout-non-filtering',
        bindGroupLayouts: [layouts.nonFilteringLayout],
      });
      return { filtering, nonFiltering };
    });
    const pipelineLayouts = pipelineLayoutScope.value ?? null;
    if (pipelineLayouts === null) {
      throw new Error(
        `createPipelineLayout failed: ${pipelineLayoutScope.error ?? pipelineLayoutScope.threw ?? 'unknown error'}`,
      );
    }

    const linearPipelineOutcome = await createSpritePipeline(
      activeDevice,
      'sprite-wgsl-pipeline-linear-filtering',
      pipelineLayouts.filtering,
      shaderModule,
    );
    const nearestPipelineOutcome = await createSpritePipeline(
      activeDevice,
      'sprite-wgsl-pipeline-nearest-filtering',
      pipelineLayouts.filtering,
      shaderModule,
    );
    const nearestNonFilteringPipelineOutcome = await createSpritePipeline(
      activeDevice,
      'sprite-wgsl-pipeline-nearest-non-filtering',
      pipelineLayouts.nonFiltering,
      shaderModule,
    );

    const linearPipelinePass =
      linearPipelineOutcome.pipeline !== null &&
      linearPipelineOutcome.validationError === null &&
      linearPipelineOutcome.threw === null;
    const pipelinesRecord = {
      linearFiltering: {
        created: linearPipelineOutcome.pipeline !== null,
        viaAsync: linearPipelineOutcome.viaAsync,
        validationError: linearPipelineOutcome.validationError,
        threw: linearPipelineOutcome.threw,
      },
      nearestFiltering: {
        created: nearestPipelineOutcome.pipeline !== null,
        viaAsync: nearestPipelineOutcome.viaAsync,
        validationError: nearestPipelineOutcome.validationError,
        threw: nearestPipelineOutcome.threw,
      },
      nearestNonFiltering: {
        created: nearestNonFilteringPipelineOutcome.pipeline !== null,
        viaAsync: nearestNonFilteringPipelineOutcome.viaAsync,
        validationError: nearestNonFilteringPipelineOutcome.validationError,
        threw: nearestNonFilteringPipelineOutcome.threw,
      },
    };
    spriteWgsl.pipelines = pipelinesRecord;
    checks.push({
      name: 'sprite-wgsl.pipeline-linear-filtering',
      category: 'required',
      pass: linearPipelinePass,
      expected: { created: true, layout: 'sampler filtering', targetFormat: 'rgba8unorm', blend: 'alpha' },
      actual: pipelinesRecord.linearFiltering,
      detail: 'createRenderPipelineAsync with vs_main/fs_main, 32-byte vertex stride, alpha blend, cull none, no depthStencil',
    });
    checks.push({
      name: 'sprite-wgsl.pipeline-nearest-filtering',
      category: 'observation',
      pass: true,
      expected: 'record pipeline creation with G4b-1 filtering bind group layout',
      actual: pipelinesRecord.nearestFiltering,
    });
    checks.push({
      name: 'sprite-wgsl.pipeline-nearest-non-filtering',
      category: 'observation',
      pass: true,
      expected: 'record pipeline creation with non-filtering bind group layout',
      actual: pipelinesRecord.nearestNonFiltering,
    });

    if (linearPipelineOutcome.pipeline === null) {
      throw new Error(
        `linear-filtering sprite pipeline creation failed: ${linearPipelineOutcome.validationError ?? linearPipelineOutcome.threw ?? 'unknown'}`,
      );
    }
    const linearPipeline = linearPipelineOutcome.pipeline;

    // Sprite resources.
    const spriteTexture = track(
      'sprite-texture-2x2',
      activeDevice.createTexture({
        label: 'sprite-wgsl-texture-2x2',
        size: { width: 2, height: 2, depthOrArrayLayers: 1 },
        format: 'rgba8unorm',
        usage: GPU_TEXTURE_USAGE.TEXTURE_BINDING | GPU_TEXTURE_USAGE.COPY_DST | GPU_TEXTURE_USAGE.COPY_SRC,
        mipLevelCount: 1,
        sampleCount: 1,
        dimension: '2d',
      }),
    );
    // Top-down rows: row0 = blue, red (v=0 in WebGPU); row1 = green, white (v=1).
    const spriteTextureData = new Uint8Array([
      0, 0, 255, 255, 255, 0, 0, 255,
      0, 255, 0, 255, 255, 255, 255, 255,
    ]);
    const spriteTextureWriteScope = await withValidationScope(activeDevice, () => {
      activeDevice.queue.writeTexture(
        { texture: spriteTexture },
        spriteTextureData,
        { offset: 0, bytesPerRow: 8, rowsPerImage: 2 },
        { width: 2, height: 2, depthOrArrayLayers: 1 },
      );
      return true;
    });

    const whiteTexture = track(
      'sprite-white-texture-1x1',
      activeDevice.createTexture({
        label: 'sprite-wgsl-white-1x1',
        size: { width: 1, height: 1, depthOrArrayLayers: 1 },
        format: 'rgba8unorm',
        usage: GPU_TEXTURE_USAGE.TEXTURE_BINDING | GPU_TEXTURE_USAGE.COPY_DST,
        mipLevelCount: 1,
        sampleCount: 1,
        dimension: '2d',
      }),
    );
    const whiteTextureScope = await withValidationScope(activeDevice, () => {
      activeDevice.queue.writeTexture(
        { texture: whiteTexture },
        new Uint8Array([255, 255, 255, 255]),
        { offset: 0, bytesPerRow: 4, rowsPerImage: 1 },
        { width: 1, height: 1, depthOrArrayLayers: 1 },
      );
      return true;
    });

    const uniformBuffer = track(
      'sprite-uniform-64',
      activeDevice.createBuffer({
        label: 'sprite-wgsl-uniform-64',
        size: 64,
        usage: GPU_BUFFER_USAGE.UNIFORM | GPU_BUFFER_USAGE.COPY_DST,
      }),
    );
    // Column-major identity mat4: clip = identity * vec4(position, 0, 1).
    const identity = new Float32Array([
      1, 0, 0, 0,
      0, 1, 0, 0,
      0, 0, 1, 0,
      0, 0, 0, 1,
    ]);
    const uniformWriteScope = await withValidationScope(activeDevice, () => {
      activeDevice.queue.writeBuffer(uniformBuffer, 0, identity);
      return true;
    });

    const nearestSampler = activeDevice.createSampler({
      label: 'sprite-nearest-clamp',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
      magFilter: 'nearest',
      minFilter: 'nearest',
      mipmapFilter: 'nearest',
    });
    const linearSampler = activeDevice.createSampler({
      label: 'sprite-linear-clamp',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
    });
    spriteWgsl.samplers = {
      nearest: { addressMode: 'clamp-to-edge', magFilter: 'nearest', minFilter: 'nearest', mipmapFilter: 'nearest' },
      linear: { addressMode: 'clamp-to-edge', magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear' },
    };
    spriteWgsl.setup = {
      textureWriteValidationError: spriteTextureWriteScope.error,
      textureWriteThrew: spriteTextureWriteScope.threw,
      whiteTextureValidationError: whiteTextureScope.error,
      whiteTextureThrew: whiteTextureScope.threw,
      uniformWriteValidationError: uniformWriteScope.error,
      uniformWriteThrew: uniformWriteScope.threw,
    };

    const linearBindGroupOutcome = await makeSpriteBindGroup(
      activeDevice,
      'sprite-bg-linear-filtering',
      layouts.filteringLayout,
      uniformBuffer,
      spriteTexture,
      linearSampler,
    );
    const nearestFilteringBindGroupOutcome = await makeSpriteBindGroup(
      activeDevice,
      'sprite-bg-nearest-filtering',
      layouts.filteringLayout,
      uniformBuffer,
      spriteTexture,
      nearestSampler,
    );
    const nearestNonFilteringBindGroupOutcome = await makeSpriteBindGroup(
      activeDevice,
      'sprite-bg-nearest-non-filtering',
      layouts.nonFilteringLayout,
      uniformBuffer,
      spriteTexture,
      nearestSampler,
    );
    const whiteLinearBindGroupOutcome = await makeSpriteBindGroup(
      activeDevice,
      'sprite-bg-white-linear-filtering',
      layouts.filteringLayout,
      uniformBuffer,
      whiteTexture,
      linearSampler,
    );

    const linearBindGroupPass =
      linearBindGroupOutcome.bindGroup !== null &&
      linearBindGroupOutcome.validationError === null &&
      linearBindGroupOutcome.threw === null;
    const bindGroupsRecord = {
      linearFiltering: {
        created: linearBindGroupOutcome.bindGroup !== null,
        validationError: linearBindGroupOutcome.validationError,
        threw: linearBindGroupOutcome.threw,
        samplerFilter: 'linear',
        layoutType: 'filtering',
      },
      nearestFiltering: {
        created: nearestFilteringBindGroupOutcome.bindGroup !== null,
        returnedBindGroupObject: nearestFilteringBindGroupOutcome.bindGroup !== null,
        validationError: nearestFilteringBindGroupOutcome.validationError,
        threw: nearestFilteringBindGroupOutcome.threw,
        samplerFilter: 'nearest',
        layoutType: 'filtering',
      },
      nearestNonFiltering: {
        created: nearestNonFilteringBindGroupOutcome.bindGroup !== null,
        validationError: nearestNonFilteringBindGroupOutcome.validationError,
        threw: nearestNonFilteringBindGroupOutcome.threw,
        samplerFilter: 'nearest',
        layoutType: 'non-filtering',
      },
      whiteLinearFiltering: {
        created: whiteLinearBindGroupOutcome.bindGroup !== null,
        validationError: whiteLinearBindGroupOutcome.validationError,
        threw: whiteLinearBindGroupOutcome.threw,
      },
    };
    spriteWgsl.bindGroups = bindGroupsRecord;
    checks.push({
      name: 'sprite-wgsl.bindgroup-linear-filtering',
      category: 'required',
      pass: linearBindGroupPass,
      expected: { created: true, layout: 'filtering', sampler: 'linear' },
      actual: bindGroupsRecord.linearFiltering,
      detail: 'main draw path: linear sampler is accepted by filtering sampler layout',
    });
    checks.push({
      name: 'sprite-wgsl.bindgroup-nearest-filtering',
      category: 'observation',
      pass: true,
      expected: 'record whether nearest sampler is accepted by G4b-1 filtering sampler layout',
      actual: bindGroupsRecord.nearestFiltering,
      detail: 'G4b-1 risk: engine layout hardcodes sampler type filtering while engine sampler filter may be nearest',
    });
    checks.push({
      name: 'sprite-wgsl.bindgroup-nearest-non-filtering',
      category: 'observation',
      pass: true,
      expected: 'record whether nearest sampler is accepted by non-filtering sampler layout',
      actual: bindGroupsRecord.nearestNonFiltering,
    });

    if (linearBindGroupOutcome.bindGroup === null) {
      throw new Error(
        `linear-filtering sprite bind group creation failed: ${linearBindGroupOutcome.validationError ?? linearBindGroupOutcome.threw ?? 'unknown'}`,
      );
    }
    const linearBindGroup = linearBindGroupOutcome.bindGroup;

    const indexBuffer = track(
      'sprite-index-buffer',
      activeDevice.createBuffer({
        label: 'sprite-wgsl-index-buffer',
        size: 24,
        usage: GPU_BUFFER_USAGE.INDEX | GPU_BUFFER_USAGE.COPY_DST,
      }),
    );
    const indexData = new Uint32Array([0, 1, 2, 2, 3, 0]);
    const glUvVertexBuffer = track(
      'sprite-vertex-buffer-gl-uv',
      activeDevice.createBuffer({
        label: 'sprite-wgsl-vertex-buffer-gl-uv',
        size: 128,
        usage: GPU_BUFFER_USAGE.VERTEX | GPU_BUFFER_USAGE.COPY_DST,
      }),
    );
    const webgpuUvVertexBuffer = track(
      'sprite-vertex-buffer-webgpu-uv',
      activeDevice.createBuffer({
        label: 'sprite-wgsl-vertex-buffer-webgpu-uv',
        size: 128,
        usage: GPU_BUFFER_USAGE.VERTEX | GPU_BUFFER_USAGE.COPY_DST,
      }),
    );
    const blendVertexBuffer = track(
      'sprite-vertex-buffer-blend',
      activeDevice.createBuffer({
        label: 'sprite-wgsl-vertex-buffer-blend',
        size: 128,
        usage: GPU_BUFFER_USAGE.VERTEX | GPU_BUFFER_USAGE.COPY_DST,
      }),
    );
    const glUvVertices = buildQuadVertices('gl', [1, 0.5, 1, 1]);
    const webgpuUvVertices = buildQuadVertices('webgpu', [1, 0.5, 1, 1]);
    const blendVertices = buildQuadVertices('gl', [1, 1, 1, 0.5]);
    const bufferWriteScope = await withValidationScope(activeDevice, () => {
      activeDevice.queue.writeBuffer(indexBuffer, 0, indexData);
      activeDevice.queue.writeBuffer(glUvVertexBuffer, 0, glUvVertices);
      activeDevice.queue.writeBuffer(webgpuUvVertexBuffer, 0, webgpuUvVertices);
      activeDevice.queue.writeBuffer(blendVertexBuffer, 0, blendVertices);
      return true;
    });
    spriteWgsl.buffers = {
      vertexStrideBytes: 32,
      vertexLayout: [
        { location: 0, offset: 0, format: 'float32x2', field: 'position' },
        { location: 1, offset: 8, format: 'float32x2', field: 'uv' },
        { location: 2, offset: 16, format: 'float32x4', field: 'color' },
      ],
      vertexCount: 4,
      indexCount: 6,
      indexFormat: 'uint32',
      indexData: Array.from(indexData),
      writeValidationError: bufferWriteScope.error,
      writeThrew: bufferWriteScope.threw,
    };

    const spriteTarget = track(
      'sprite-target-16x16',
      createOffscreenTexture(
        activeDevice,
        'webgpu-feasibility-sprite-target-16x16',
        TARGET_SIZE,
        TARGET_SIZE,
        GPU_TEXTURE_USAGE.RENDER_ATTACHMENT |
          GPU_TEXTURE_USAGE.COPY_SRC |
          GPU_TEXTURE_USAGE.COPY_DST |
          GPU_TEXTURE_USAGE.TEXTURE_BINDING,
      ),
    );

    // ── Main draw: engine WGSL with GL-style UVs (top-left uv=(0,1)) + tint [1,0.5,1,1] ──
    const glUvExpected = {
      background: CLEAR_RGBA,
      quadrants: {
        topLeft: [0, 128, 0, 255] as RgbaTuple,
        topRight: [255, 128, 255, 255] as RgbaTuple,
        bottomLeft: [0, 0, 255, 255] as RgbaTuple,
        bottomRight: [255, 0, 0, 255] as RgbaTuple,
      },
      centerLinear: [96, 80, 120, 255] as RgbaTuple,
    };
    const glUvDraw = await drawSpriteQuad(
      activeDevice,
      spriteTarget,
      linearPipeline,
      linearBindGroup,
      glUvVertexBuffer,
      indexBuffer,
      CLEAR_COLOR,
    );
    const glUvSamples = sampleQuadrants16(glUvDraw.readback.pixels, TARGET_SIZE);
    const glUvBackgroundTL = samplePixel(glUvDraw.readback.pixels, TARGET_SIZE, 0, 0);
    const glUvBackgroundBR = samplePixel(glUvDraw.readback.pixels, TARGET_SIZE, TARGET_SIZE - 1, TARGET_SIZE - 1);
    const glUvQuadrants = {
      topLeft: glUvSamples.topLeft,
      topRight: glUvSamples.topRight,
      bottomLeft: glUvSamples.bottomLeft,
      bottomRight: glUvSamples.bottomRight,
    };
    const glUvPass =
      glUvDraw.validationError === null &&
      glUvDraw.threw === null &&
      glUvDraw.readback.ok &&
      colorsMatch(glUvBackgroundTL, glUvExpected.background, 0) &&
      colorsMatch(glUvBackgroundBR, glUvExpected.background, 0) &&
      quadrantsMatch(glUvQuadrants, glUvExpected.quadrants, 1);
    const centerMatches = colorsMatch(glUvSamples.center, glUvExpected.centerLinear, 2);
    spriteWgsl.drawGlUv = {
      uvConvention: 'gl (top-left uv=(0,1), bottom-right uv=(1,0))',
      vertexColorTint: [1, 0.5, 1, 1],
      textureDataRowsTopDown: [
        { v: 0, texels: ['blue [0,0,255,255]', 'red [255,0,0,255]'] },
        { v: 1, texels: ['green [0,255,0,255]', 'white [255,255,255,255]'] },
      ],
      clearColor: CLEAR_COLOR,
      expected: glUvExpected,
      actual: {
        backgroundTopLeft: glUvBackgroundTL,
        backgroundBottomRight: glUvBackgroundBR,
        quadrants: glUvQuadrants,
        center: glUvSamples.center,
      },
      centerExpectedLinearFilter: glUvExpected.centerLinear,
      centerMatchesLinearFilter: centerMatches,
      validationError: glUvDraw.validationError,
      threw: glUvDraw.threw,
      readback: {
        validationError: glUvDraw.readback.validationError,
        threw: glUvDraw.readback.threw,
        mapResolved: glUvDraw.readback.mapResolved,
        mapError: glUvDraw.readback.mapError,
        bytesPerRow: glUvDraw.readback.bytesPerRow,
        bufferSize: glUvDraw.readback.bufferSize,
        rowPadding: glUvDraw.readback.rowPadding,
        mapMode: glUvDraw.readback.mapMode,
        mapOffset: glUvDraw.readback.mapOffset,
        mapSize: glUvDraw.readback.mapSize,
      },
    };
    pixels['sprite-wgsl.gl-uv-convention'] = {
      width: TARGET_SIZE,
      height: TARGET_SIZE,
      backgroundTopLeft: glUvBackgroundTL,
      backgroundBottomRight: glUvBackgroundBR,
      quadrants: glUvQuadrants,
      center: glUvSamples.center,
      expectedQuadrants: glUvExpected.quadrants,
      expectedCenter: glUvExpected.centerLinear,
    };
    checks.push({
      name: 'sprite-wgsl.draw-gl-uv-convention',
      category: 'required',
      pass: glUvPass,
      expected: {
        background: glUvExpected.background,
        quadrants: glUvExpected.quadrants,
      },
      actual: {
        backgroundTopLeft: glUvBackgroundTL,
        backgroundBottomRight: glUvBackgroundBR,
        quadrants: glUvQuadrants,
        center: glUvSamples.center,
        centerMatchesLinearFilter: centerMatches,
        drawValidationError: glUvDraw.validationError,
        drawThrew: glUvDraw.threw,
        readbackValidationError: glUvDraw.readback.validationError,
        readbackThrew: glUvDraw.readback.threw,
        mapResolved: glUvDraw.readback.mapResolved,
        mapError: glUvDraw.readback.mapError,
      },
      detail:
        'engine sprite-batch.wgsl drawIndexed(6) on 16x16 rgba8unorm; GL-style UV with top-down data shows TL=green/BL=blue (vertical flip: WebGPU v=0 is top); tint [1,0.5,1,1] multiplies texel',
    });
    checks.push({
      name: 'sprite-wgsl.linear-filter-center',
      category: 'observation',
      pass: true,
      expected: glUvExpected.centerLinear,
      actual: {
        center: glUvSamples.center,
        matches: centerMatches,
        note: 'linear filtering blend at quad center (tolerance 2)',
      },
    });

    // ── WebGPU-convention UV draw (top-left uv=(0,0)): top-down orientation ──
    const webgpuUvExpected = {
      quadrants: {
        topLeft: [0, 0, 255, 255] as RgbaTuple,
        topRight: [255, 0, 0, 255] as RgbaTuple,
        bottomLeft: [0, 128, 0, 255] as RgbaTuple,
        bottomRight: [255, 128, 255, 255] as RgbaTuple,
      },
      centerLinear: [96, 48, 135, 255] as RgbaTuple,
    };
    const webgpuUvDraw = await drawSpriteQuad(
      activeDevice,
      spriteTarget,
      linearPipeline,
      linearBindGroup,
      webgpuUvVertexBuffer,
      indexBuffer,
      CLEAR_COLOR,
    );
    const webgpuUvSamples = sampleQuadrants16(webgpuUvDraw.readback.pixels, TARGET_SIZE);
    const webgpuUvQuadrants = {
      topLeft: webgpuUvSamples.topLeft,
      topRight: webgpuUvSamples.topRight,
      bottomLeft: webgpuUvSamples.bottomLeft,
      bottomRight: webgpuUvSamples.bottomRight,
    };
    const webgpuUvMatches =
      webgpuUvDraw.validationError === null &&
      webgpuUvDraw.threw === null &&
      webgpuUvDraw.readback.ok &&
      quadrantsMatch(webgpuUvQuadrants, webgpuUvExpected.quadrants, 1);
    spriteWgsl.drawWebgpuUv = {
      uvConvention: 'webgpu (top-left uv=(0,0), bottom-right uv=(1,1))',
      expectedQuadrants: webgpuUvExpected.quadrants,
      actualQuadrants: webgpuUvQuadrants,
      center: webgpuUvSamples.center,
      expectedCenter: webgpuUvExpected.centerLinear,
      matches: webgpuUvMatches,
      validationError: webgpuUvDraw.validationError,
      readbackValidationError: webgpuUvDraw.readback.validationError,
    };
    pixels['sprite-wgsl.webgpu-uv-convention'] = {
      width: TARGET_SIZE,
      height: TARGET_SIZE,
      quadrants: webgpuUvQuadrants,
      expectedQuadrants: webgpuUvExpected.quadrants,
      center: webgpuUvSamples.center,
    };
    checks.push({
      name: 'sprite-wgsl.draw-webgpu-uv-convention',
      category: 'observation',
      pass: true,
      expected: {
        quadrants: webgpuUvExpected.quadrants,
        note: 'with webgpu UV (v=0 top) uploaded top-down data renders unflipped',
      },
      actual: {
        quadrants: webgpuUvQuadrants,
        matches: webgpuUvMatches,
        center: webgpuUvSamples.center,
        validationError: webgpuUvDraw.validationError,
        readbackValidationError: webgpuUvDraw.readback.validationError,
      },
      detail: 'WGSL textureSample v direction evidence: v=0 samples uploaded texture row 0 (top)',
    });

    // ── Alpha blend draw ─────────────────────────────────────────────────
    const blendExpected: RgbaTuple = [128, 128, 255, 255];
    let blendOutcome: DrawOutcome | null = null;
    const blendBindGroupError: string | null =
      whiteLinearBindGroupOutcome.validationError ?? whiteLinearBindGroupOutcome.threw;
    if (whiteLinearBindGroupOutcome.bindGroup !== null) {
      blendOutcome = await drawSpriteQuad(
        activeDevice,
        spriteTarget,
        linearPipeline,
        whiteLinearBindGroupOutcome.bindGroup,
        blendVertexBuffer,
        indexBuffer,
        { r: 0, g: 0, b: 1, a: 1 },
      );
    }
    const blendSamples = blendOutcome === null ? null : sampleQuadrants16(blendOutcome.readback.pixels, TARGET_SIZE);
    const blendBackground = blendOutcome === null ? null : samplePixel(blendOutcome.readback.pixels, TARGET_SIZE, 0, 0);
    const blendPass =
      blendOutcome !== null &&
      blendDrawOk(blendOutcome) &&
      colorsMatch(blendSamples?.topLeft ?? null, blendExpected, 1) &&
      colorsMatch(blendSamples?.center ?? null, blendExpected, 1) &&
      colorsMatch(blendBackground, [0, 0, 255, 255], 0);
    spriteWgsl.alphaBlend = {
      clearColor: { r: 0, g: 0, b: 1, a: 1 },
      vertexColor: [1, 1, 1, 0.5],
      texture: 'white 1x1 [255,255,255,255]',
      expectedCenter: blendExpected,
      actualCenter: blendSamples?.center ?? null,
      actualTopLeft: blendSamples?.topLeft ?? null,
      background: blendBackground,
      validationError: blendOutcome?.validationError ?? null,
      threw: blendOutcome?.threw ?? null,
      bindGroupError: blendBindGroupError,
      readbackValidationError: blendOutcome?.readback.validationError ?? null,
      readbackMapError: blendOutcome?.readback.mapError ?? null,
    };
    pixels['sprite-wgsl.alpha-blend'] = {
      center: blendSamples?.center ?? null,
      topLeft: blendSamples?.topLeft ?? null,
      background: blendBackground,
    };
    checks.push({
      name: 'sprite-wgsl.alpha-blend',
      category: 'required',
      pass: blendPass,
      expected: {
        center: blendExpected,
        background: [0, 0, 255, 255],
        blend: 'color (src-alpha, one-minus-src-alpha) / alpha (one, one-minus-src-alpha) add',
      },
      actual: spriteWgsl.alphaBlend,
      detail: 'src=(1,1,1,0.5) over blue dst: rgb = src*srcA + dst*(1-srcA) = (0.5,0.5,1.0) -> [128,128,255,255]; alpha = 0.5 + 1*0.5 = 1',
    });

    // ── Nearest sampler with non-filtering layout draw (observation) ─────
    let nearestDrawRecord: Record<string, unknown> = {
      skipped: true,
      reason: 'nearest sampler pipeline/bindGroup unavailable',
    };
    if (
      nearestNonFilteringPipelineOutcome.pipeline !== null &&
      nearestNonFilteringBindGroupOutcome.bindGroup !== null
    ) {
      const nearestDraw = await drawSpriteQuad(
        activeDevice,
        spriteTarget,
        nearestNonFilteringPipelineOutcome.pipeline,
        nearestNonFilteringBindGroupOutcome.bindGroup,
        glUvVertexBuffer,
        indexBuffer,
        CLEAR_COLOR,
      );
      const nearestSamples = sampleQuadrants16(nearestDraw.readback.pixels, TARGET_SIZE);
      const nearestQuadrants = {
        topLeft: nearestSamples.topLeft,
        topRight: nearestSamples.topRight,
        bottomLeft: nearestSamples.bottomLeft,
        bottomRight: nearestSamples.bottomRight,
      };
      const nearestMatches =
        nearestDraw.validationError === null &&
        nearestDraw.readback.ok &&
        quadrantsMatch(nearestQuadrants, glUvExpected.quadrants, 1);
      nearestDrawRecord = {
        skipped: false,
        uvConvention: 'gl (top-left uv=(0,1))',
        expectedQuadrants: glUvExpected.quadrants,
        actualQuadrants: nearestQuadrants,
        center: nearestSamples.center,
        matches: nearestMatches,
        validationError: nearestDraw.validationError,
        threw: nearestDraw.threw,
        readbackValidationError: nearestDraw.readback.validationError,
        readbackMapError: nearestDraw.readback.mapError,
      };
      pixels['sprite-wgsl.nearest-non-filtering'] = {
        quadrants: nearestQuadrants,
        center: nearestSamples.center,
      };
    }
    spriteWgsl.nearestNonFilteringDraw = nearestDrawRecord;
    checks.push({
      name: 'sprite-wgsl.nearest-non-filtering-draw',
      category: 'observation',
      pass: true,
      expected: 'record nearest sampler draw using non-filtering bind group layout',
      actual: nearestDrawRecord,
    });

    // ── Nearest sampler with G4b-1 filtering layout draw (observation) ───
    let nearestFilteringDrawRecord: Record<string, unknown> = {
      skipped: true,
      reason: 'nearest sampler filtering bindGroup unavailable',
    };
    if (nearestFilteringBindGroupOutcome.bindGroup !== null) {
      const nearestFilteringDraw = await drawSpriteQuad(
        activeDevice,
        spriteTarget,
        linearPipeline,
        nearestFilteringBindGroupOutcome.bindGroup,
        glUvVertexBuffer,
        indexBuffer,
        CLEAR_COLOR,
      );
      const nearestFilteringSamples = sampleQuadrants16(
        nearestFilteringDraw.readback.pixels,
        TARGET_SIZE,
      );
      const nearestFilteringQuadrants = {
        topLeft: nearestFilteringSamples.topLeft,
        topRight: nearestFilteringSamples.topRight,
        bottomLeft: nearestFilteringSamples.bottomLeft,
        bottomRight: nearestFilteringSamples.bottomRight,
      };
      const nearestExpectedCenter: RgbaTuple = [0, 128, 0, 255];
      const nearestFilteringMatches =
        nearestFilteringDraw.validationError === null &&
        nearestFilteringDraw.readback.ok &&
        quadrantsMatch(nearestFilteringQuadrants, glUvExpected.quadrants, 1);
      nearestFilteringDrawRecord = {
        skipped: false,
        uvConvention: 'gl (top-left uv=(0,1))',
        expectedQuadrants: glUvExpected.quadrants,
        actualQuadrants: nearestFilteringQuadrants,
        center: nearestFilteringSamples.center,
        expectedNearestCenter: nearestExpectedCenter,
        centerMatchesNearest: colorsMatch(nearestFilteringSamples.center, nearestExpectedCenter, 1),
        matches: nearestFilteringMatches,
        validationError: nearestFilteringDraw.validationError,
        threw: nearestFilteringDraw.threw,
        readbackValidationError: nearestFilteringDraw.readback.validationError,
        readbackMapError: nearestFilteringDraw.readback.mapError,
        drawValidationError: nearestFilteringDraw.validationError,
      };
      pixels['sprite-wgsl.nearest-filtering'] = {
        quadrants: nearestFilteringQuadrants,
        center: nearestFilteringSamples.center,
      };
    }
    spriteWgsl.nearestFilteringDraw = nearestFilteringDrawRecord;
    checks.push({
      name: 'sprite-wgsl.nearest-filtering-draw',
      category: 'observation',
      pass: true,
      expected: 'record nearest sampler draw with G4b-1 filtering bind group layout',
      actual: nearestFilteringDrawRecord,
      detail: 'center pixel distinguishes nearest ([0,128,0,255]) from linear ([96,80,120,255])',
    });

    // Cleanup
    for (const entry of destroyables.splice(0)) {
      try {
        entry.destroy();
        destroyedCount += 1;
      } catch (captured) {
        cleanupErrors.push(`${entry.label}: ${errorMessage(captured)}`);
      }
    }
    try {
      activeDevice.destroy?.();
    } catch (captured) {
      cleanupErrors.push(`device: ${errorMessage(captured)}`);
    }
  } catch (captured) {
    error = errorMessage(captured);
    console.error(`[webgpu-feasibility] fatal: ${error}`);
    if (captured instanceof Error && typeof captured.stack === 'string') {
      console.error(captured.stack);
    }
    for (const entry of destroyables.splice(0)) {
      try {
        entry.destroy();
        destroyedCount += 1;
      } catch (cleanupError) {
        cleanupErrors.push(`${entry.label}: ${errorMessage(cleanupError)}`);
      }
    }
    try {
      device?.destroy?.();
    } catch {
      // best-effort
    }
  }

  const requiredChecks = checks.filter((check) => check.category === 'required');
  const requiredFailed = requiredChecks.filter((check) => !check.pass).map((check) => check.name);
  const ok = error === undefined && requiredChecks.length > 0 && requiredFailed.length === 0;
  const diagnostics: Record<string, unknown> = {
    uncapturedErrors,
    deviceLost: lostState.value,
    cleanup: { destroyedCount, errors: cleanupErrors },
    requiredCheckCount: requiredChecks.length,
    observationCheckCount: checks.length - requiredChecks.length,
    requiredFailed,
  };

  return {
    ok,
    checks,
    facts,
    canvasFormat,
    offscreenReadback,
    uploads,
    spriteWgsl,
    pixels,
    diagnostics,
    ...(error === undefined ? {} : { error }),
  };
}

function blendDrawOk(outcome: DrawOutcome): boolean {
  return (
    outcome.validationError === null &&
    outcome.threw === null &&
    outcome.readback.validationError === null &&
    outcome.readback.threw === null &&
    outcome.readback.mapResolved &&
    outcome.readback.mapError === null
  );
}

void runSuite().then(
  (result) => {
    (globalThis as unknown as BrowserGlobalScope).__VENTO_WEBGPU_FEASIBILITY_RESULT__ = result;
    try {
      const doc = (globalThis as unknown as BrowserGlobalScope).document;
      const status = doc?.getElementById?.('status');
      if (status) {
        status.textContent = JSON.stringify(
          {
            ok: result.ok,
            error: result.error,
            checks: result.checks.length,
            requiredFailed: result.checks
              .filter((check) => check.category === 'required' && !check.pass)
              .map((check) => check.name),
          },
          null,
          2,
        );
      }
    } catch {
      // DOM status display is diagnostic only
    }
  },
  (captured: unknown) => {
    const message = errorMessage(captured);
    const fallback: WebGPUFeasibilityPageResult = {
      ok: false,
      checks: [],
      facts: {},
      canvasFormat: {},
      offscreenReadback: {},
      uploads: {},
      spriteWgsl: {},
      pixels: {},
      diagnostics: { uncapturedErrors: [], deviceLost: null, cleanup: null },
      error: `unexpected page failure: ${message}`,
    };
    (globalThis as unknown as BrowserGlobalScope).__VENTO_WEBGPU_FEASIBILITY_RESULT__ = fallback;
    console.error(`[webgpu-feasibility] unexpected rejection: ${message}`);
  },
);
