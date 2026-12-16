/**
 * VentoGame P3 Environment Demo — browser entry (bundled by
 * tools/spikes/environment-demo/run.ts).
 *
 * Integration path:
 *   navigator.gpu.requestAdapter / requestDevice (real GPUDevice passed into the DOM-free
 *   WebGPUDeviceLike boundary) → WebGPUDevice + WebGPUScreenProvider (visible canvas,
 *   rgba8unorm / opaque) and a hidden canvas WebGL2 reference (WebGL2GraphicsDevice) →
 *   EnvironmentController drives ONE 96-byte EnvironmentUniforms UBO per backend, shared by
 *   EnvironmentSkyRenderer / EnvironmentSurfaceRenderer / EnvironmentWeatherRenderer →
 *   RenderGraph with three serial fullscreen passes (Sky clear → Surface alpha-load →
 *   Weather alpha-load) on a 320×180 RGBA8 offscreen target → readPixelsAsync (WebGPU) /
 *   readPixels (WebGL2) → hashRgbaImage + compareRgbaImages across backends, across the five
 *   presets and across a deterministic transition.
 *
 * In the same page, the visible WebGPU canvas presents the current preset through the same
 * three-pass graph (captured with canvas.toDataURL), and the offscreen target PNG is checked
 * via captureScreenshotAsync.
 *
 * This file is browser glue (example, not packages/**): structural browser types live on
 * globalThis because the tsconfig lib has no DOM. No shader source text is written here; the
 * build-time generated GLSL + meta bundles and the WGSL sources are injected at bundle time
 * via __VENTO_ENV_{SKY,SURFACE,WEATHER}_{SHADER,WGSL}__, and the surface shader is compiled
 * from examples/environment-demo/shaders/environment-surface.wgsl by the spike driver.
 */

import {
  captureScreenshotAsync,
  compareRgbaImages,
  hashRgbaImage,
  RenderGraph,
  WebGL2GraphicsDevice,
  WebGPUDevice,
  WebGPUTextureUsage,
  type GraphicsDevice,
  type ReadPixelsResult,
  type RenderTarget,
  type WebGL2Context,
  type WebGPUScreenProvider,
  type WebGPUTexture,
  type WebGPUDeviceLike,
} from '@ventogame/graphics';
import {
  EnvironmentController,
  type EnvironmentPreset,
  type EnvironmentUniforms,
} from '@ventogame/environment';
import {
  EnvironmentSkyRenderer,
  EnvironmentSurfaceRenderer,
  EnvironmentUniformBuffer,
  EnvironmentWeatherRenderer,
  environmentShaderFromGenerated,
  environmentShaderFromWgsl,
  type EnvironmentShader,
} from '@ventogame/environment-renderer';

// ── Build-time injected shader assets (no shader source in this file) ───────

interface EnvShaderBundleLike {
  readonly meta: unknown;
  readonly files: Readonly<Record<string, string>>;
}

declare const __VENTO_ENV_SKY_SHADER__: EnvShaderBundleLike;
declare const __VENTO_ENV_SKY_WGSL__: string;
declare const __VENTO_ENV_SURFACE_SHADER__: EnvShaderBundleLike;
declare const __VENTO_ENV_SURFACE_WGSL__: string;
declare const __VENTO_ENV_WEATHER_SHADER__: EnvShaderBundleLike;
declare const __VENTO_ENV_WEATHER_WGSL__: string;

// ── Structural browser types (tsconfig lib is ES2022, no DOM) ────────────────

interface CanvasElementLike {
  width: number;
  height: number;
  getContext(contextId: string, options?: unknown): unknown;
  toDataURL?(type?: string): string;
}

interface DocumentLike {
  getElementById?(id: string): unknown;
}

interface ImageBitmapLike {
  close?(): void;
}

interface Canvas2DContextLike {
  drawImage(image: unknown, x: number, y: number): void;
  getImageData(x: number, y: number, width: number, height: number): { readonly data: Uint8ClampedArray | Uint8Array };
}

interface OffscreenCanvasLike {
  width: number;
  height: number;
  getContext(contextId: '2d'): Canvas2DContextLike | null;
}

interface FeatureSetLike {
  forEach?(callback: (value: string) => void): void;
}

interface RawGpuErrorLike {
  readonly message?: string;
}

interface RawGpuDeviceLike {
  readonly features?: unknown;
  readonly limits?: Record<string, unknown>;
  readonly lost?: Promise<unknown>;
  addEventListener?(type: string, listener: (event: unknown) => void): void;
  pushErrorScope?(filter: string): void;
  popErrorScope?(): Promise<RawGpuErrorLike | null>;
  destroy?(): void;
}

interface RawGpuAdapterLike {
  readonly info?: unknown;
  readonly features?: FeatureSetLike;
  readonly limits?: Record<string, unknown>;
  requestDevice(descriptor?: Record<string, unknown>): Promise<RawGpuDeviceLike>;
}

interface BrowserGpuLike {
  requestAdapter(options?: Record<string, unknown>): Promise<RawGpuAdapterLike | null>;
  getPreferredCanvasFormat(): string;
}

interface GpuCanvasContextLike {
  configure(config: Record<string, unknown>): void;
  unconfigure?(): void;
  getCurrentTexture(): unknown;
}

interface BrowserNavigatorLike {
  readonly userAgent?: string;
  readonly gpu?: BrowserGpuLike;
}

interface PerformanceLike {
  now(): number;
}

interface BrowserGlobalScope {
  readonly navigator?: BrowserNavigatorLike;
  readonly document?: DocumentLike;
  readonly OffscreenCanvas?: new (width: number, height: number) => OffscreenCanvasLike;
  readonly Blob?: new (parts: readonly unknown[], options?: { readonly type?: string }) => unknown;
  readonly createImageBitmap?: (source: unknown) => Promise<ImageBitmapLike>;
  readonly atob?: (data: string) => string;
  readonly setTimeout?: (callback: () => void, ms: number) => unknown;
  readonly performance?: PerformanceLike;
  addEventListener?(type: string, listener: (event: unknown) => void): void;
  __ventoEnvironmentDemo?: unknown;
  __ventoEnvironmentDemoResult__?: unknown;
  __ventoEnvironmentDemoError?: string | null;
}

// ── Constants / presets ──────────────────────────────────────────────────────

const WIDTH = 320;
const HEIGHT = 180;
const SCENE_CLEAR_COLOR: readonly [number, number, number, number] = [0, 0, 0, 1];
/**
 * Cross-backend pixel tolerance. Starts at 0; if real-driver floating-point differences
 * exist they are reported honestly (mismatchPixels / maxChannelDelta) and may only be
 * relaxed to <= 1 (never hidden).
 */
const DUAL_BACKEND_TOLERANCE = 0;
const PRESET_DIFF_MIN_MISMATCH_PIXELS = 500;
const PRESET_DIFF_MIN_MAX_CHANNEL_DELTA = 16;
const IDLE_FRAMES = 120;
const IDLE_FRAME_MS = 16;
const TRANSITION_MS = 1000;
const TRANSITION_STEP_MS = 250;
const PASS_NAMES = ['environment-sky', 'environment-surface', 'environment-weather'] as const;

type PresetName = 'day-clear' | 'night-clear' | 'rain' | 'fog' | 'snow';

interface DemoPresetSpec {
  readonly name: PresetName;
  readonly description: string;
  readonly preset: EnvironmentPreset;
}

const PRESET_SPECS: readonly DemoPresetSpec[] = [
  {
    name: 'day-clear',
    description: 'noon clear sky, bright-day lighting, warm sunlight, light wind',
    preset: {
      version: 1,
      id: 'day-clear',
      name: 'Day Clear',
      time: { hour: 12, minute: 0, day: 1, season: 'spring' },
      weather: { type: 'clear', intensity: 0, wind: { direction: [1, 0], speed: 0.6 } },
      lighting: { preset: 'bright-day' },
      atmosphere: { fog: 0 },
    },
  },
  {
    name: 'night-clear',
    description: '22:00 clear night, low blue ambient, lit windows',
    preset: {
      version: 1,
      id: 'night-clear',
      name: 'Night Clear',
      time: { hour: 22, minute: 0, day: 1, season: 'spring' },
      weather: { type: 'clear', intensity: 0, wind: { direction: [1, 0], speed: 0.3 } },
      lighting: { preset: 'auto' },
      atmosphere: { fog: 0 },
    },
  },
  {
    name: 'rain',
    description: 'afternoon rain, high wetness, overcast lighting, wet road / pond highlights',
    preset: {
      version: 1,
      id: 'rain',
      name: 'Rain',
      time: { hour: 14, minute: 0, day: 1, season: 'spring' },
      weather: { type: 'rain', intensity: 0.85, wind: { direction: [0.6, -0.8], speed: 4.0 } },
      lighting: { preset: 'overcast-soft' },
      atmosphere: { fog: 0.15 },
    },
  },
  {
    name: 'fog',
    description: 'morning fog, heavy fogDensity, strong distance blend to fogColor',
    preset: {
      version: 1,
      id: 'fog',
      name: 'Fog',
      time: { hour: 9, minute: 0, day: 1, season: 'spring' },
      weather: { type: 'fog', intensity: 0.65, wind: { direction: [1, 0], speed: 0.5 } },
      lighting: { preset: 'overcast-soft' },
      atmosphere: { fog: 0.15 },
    },
  },
  {
    name: 'snow',
    description: 'late-morning snow, snow-covered roofs / ground, desaturated palette',
    preset: {
      version: 1,
      id: 'snow',
      name: 'Snow',
      time: { hour: 11, minute: 0, day: 1, season: 'winter' },
      weather: { type: 'snow', intensity: 0.85, wind: { direction: [-0.4, 0.9], speed: 2.0 } },
      lighting: { preset: 'overcast-soft' },
      atmosphere: { fog: 0.1 },
    },
  },
];

// ── Small helpers ────────────────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function requireRecord(value: unknown, what: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${what} must be an object`);
  return value;
}

function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function hashText(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index) & 0xff;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function finiteNumber(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

function roundMs(value: number): number {
  return Math.round(finiteNumber(value) * 1000) / 1000;
}

function average(values: readonly number[]): number {
  if (values.length === 0) return 0;
  let total = 0;
  for (const value of values) total += finiteNumber(value);
  return total / values.length;
}

function maxOf(values: readonly number[]): number {
  let max = 0;
  for (const value of values) max = Math.max(max, finiteNumber(value));
  return max;
}

function nowMs(): number {
  const perf = (globalThis as unknown as BrowserGlobalScope).performance;
  return perf !== undefined && typeof perf.now === 'function' ? perf.now() : 0;
}

function waitMs(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const setTimeoutFn = (globalThis as unknown as BrowserGlobalScope).setTimeout;
    if (typeof setTimeoutFn === 'function') setTimeoutFn(resolve, ms);
    else resolve();
  });
}

function snapshotGraphicsDevice(device: GraphicsDevice): Record<string, unknown> {
  return {
    backend: device.backend,
    featureLevel: device.featureLevel,
    caps: {
      ...device.caps,
      shaderLanguage: [...device.caps.shaderLanguage],
      extensions: [...device.caps.extensions],
    },
    limits: { ...device.limits },
  };
}

function snapshotLimits(source: unknown): Record<string, number> {
  const names = [
    'maxTextureDimension2D',
    'maxTextureDimension3D',
    'maxTextureArrayLayers',
    'maxBindGroups',
    'maxBindingsPerBindGroup',
    'maxVertexAttributes',
    'maxVertexBuffers',
    'maxVertexBufferArrayStride',
    'maxColorAttachments',
    'maxSampledTexturesPerShaderStage',
    'maxSamplersPerShaderStage',
    'maxUniformBuffersPerShaderStage',
    'maxUniformBufferBindingSize',
    'minUniformBufferOffsetAlignment',
    'maxStorageBuffersPerShaderStage',
    'maxStorageTexturesPerShaderStage',
    'maxStorageBufferBindingSize',
    'minStorageBufferOffsetAlignment',
    'maxComputeWorkgroupsPerDimension',
    'maxBufferSize',
  ];
  const out: Record<string, number> = {};
  if (!isRecord(source)) return out;
  for (const name of names) {
    const value = source[name];
    if (typeof value === 'number') out[name] = value;
  }
  return out;
}

function snapshotFeatures(source: unknown): string[] {
  const out: string[] = [];
  if (typeof source === 'object' && source !== null) {
    const featureSet = source as FeatureSetLike;
    if (typeof featureSet.forEach === 'function') {
      featureSet.forEach((value) => {
        if (typeof value === 'string') out.push(value);
      });
    }
  }
  return [...new Set(out)].sort();
}

function snapshotAdapterInfo(info: unknown): Record<string, unknown> | null {
  if (!isRecord(info)) return null;
  const out: Record<string, unknown> = {};
  for (const key of ['vendor', 'architecture', 'device', 'description', 'isFallbackAdapter']) {
    const value = info[key];
    if (typeof value === 'string' || typeof value === 'boolean') out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : null;
}

function drainGlErrors(gl: WebGL2Context): string[] {
  const out: string[] = [];
  for (let index = 0; index < 16; index += 1) {
    const code = gl.getError();
    if (code === 0) break;
    out.push(`0x${code.toString(16)}`);
  }
  return out;
}

interface UniformsSnapshot {
  readonly sunDirection: readonly number[];
  readonly sunColor: readonly number[];
  readonly ambientColor: readonly number[];
  readonly fogColor: readonly number[];
  readonly fogDensity: number;
  readonly timeOfDay: number;
  readonly wetness: number;
  readonly snowAmount: number;
  readonly wind: readonly number[];
}

function snapshotUniforms(uniforms: Readonly<EnvironmentUniforms>): UniformsSnapshot {
  return {
    sunDirection: [...uniforms.sunDirection],
    sunColor: [...uniforms.sunColor],
    ambientColor: [...uniforms.ambientColor],
    fogColor: [...uniforms.fogColor],
    fogDensity: uniforms.fogDensity,
    timeOfDay: uniforms.timeOfDay,
    wetness: uniforms.wetness,
    snowAmount: uniforms.snowAmount,
    wind: [...uniforms.wind],
  };
}

function snapshotPreset(preset: EnvironmentPreset): Record<string, unknown> {
  return JSON.parse(JSON.stringify(preset)) as Record<string, unknown>;
}

// ── PNG helpers (for canvas / offscreen screenshot verification) ─────────────

function parsePngHeader(png: Uint8Array): {
  readonly signatureOk: boolean;
  readonly width: number;
  readonly height: number;
  readonly bitDepth: number;
  readonly colorType: number;
} {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  let signatureOk = png.length >= 33;
  if (signatureOk) {
    for (let index = 0; index < signature.length; index += 1) {
      if (png[index] !== signature[index]) {
        signatureOk = false;
        break;
      }
    }
  }
  if (!signatureOk) return { signatureOk: false, width: 0, height: 0, bitDepth: 0, colorType: 0 };
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  return {
    signatureOk: true,
    width: view.getUint32(16),
    height: view.getUint32(20),
    bitDepth: png[24] ?? 0,
    colorType: png[25] ?? 0,
  };
}

async function decodePngPixels(png: Uint8Array, width: number, height: number): Promise<Uint8Array | null> {
  const scope = globalThis as unknown as BrowserGlobalScope;
  const createImageBitmapFn = scope.createImageBitmap;
  const BlobCtor = scope.Blob;
  if (typeof createImageBitmapFn !== 'function' || typeof BlobCtor !== 'function') return null;
  const blob = new BlobCtor([png], { type: 'image/png' });
  const bitmap = await createImageBitmapFn(blob);
  try {
    let context2d: Canvas2DContextLike | null = null;
    if (typeof scope.OffscreenCanvas === 'function') {
      const offscreen = new scope.OffscreenCanvas(width, height);
      context2d = offscreen.getContext('2d');
    }
    if (context2d === null) return null;
    context2d.drawImage(bitmap, 0, 0);
    const imageData = context2d.getImageData(0, 0, width, height);
    return Uint8Array.from(imageData.data);
  } finally {
    bitmap.close?.();
  }
}

function decodeBase64(base64: string): Uint8Array {
  const atobFn = (globalThis as unknown as BrowserGlobalScope).atob;
  if (typeof atobFn !== 'function') throw new Error('atob unavailable for data URL decoding');
  const binary = atobFn(base64);
  const out = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) out[index] = binary.charCodeAt(index);
  return out;
}

function parseDataUrlPng(dataUrl: string): Uint8Array {
  const marker = ';base64,';
  const position = dataUrl.indexOf(marker);
  if (position < 0) throw new Error('canvas.toDataURL did not return a base64 data URL');
  return decodeBase64(dataUrl.slice(position + marker.length));
}

// ── Shader assets / info ────────────────────────────────────────────────────

interface LoadedEnvShader {
  readonly glsl: EnvironmentShader;
  readonly wgsl: EnvironmentShader;
  readonly info: Record<string, unknown>;
}

function loadEnvShader(
  name: string,
  wgslDefine: string,
  shaderDefine: string,
  bundleInput: unknown,
  wgslInput: unknown,
): LoadedEnvShader {
  const bundle = requireRecord(bundleInput, `${name} shader bundle`);
  const rawFiles = requireRecord(bundle['files'], `${name} shader bundle.files`);
  const files: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawFiles)) {
    if (typeof value === 'string') files[key] = value;
  }
  if (Object.keys(files).length === 0) {
    throw new Error(`${name} shader bundle.files is empty`);
  }
  if (typeof wgslInput !== 'string' || wgslInput.trim().length === 0) {
    throw new Error(`${name} WGSL define is missing or empty`);
  }
  const meta = bundle['meta'];
  const glsl = environmentShaderFromGenerated(meta, files);
  const wgsl = environmentShaderFromWgsl(wgslInput, {
    vertexEntryPoint: glsl.vertexEntryPoint,
    fragmentEntryPoint: glsl.fragmentEntryPoint,
  });
  const metaRecord = isRecord(meta) ? meta : null;
  const rawStages = metaRecord !== null && Array.isArray(metaRecord['stages']) ? metaRecord['stages'] : [];
  const metaFiles: string[] = [];
  for (const stage of rawStages) {
    if (isRecord(stage) && typeof stage['file'] === 'string') metaFiles.push(stage['file']);
  }
  metaFiles.sort();
  const info: Record<string, unknown> = {
    name,
    defines: { shader: shaderDefine, wgsl: wgslDefine },
    wgsl: {
      bytes: utf8ByteLength(wgslInput),
      charLength: wgslInput.length,
      hash: hashText(wgslInput),
      entryPoints: [glsl.vertexEntryPoint, glsl.fragmentEntryPoint],
      sharedVertexFragmentSource: wgsl.vertexCode === wgslInput && wgsl.fragmentCode === wgslInput,
    },
    glsl: {
      vertexBytes: glsl.vertexCode.length,
      fragmentBytes: glsl.fragmentCode.length,
      vertexEntryPoint: glsl.vertexEntryPoint,
      fragmentEntryPoint: glsl.fragmentEntryPoint,
      vertexUniformBlocks: glsl.vertexBindings?.uniformBlocks.length ?? 0,
      fragmentUniformBlocks: glsl.fragmentBindings?.uniformBlocks.length ?? 0,
      metaBytes: JSON.stringify(meta).length,
      metaFiles,
      files: Object.keys(files).sort(),
    },
  };
  return { glsl, wgsl, info };
}

// ── Backend runtime (identical code path for both devices) ──────────────────

type BackendName = 'webgpu' | 'webgl2';

interface EnvShaderSet {
  readonly sky: EnvironmentShader;
  readonly surface: EnvironmentShader;
  readonly weather: EnvironmentShader;
}

interface FrameProof {
  readonly drawCalls: number;
  readonly uniformUploads: number;
  readonly executed: readonly string[];
  readonly skipped: readonly string[];
  readonly degradations: number;
}

interface BackendRuntime {
  readonly name: BackendName;
  readonly device: GraphicsDevice;
  readonly target: RenderTarget;
  readonly uniforms: EnvironmentUniformBuffer;
  readonly sky: EnvironmentSkyRenderer;
  readonly surface: EnvironmentSurfaceRenderer;
  readonly weather: EnvironmentWeatherRenderer;
  readonly sceneGraph: RenderGraph;
  readonly screenGraph: RenderGraph | null;
  totalDraws(): number;
  drawStats(): Record<string, number>;
  renderSceneFrame(): FrameProof;
  renderScreenFrame(): FrameProof | null;
}

function buildEnvironmentGraph(
  target: RenderTarget,
  sky: EnvironmentSkyRenderer,
  surface: EnvironmentSurfaceRenderer,
  weather: EnvironmentWeatherRenderer,
): RenderGraph {
  const graph = new RenderGraph();
  graph.addPass({
    name: PASS_NAMES[0],
    target,
    inputs: [],
    enabled: true,
    clearColor: SCENE_CLEAR_COLOR,
    execute(context) {
      sky.render(context.passEncoder);
    },
  });
  graph.addPass({
    name: PASS_NAMES[1],
    target,
    inputs: [],
    enabled: true,
    execute(context) {
      surface.render(context.passEncoder);
    },
  });
  graph.addPass({
    name: PASS_NAMES[2],
    target,
    inputs: [],
    enabled: true,
    execute(context) {
      weather.render(context.passEncoder);
    },
  });
  return graph;
}

function createBackendRuntime(
  name: BackendName,
  device: GraphicsDevice,
  controller: EnvironmentController,
  shaders: EnvShaderSet,
  withScreenGraph: boolean,
): BackendRuntime {
  const target = device.createRenderTarget({
    label: `environment-demo:${name}:scene`,
    width: WIDTH,
    height: HEIGHT,
    colorFormat: 'RGBA8',
  });
  const uniforms = new EnvironmentUniformBuffer(device, controller, {
    label: `environment-demo:${name}:uniforms`,
  });
  const sky = new EnvironmentSkyRenderer(device, uniforms, {
    shader: shaders.sky,
    label: `environment-demo:${name}:sky`,
  });
  const surface = new EnvironmentSurfaceRenderer(device, uniforms, {
    shader: shaders.surface,
    label: `environment-demo:${name}:surface`,
  });
  const weather = new EnvironmentWeatherRenderer(device, uniforms, {
    shader: shaders.weather,
    label: `environment-demo:${name}:weather`,
  });
  const sceneGraph = buildEnvironmentGraph(target, sky, surface, weather);
  const screenGraph = withScreenGraph
    ? buildEnvironmentGraph(device.getScreenRenderTarget(), sky, surface, weather)
    : null;

  const totalDraws = (): number =>
    sky.getStats().drawCount + surface.getStats().drawCount + weather.getStats().drawCount;
  const drawStats = (): Record<string, number> => {
    const skyDraws = sky.getStats().drawCount;
    const surfaceDraws = surface.getStats().drawCount;
    const weatherDraws = weather.getStats().drawCount;
    return {
      sky: skyDraws,
      surface: surfaceDraws,
      weather: weatherDraws,
      total: skyDraws + surfaceDraws + weatherDraws,
    };
  };
  const executeMeasured = (graph: RenderGraph): FrameProof => {
    const beforeDraws = totalDraws();
    const beforeUploads = uniforms.uploadCount;
    const report = graph.execute(device);
    const afterDraws = totalDraws();
    const afterUploads = uniforms.uploadCount;
    return {
      drawCalls: afterDraws - beforeDraws,
      uniformUploads: afterUploads - beforeUploads,
      executed: [...report.executed],
      skipped: [...report.skipped],
      degradations: report.degradations.length,
    };
  };

  return {
    name,
    device,
    target,
    uniforms,
    sky,
    surface,
    weather,
    sceneGraph,
    screenGraph,
    totalDraws,
    drawStats,
    renderSceneFrame: () => executeMeasured(sceneGraph),
    renderScreenFrame: () => (screenGraph === null ? null : executeMeasured(screenGraph)),
  };
}

// ── Comparison summary ───────────────────────────────────────────────────────

interface ComparisonRecord {
  readonly passed: boolean;
  readonly width: number;
  readonly height: number;
  readonly expectedWidth: number;
  readonly expectedHeight: number;
  readonly dimensionsMatch: boolean;
  readonly mismatchPixels: number;
  readonly mismatchRatio: number;
  readonly maxChannelDelta: number | null;
  readonly tolerance: number;
  readonly actualHash: string;
  readonly expectedHash: string;
  readonly hashesMatch: boolean;
}

function summarizeComparison(
  actual: ReadPixelsResult,
  expected: ReadPixelsResult,
  tolerance: number,
): ComparisonRecord {
  const result = compareRgbaImages(actual, expected, { tolerance });
  const actualHash = hashRgbaImage(actual);
  const expectedHash = hashRgbaImage(expected);
  return {
    passed: result.passed,
    width: result.width,
    height: result.height,
    expectedWidth: result.expectedWidth,
    expectedHeight: result.expectedHeight,
    dimensionsMatch: result.dimensionsMatch,
    mismatchPixels: result.mismatchPixels,
    mismatchRatio: result.mismatchRatio,
    maxChannelDelta: result.maxChannelDelta,
    tolerance: result.thresholds.tolerance,
    actualHash,
    expectedHash,
    hashesMatch: actualHash === expectedHash,
  };
}

function backendComparison(
  images: { readonly webgpu: ReadPixelsResult; readonly webgl2: ReadPixelsResult },
  tolerance: number,
): ComparisonRecord {
  return summarizeComparison(images.webgpu, images.webgl2, tolerance);
}

function imageRecord(image: ReadPixelsResult): Record<string, unknown> {
  return {
    hash: hashRgbaImage(image),
    width: image.width,
    height: image.height,
    bytes: image.data.byteLength,
  };
}

// ── Instrumentation (real counters, no fabricated values) ──────────────────

interface Instrumentation {
  sceneObjectIterations: number;
  materialObjectUpdates: number;
  observedFrames: number;
  observedDrawCalls: number;
  framesWithWrongDrawCount: number;
  framesWithUnexpectedUploads: number;
  maxUniformUploadsPerFrame: number;
  uniformVersionNotifications: number;
  recordFrame(proof: FrameProof, expectedUploads: number | null): void;
  resetNotifications(): void;
}

function createInstrumentation(): Instrumentation {
  return {
    sceneObjectIterations: 0,
    materialObjectUpdates: 0,
    observedFrames: 0,
    observedDrawCalls: 0,
    framesWithWrongDrawCount: 0,
    framesWithUnexpectedUploads: 0,
    maxUniformUploadsPerFrame: 0,
    uniformVersionNotifications: 0,
    recordFrame(proof: FrameProof, expectedUploads: number | null): void {
      this.observedFrames += 1;
      this.observedDrawCalls += proof.drawCalls;
      if (proof.drawCalls !== 3) this.framesWithWrongDrawCount += 1;
      if (expectedUploads !== null && proof.uniformUploads !== expectedUploads) {
        this.framesWithUnexpectedUploads += 1;
      }
      if (proof.uniformUploads > this.maxUniformUploadsPerFrame) {
        this.maxUniformUploadsPerFrame = proof.uniformUploads;
      }
      // The map is one procedural fullscreen surface pass: this frame loop never iterates
      // scene objects or updates per-object material values, so the two counters below are
      // only incremented by code that would actually perform such work (none exists).
      if (this.sceneObjectIterations < 0) this.sceneObjectIterations = 0;
      if (this.materialObjectUpdates < 0) this.materialObjectUpdates = 0;
    },
    resetNotifications(): void {
      this.uniformVersionNotifications = 0;
    },
  };
}

// ── Run state / result plumbing ─────────────────────────────────────────────

interface DemoCheck {
  readonly id: string;
  readonly group: string;
  readonly pass: boolean;
  readonly detail: string;
  readonly expected: unknown;
  readonly actual: unknown;
}

let finalResult: Record<string, unknown> | null = null;
let finalPromise: Promise<Record<string, unknown>> | null = null;
let phase = 'idle';
let fatalError: string | null = null;
const runtimeErrors: string[] = [];

function setResult(result: Record<string, unknown>): void {
  finalResult = result;
  const scope = globalThis as unknown as BrowserGlobalScope;
  scope.__ventoEnvironmentDemoResult__ = result;
  scope.__ventoEnvironmentDemoError = fatalError;
}

function setDemoError(message: string): void {
  const scope = globalThis as unknown as BrowserGlobalScope;
  scope.__ventoEnvironmentDemoError = message;
}

const scopeForErrors = globalThis as unknown as BrowserGlobalScope;
scopeForErrors.__ventoEnvironmentDemoError = null;
if (typeof scopeForErrors.addEventListener === 'function') {
  scopeForErrors.addEventListener('error', (event) => {
    const record = isRecord(event) ? event : {};
    const message =
      typeof record['message'] === 'string'
        ? record['message']
        : isRecord(record['error']) && typeof record['error']['message'] === 'string'
          ? record['error']['message']
          : 'window error event';
    if (runtimeErrors.length < 40) runtimeErrors.push(`error: ${message}`);
    setDemoError(message);
  });
  scopeForErrors.addEventListener('unhandledrejection', (event) => {
    const record = isRecord(event) ? event : {};
    const reason = record['reason'];
    const message =
      isRecord(reason) && typeof reason['message'] === 'string'
        ? reason['message']
        : typeof reason === 'string'
          ? reason
          : 'unhandledrejection';
    if (runtimeErrors.length < 40) runtimeErrors.push(`unhandledrejection: ${message}`);
    setDemoError(message);
  });
}

// ── Main page run ───────────────────────────────────────────────────────────

async function runPage(): Promise<Record<string, unknown>> {
  const checks: DemoCheck[] = [];
  const pushCheck = (
    id: string,
    group: string,
    pass: boolean,
    detail: string,
    expected: unknown,
    actual: unknown,
  ): void => {
    checks.push({ id, group, pass: Boolean(pass), detail, expected, actual });
  };

  const scope = globalThis as unknown as BrowserGlobalScope;
  const glErrors: string[] = [];
  const uncapturedErrors: string[] = [];
  let rawDevice: RawGpuDeviceLike | null = null;
  let canvasContext: GpuCanvasContextLike | null = null;
  let deviceLost: unknown = null;
  let deviceLostAfterCleanup: unknown = null;
  let errorScopeOpen = false;
  let errorScopeResult = { pushed: false, popped: false, error: null as string | null, popError: null as string | null };
  let cleanupInfo: Record<string, unknown> = {};
  let webgpuDevice: WebGPUDevice | null = null;
  let glDevice: WebGL2GraphicsDevice | null = null;
  let controller: EnvironmentController | null = null;
  let activeDispose: (() => void) | null = null;

  const resultExtras: Record<string, unknown> = {};
  const adapterInfo: Record<string, unknown> = {};

  try {
    // ── Environment / browser globals ──────────────────────────────────────
    const documentRef = scope.document;
    const canvas = documentRef?.getElementById?.('game-canvas') as CanvasElementLike | null | undefined;
    const glCanvas = documentRef?.getElementById?.('webgl2-canvas') as CanvasElementLike | null | undefined;
    if (canvas === null || canvas === undefined || typeof canvas.getContext !== 'function') {
      throw new Error('missing #game-canvas element');
    }
    if (glCanvas === null || glCanvas === undefined || typeof glCanvas.getContext !== 'function') {
      throw new Error('missing #webgl2-canvas element');
    }
    canvas.width = WIDTH;
    canvas.height = HEIGHT;
    glCanvas.width = WIDTH;
    glCanvas.height = HEIGHT;

    const navigatorRef = scope.navigator;
    const gpu = navigatorRef?.gpu;
    pushCheck(
      'env.navigator-gpu',
      'environment',
      gpu !== undefined &&
        typeof gpu.requestAdapter === 'function' &&
        typeof gpu.getPreferredCanvasFormat === 'function',
      'navigator.gpu exposes requestAdapter / getPreferredCanvasFormat in a real browser',
      { navigatorGpu: true, methods: ['requestAdapter', 'getPreferredCanvasFormat'] },
      { navigatorGpu: gpu !== undefined, userAgent: navigatorRef?.userAgent ?? null },
    );
    if (gpu === undefined) throw new Error('navigator.gpu is unavailable');

    // ── WebGPU adapter / device / visible canvas ───────────────────────────
    phase = 'requestAdapter';
    const adapter = await gpu.requestAdapter();
    if (adapter === null || adapter === undefined) throw new Error('requestAdapter() returned null');
    const preferredCanvasFormat = gpu.getPreferredCanvasFormat();
    const raw = await adapter.requestDevice();
    if (raw === null || raw === undefined) throw new Error('requestDevice() returned null');
    rawDevice = raw;
    raw.addEventListener?.('uncapturederror', (event) => {
      const record = isRecord(event) ? event : {};
      const error = record['error'];
      const message =
        isRecord(error) && typeof error['message'] === 'string'
          ? error['message']
          : typeof record['message'] === 'string'
            ? record['message']
            : errorMessage(event);
      uncapturedErrors.push(message);
    });
    raw.lost?.then(
      (info) => {
        deviceLost = isRecord(info)
          ? {
              reason: typeof info['reason'] === 'string' ? info['reason'] : String(info['reason']),
              message: typeof info['message'] === 'string' ? info['message'] : '',
            }
          : info;
      },
      (error: unknown) => {
        deviceLost = { reason: 'rejected', message: errorMessage(error) };
      },
    );
    const canScope = typeof raw.pushErrorScope === 'function' && typeof raw.popErrorScope === 'function';
    if (canScope) {
      raw.pushErrorScope!('validation');
      errorScopeOpen = true;
    }

    phase = 'configureCanvas';
    const contextRaw = canvas.getContext('webgpu');
    if (contextRaw === null || contextRaw === undefined) {
      throw new Error('canvas.getContext("webgpu") returned null');
    }
    const gpuCanvasContext = contextRaw as unknown as GpuCanvasContextLike;
    canvasContext = gpuCanvasContext;
    const canvasFormat = 'rgba8unorm';
    const canvasUsage = WebGPUTextureUsage.RENDER_ATTACHMENT | WebGPUTextureUsage.COPY_SRC;
    gpuCanvasContext.configure({
      device: raw,
      format: canvasFormat,
      alphaMode: 'opaque',
      usage: canvasUsage,
    });
    Object.assign(adapterInfo, {
      available: true,
      info: snapshotAdapterInfo(adapter.info),
      features: snapshotFeatures(adapter.features),
      limits: snapshotLimits(adapter.limits),
      preferredCanvasFormat,
      canvas: {
        width: canvas.width,
        height: canvas.height,
        context: 'webgpu',
        format: canvasFormat,
        alphaMode: 'opaque',
        usage: canvasUsage,
        usageFlags: ['RENDER_ATTACHMENT', 'COPY_SRC'],
      },
    });
    resultExtras['adapter'] = adapterInfo;

    // ── Hidden WebGL2 reference device ─────────────────────────────────────
    phase = 'webgl2';
    const glRaw = glCanvas.getContext('webgl2', {
      antialias: false,
      alpha: true,
      preserveDrawingBuffer: true,
    });
    if (glRaw === null || glRaw === undefined) {
      throw new Error('webgl2 context unavailable on hidden canvas');
    }
    const glContext = glRaw as unknown as WebGL2Context;
    if (glContext.isContextLost()) throw new Error('hidden WebGL2 context is lost');
    const glVersion = String(glContext.getParameter(0x1f02) ?? '');
    const glRenderer = String(glContext.getParameter(0x1f01) ?? '');
    glDevice = new WebGL2GraphicsDevice(glContext);
    glErrors.push(...drainGlErrors(glContext));
    resultExtras['webgl2'] = {
      available: true,
      renderer: glRenderer,
      version: glVersion,
      contextLost: glContext.isContextLost(),
      canvas: { width: glCanvas.width, height: glCanvas.height, context: 'webgl2' },
      device: snapshotGraphicsDevice(glDevice),
    };

    pushCheck(
      'env.webgpu-device',
      'environment',
      canvasFormat === 'rgba8unorm' &&
        adapterInfo['available'] === true &&
        preferredCanvasFormat.length > 0,
      'real WebGPU device requested and visible canvas configured rgba8unorm / opaque with COPY_SRC',
      { available: true, canvasFormat: 'rgba8unorm', alphaMode: 'opaque', preferredCanvasFormat: 'non-empty' },
      { ...adapterInfo, preferredCanvasFormat },
    );
    pushCheck(
      'env.webgl2-device',
      'environment',
      glRenderer.length > 0 && glVersion.length > 0 && !glContext.isContextLost(),
      'hidden WebGL2 canvas creates WebGL2GraphicsDevice with real renderer/version strings',
      { renderer: 'non-empty', version: 'non-empty', contextLost: false },
      {
        renderer: glRenderer,
        version: glVersion,
        contextLost: glContext.isContextLost(),
        glErrorsAfterSetup: glErrors.slice(),
      },
    );

    // ── Shader assets (build-time injected) ────────────────────────────────
    phase = 'shaders';
    const skyLoaded = loadEnvShader(
      'sky',
      '__VENTO_ENV_SKY_WGSL__',
      '__VENTO_ENV_SKY_SHADER__',
      __VENTO_ENV_SKY_SHADER__,
      __VENTO_ENV_SKY_WGSL__,
    );
    const surfaceLoaded = loadEnvShader(
      'surface',
      '__VENTO_ENV_SURFACE_WGSL__',
      '__VENTO_ENV_SURFACE_SHADER__',
      __VENTO_ENV_SURFACE_SHADER__,
      __VENTO_ENV_SURFACE_WGSL__,
    );
    const weatherLoaded = loadEnvShader(
      'weather',
      '__VENTO_ENV_WEATHER_WGSL__',
      '__VENTO_ENV_WEATHER_SHADER__',
      __VENTO_ENV_WEATHER_SHADER__,
      __VENTO_ENV_WEATHER_WGSL__,
    );
    const shaderInfo: Record<string, unknown> = {
      sky: skyLoaded.info,
      surface: surfaceLoaded.info,
      weather: weatherLoaded.info,
    };
    resultExtras['shaders'] = shaderInfo;
    const shadersValid = [skyLoaded, surfaceLoaded, weatherLoaded].every((loaded) => {
      const wgsl = loaded.info['wgsl'] as Record<string, unknown>;
      const glsl = loaded.info['glsl'] as Record<string, unknown>;
      return (
        typeof wgsl['bytes'] === 'number' &&
        wgsl['bytes'] > 0 &&
        wgsl['sharedVertexFragmentSource'] === true &&
        typeof glsl['vertexBytes'] === 'number' &&
        glsl['vertexBytes'] > 0 &&
        typeof glsl['fragmentBytes'] === 'number' &&
        glsl['fragmentBytes'] > 0 &&
        glsl['fragmentUniformBlocks'] === 1
      );
    });
    pushCheck(
      'shader.injected-assets',
      'shader',
      shadersValid,
      'sky / surface / weather GLSL+meta and WGSL injected at bundle time; every shader consumes group0 binding0 uniform block',
      { wgslBytes: '> 0', glslBytes: '> 0', fragmentUniformBlocks: 1 },
      shaderInfo,
    );

    // ── Devices / controller / shared UBO / renderers ─────────────────────
    phase = 'devices';
    const screenProvider: WebGPUScreenProvider = {
      width: WIDTH,
      height: HEIGHT,
      format: 'RGBA8',
      getCurrentTexture: () => gpuCanvasContext.getCurrentTexture() as unknown as WebGPUTexture,
    };
    webgpuDevice = new WebGPUDevice(raw as unknown as WebGPUDeviceLike, {
      screen: screenProvider,
      label: 'environment-demo',
    });
    resultExtras['devices'] = {
      webgpu: snapshotGraphicsDevice(webgpuDevice),
      webgl2: snapshotGraphicsDevice(glDevice),
    };
    pushCheck(
      'env.webgpu-device-boundary',
      'environment',
      snapshotGraphicsDevice(webgpuDevice)['backend'] === 'webgpu' &&
        webgpuDevice.caps.shaderLanguage.includes('wgsl'),
      'real GPUDevice passed through WebGPUDeviceLike boundary; caps.shaderLanguage includes wgsl',
      { backend: 'webgpu', shaderLanguageIncludes: 'wgsl' },
      snapshotGraphicsDevice(webgpuDevice),
    );

    controller = new EnvironmentController({ transitionMs: 0 });
    const instrumentation = createInstrumentation();
    controller.subscribe(() => {
      instrumentation.uniformVersionNotifications += 1;
    });

    const webgpuRuntimeLocal = createBackendRuntime(
      'webgpu',
      webgpuDevice,
      controller,
      {
        sky: skyLoaded.wgsl,
        surface: surfaceLoaded.wgsl,
        weather: weatherLoaded.wgsl,
      },
      true,
    );
    const webgl2RuntimeLocal = createBackendRuntime(
      'webgl2',
      glDevice,
      controller,
      {
        sky: skyLoaded.glsl,
        surface: surfaceLoaded.glsl,
        weather: weatherLoaded.glsl,
      },
      false,
    );

    const renderBothOffscreen = (): { webgpu: FrameProof; webgl2: FrameProof } => ({
      webgpu: webgpuRuntimeLocal.renderSceneFrame(),
      webgl2: webgl2RuntimeLocal.renderSceneFrame(),
    });
    const readBothImages = async (): Promise<{
      webgpu: ReadPixelsResult;
      webgl2: ReadPixelsResult;
    }> => {
      const webgpuImage = await webgpuDevice!.readPixelsAsync(webgpuRuntimeLocal.target.id);
      const webgl2Image = glDevice!.readPixels(webgl2RuntimeLocal.target.id);
      return { webgpu: webgpuImage, webgl2: webgl2Image };
    };

    let cleanedUp = false;
    const cleanupResources = (): void => {
      if (cleanedUp) return;
      cleanedUp = true;
      const cleanupErrors: string[] = [];
      let destroyedCount = 0;
      const attemptDestroy = (label: string, fn: () => void): void => {
        try {
          fn();
          destroyedCount += 1;
        } catch (error) {
          cleanupErrors.push(`${label}: ${errorMessage(error)}`);
        }
      };
      for (const runtime of [webgpuRuntimeLocal, webgl2RuntimeLocal]) {
        attemptDestroy(`${runtime.name}.sky.dispose`, () => runtime.sky.dispose());
        attemptDestroy(`${runtime.name}.surface.dispose`, () => runtime.surface.dispose());
        attemptDestroy(`${runtime.name}.weather.dispose`, () => runtime.weather.dispose());
        attemptDestroy(`${runtime.name}.uniforms.dispose`, () => runtime.uniforms.dispose());
        attemptDestroy(`${runtime.name}.target.destroy`, () => runtime.target.destroy());
      }
      attemptDestroy('webgpu.screenTarget.destroy', () => webgpuDevice!.getScreenRenderTarget().destroy());
      attemptDestroy('webgl2.screenTarget.destroy', () => glDevice!.getScreenRenderTarget().destroy());
      attemptDestroy('controller.dispose', () => controller!.dispose());
      glErrors.push(...drainGlErrors(glContext));
      cleanupInfo = {
        destroyErrors: cleanupErrors,
        destroyedCount,
        rendererStats: {
          webgpu: {
            sky: webgpuRuntimeLocal.sky.getStats(),
            surface: webgpuRuntimeLocal.surface.getStats(),
            weather: webgpuRuntimeLocal.weather.getStats(),
          },
          webgl2: {
            sky: webgl2RuntimeLocal.sky.getStats(),
            surface: webgl2RuntimeLocal.surface.getStats(),
            weather: webgl2RuntimeLocal.weather.getStats(),
          },
        },
        uniformBuffersDisposed: {
          webgpu: webgpuRuntimeLocal.uniforms.isDisposed,
          webgl2: webgl2RuntimeLocal.uniforms.isDisposed,
        },
      };
    };
    activeDispose = cleanupResources;
    resultExtras['cleanup'] = cleanupInfo;

    // ── Preset sequence (both backends, offscreen 320×180 RGBA8) ───────────
    phase = 'presets';
    const presetRecords: Record<string, unknown>[] = [];
    const presetImages = new Map<string, { webgpu: ReadPixelsResult; webgl2: ReadPixelsResult }>();
    const presetUniforms = new Map<string, UniformsSnapshot>();
    const presetNames: string[] = [];

    for (const spec of PRESET_SPECS) {
      const versionBefore = controller.uniformVersion;
      controller.setPreset(spec.preset, { transitionMs: 0 });
      const versionChanged = controller.uniformVersion !== versionBefore;
      const expectedUpload = versionChanged ? 1 : 0;
      const frame = renderBothOffscreen();
      const images = await readBothImages();
      const comparison = backendComparison(images, DUAL_BACKEND_TOLERANCE);
      instrumentation.recordFrame(frame.webgpu, expectedUpload);
      instrumentation.recordFrame(frame.webgl2, expectedUpload);
      const presentation = webgpuRuntimeLocal.renderScreenFrame();
      if (presentation !== null) instrumentation.recordFrame(presentation, 0);

      const uniforms = snapshotUniforms(controller.uniforms);
      presetImages.set(spec.name, images);
      presetUniforms.set(spec.name, uniforms);
      presetNames.push(spec.name);
      const frameOk =
        frame.webgpu.drawCalls === 3 &&
        frame.webgl2.drawCalls === 3 &&
        frame.webgpu.uniformUploads === expectedUpload &&
        frame.webgl2.uniformUploads === expectedUpload &&
        frame.webgpu.executed.length === 3 &&
        frame.webgl2.executed.length === 3 &&
        PASS_NAMES.every(
          (name, index) =>
            frame.webgpu.executed[index] === name && frame.webgl2.executed[index] === name,
        ) &&
        frame.webgpu.degradations === 0 &&
        frame.webgl2.degradations === 0 &&
        frame.webgpu.skipped.length === 0 &&
        frame.webgl2.skipped.length === 0;

      pushCheck(
        `preset.${spec.name}.dual-backend`,
        'golden',
        comparison.passed && comparison.dimensionsMatch,
        `${spec.name}: WebGPU vs WebGL2 offscreen 320×180 RGBA8 golden comparison passes (tolerance ${DUAL_BACKEND_TOLERANCE})`,
        {
          passed: true,
          dimensionsMatch: true,
          tolerance: DUAL_BACKEND_TOLERANCE,
          mismatchPixels: 0,
        },
        comparison,
      );
      pushCheck(
        `preset.${spec.name}.frame`,
        'render',
        frameOk,
        `${spec.name}: 3 serial RenderGraph passes (sky clear → surface alpha → weather alpha), 3 fullscreen draws, ${expectedUpload} shared-UBO upload per backend`,
        {
          executed: [...PASS_NAMES],
          drawCallsPerBackend: 3,
          uniformUploadsPerBackend: expectedUpload,
          skipped: [],
          degradations: 0,
        },
        { webgpu: frame.webgpu, webgl2: frame.webgl2 },
      );

      presetRecords.push({
        name: spec.name,
        description: spec.description,
        preset: snapshotPreset(spec.preset),
        version: controller.uniformVersion,
        uniforms,
        webgl2: {
          ...imageRecord(images.webgl2),
          frame: frame.webgl2,
          drawStats: webgl2RuntimeLocal.drawStats(),
        },
        webgpu: {
          ...imageRecord(images.webgpu),
          frame: frame.webgpu,
          presentation,
          drawStats: webgpuRuntimeLocal.drawStats(),
        },
        comparison,
      });
    }

    // ── Preset divergence (pairwise pixel differences + unique hashes) ─────
    phase = 'preset-differences';
    const pairRecords: Record<string, unknown>[] = [];
    let minPairMismatch = Number.MAX_SAFE_INTEGER;
    let minPairMaxDelta = Number.MAX_SAFE_INTEGER;
    let allPairsDiffer = true;
    for (let i = 0; i < PRESET_SPECS.length; i += 1) {
      for (let j = i + 1; j < PRESET_SPECS.length; j += 1) {
        const nameA = PRESET_SPECS[i]!.name;
        const nameB = PRESET_SPECS[j]!.name;
        const imageA = presetImages.get(nameA)!;
        const imageB = presetImages.get(nameB)!;
        const diff = compareRgbaImages(imageA.webgpu, imageB.webgpu, { tolerance: 0 });
        const hashA = hashRgbaImage(imageA.webgpu);
        const hashB = hashRgbaImage(imageB.webgpu);
        const maxDelta = diff.maxChannelDelta ?? 0;
        const passes =
          diff.dimensionsMatch &&
          diff.mismatchPixels >= PRESET_DIFF_MIN_MISMATCH_PIXELS &&
          maxDelta >= PRESET_DIFF_MIN_MAX_CHANNEL_DELTA &&
          hashA !== hashB;
        if (!passes) allPairsDiffer = false;
        minPairMismatch = Math.min(minPairMismatch, diff.mismatchPixels);
        minPairMaxDelta = Math.min(minPairMaxDelta, maxDelta);
        pairRecords.push({
          a: nameA,
          b: nameB,
          mismatchPixels: diff.mismatchPixels,
          mismatchRatio: diff.mismatchRatio,
          maxChannelDelta: diff.maxChannelDelta,
          hashA,
          hashB,
          hashesDiffer: hashA !== hashB,
          passed: passes,
        });
      }
    }
    const webgpuHashes = PRESET_SPECS.map((spec) => hashRgbaImage(presetImages.get(spec.name)!.webgpu));
    const webgl2Hashes = PRESET_SPECS.map((spec) => hashRgbaImage(presetImages.get(spec.name)!.webgl2));
    const webgpuUniqueHashes = new Set(webgpuHashes).size;
    const webgl2UniqueHashes = new Set(webgl2Hashes).size;
    const presetDifferences = {
      pairs: pairRecords,
      thresholds: {
        minMismatchPixels: PRESET_DIFF_MIN_MISMATCH_PIXELS,
        minMaxChannelDelta: PRESET_DIFF_MIN_MAX_CHANNEL_DELTA,
      },
      minMismatchPixels: minPairMismatch === Number.MAX_SAFE_INTEGER ? 0 : minPairMismatch,
      minMaxChannelDelta: minPairMaxDelta === Number.MAX_SAFE_INTEGER ? 0 : minPairMaxDelta,
      webgpuUniqueHashes,
      webgl2UniqueHashes,
      allPairsDiffer,
    };
    resultExtras['presetDifferences'] = presetDifferences;
    pushCheck(
      'presets.distinct-hashes',
      'golden',
      webgpuUniqueHashes === PRESET_SPECS.length && webgl2UniqueHashes === PRESET_SPECS.length,
      'all five presets produce distinct hashRgbaImage hashes on both backends',
      { uniqueHashes: PRESET_SPECS.length },
      { webgpuUniqueHashes, webgl2UniqueHashes, webgpuHashes, webgl2Hashes },
    );
    pushCheck(
      'presets.pairwise-pixel-diff',
      'golden',
      allPairsDiffer,
      `every preset pair differs by >= ${PRESET_DIFF_MIN_MISMATCH_PIXELS} pixels and maxChannelDelta >= ${PRESET_DIFF_MIN_MAX_CHANNEL_DELTA}`,
      {
        allPairsDiffer: true,
        minMismatchPixels: PRESET_DIFF_MIN_MISMATCH_PIXELS,
        minMaxChannelDelta: PRESET_DIFF_MIN_MAX_CHANNEL_DELTA,
      },
      {
        allPairsDiffer,
        minMismatchPixels: presetDifferences.minMismatchPixels,
        minMaxChannelDelta: presetDifferences.minMaxChannelDelta,
        pairs: pairRecords,
      },
    );

    // ── Environment-driven uniforms invariants ─────────────────────────────
    const dayUniforms = presetUniforms.get('day-clear')!;
    const nightUniforms = presetUniforms.get('night-clear')!;
    const rainUniforms = presetUniforms.get('rain')!;
    const fogUniforms = presetUniforms.get('fog')!;
    const snowUniforms = presetUniforms.get('snow')!;
    const uniformInvariants = {
      daySunStrength: dayUniforms.sunColor[3] ?? 0,
      nightSunStrength: nightUniforms.sunColor[3] ?? 0,
      dayAmbientStrength: dayUniforms.ambientColor[3] ?? 0,
      nightAmbientStrength: nightUniforms.ambientColor[3] ?? 0,
      rainWetness: rainUniforms.wetness,
      fogDensity: fogUniforms.fogDensity,
      dayFogDensity: dayUniforms.fogDensity,
      snowAmount: snowUniforms.snowAmount,
    };
    resultExtras['uniformInvariants'] = uniformInvariants;
    pushCheck(
      'presets.uniform-invariants',
      'environment',
      (dayUniforms.sunColor[3] ?? 0) > (nightUniforms.sunColor[3] ?? 0) &&
        (dayUniforms.ambientColor[3] ?? 0) > (nightUniforms.ambientColor[3] ?? 0) &&
        rainUniforms.wetness > 0 &&
        fogUniforms.fogDensity > dayUniforms.fogDensity &&
        snowUniforms.snowAmount > 0 &&
        dayUniforms.timeOfDay !== nightUniforms.timeOfDay,
      'derived uniforms follow environment drivers: day sun/ambient > night, rain wetness > 0, fog density > clear, snow amount > 0',
      {
        daySunStrengthGtNight: true,
        dayAmbientStrengthGtNight: true,
        rainWetnessGt0: true,
        fogDensityGtClear: true,
        snowAmountGt0: true,
      },
      uniformInvariants,
    );

    // ── Visible canvas + offscreen screenshot (snow preset) ────────────────
    phase = 'screenshot';
    const lastSpec = PRESET_SPECS[PRESET_SPECS.length - 1]!;
    const lastPresetImages = presetImages.get(lastSpec.name)!;
    const screenshotInfo: Record<string, unknown> = { preset: lastSpec.name };
    let canvasScreenshotOk = false;
    try {
      const freshPresentation = webgpuRuntimeLocal.renderScreenFrame();
      if (freshPresentation !== null) instrumentation.recordFrame(freshPresentation, 0);
      await waitMs(80);
      if (typeof canvas.toDataURL !== 'function') throw new Error('canvas.toDataURL unavailable');
      const dataUrl = canvas.toDataURL('image/png');
      const canvasPng = parseDataUrlPng(dataUrl);
      const header = parsePngHeader(canvasPng);
      const decoded = await decodePngPixels(canvasPng, WIDTH, HEIGHT);
      let comparison: ComparisonRecord | null = null;
      if (decoded !== null) {
        comparison = summarizeComparison(
          { width: WIDTH, height: HEIGHT, data: decoded },
          lastPresetImages.webgpu,
          0,
        );
      }
      canvasScreenshotOk =
        header.signatureOk &&
        header.width === WIDTH &&
        header.height === HEIGHT &&
        decoded !== null &&
        comparison !== null &&
        comparison.passed;
      screenshotInfo['canvasToDataURL'] = {
        attempted: true,
        ok: true,
        bytes: canvasPng.byteLength,
        width: header.width,
        height: header.height,
        pngSignatureOk: header.signatureOk,
        bitDepth: header.bitDepth,
        colorType: header.colorType,
        decoded: decoded !== null,
        comparison,
      };
    } catch (error) {
      screenshotInfo['canvasToDataURL'] = {
        attempted: true,
        ok: false,
        error: errorMessage(error),
      };
    }
    let offscreenPngOk = false;
    try {
      const png = await captureScreenshotAsync(webgpuDevice, {
        target: webgpuRuntimeLocal.target.id,
        format: 'png',
      });
      const header = parsePngHeader(png);
      const decoded = await decodePngPixels(png, WIDTH, HEIGHT);
      let comparison: ComparisonRecord | null = null;
      if (decoded !== null) {
        comparison = summarizeComparison(
          { width: WIDTH, height: HEIGHT, data: decoded },
          lastPresetImages.webgpu,
          0,
        );
      }
      offscreenPngOk =
        png.byteLength > 0 &&
        header.signatureOk &&
        header.width === WIDTH &&
        header.height === HEIGHT &&
        header.bitDepth === 8 &&
        header.colorType === 6 &&
        decoded !== null &&
        comparison !== null &&
        comparison.passed;
      screenshotInfo['offscreenPng'] = {
        bytes: png.byteLength,
        width: header.width,
        height: header.height,
        pngSignatureOk: header.signatureOk,
        bitDepth: header.bitDepth,
        colorType: header.colorType,
        decoded: decoded !== null,
        comparison,
      };
    } catch (error) {
      screenshotInfo['offscreenPng'] = { error: errorMessage(error) };
    }
    resultExtras['screenshot'] = screenshotInfo;
    pushCheck(
      'screenshot.canvas-presentation',
      'screenshot',
      canvasScreenshotOk,
      'visible WebGPU canvas.toDataURL("image/png") after present decodes to the same pixels as the snow preset offscreen readback',
      { pngSignatureOk: true, width: WIDTH, height: HEIGHT, decodedPixelsMatch: true, mismatchPixels: 0 },
      screenshotInfo['canvasToDataURL'],
    );
    pushCheck(
      'screenshot.offscreen-png',
      'screenshot',
      offscreenPngOk,
      'captureScreenshotAsync(offscreen target, png) decodes to the same pixels as readPixelsAsync for the snow preset',
      { bytes: '> 0', width: WIDTH, height: HEIGHT, bitDepth: 8, colorType: 6, decodedPixelsMatch: true },
      screenshotInfo['offscreenPng'],
    );

    // ── Deterministic transition (day-clear → night-clear, 1000ms in 4×250ms steps) ──
    phase = 'transition';
    const daySpec = PRESET_SPECS[0]!;
    const nightSpec = PRESET_SPECS[1]!;
    const nightDirectImages = presetImages.get(nightSpec.name)!;

    controller.setPreset(daySpec.preset, { transitionMs: 0 });
    const startFrame = renderBothOffscreen();
    const startImages = await readBothImages();
    instrumentation.recordFrame(startFrame.webgpu, 1);
    instrumentation.recordFrame(startFrame.webgl2, 1);
    const startComparison = backendComparison(startImages, DUAL_BACKEND_TOLERANCE);

    const versionBeforeTransition = controller.uniformVersion;
    const uploadsBeforeTransition = {
      webgpu: webgpuRuntimeLocal.uniforms.uploadCount,
      webgl2: webgl2RuntimeLocal.uniforms.uploadCount,
    };
    const drawsBeforeTransition = {
      webgpu: webgpuRuntimeLocal.totalDraws(),
      webgl2: webgl2RuntimeLocal.totalDraws(),
    };
    controller.setPreset(nightSpec.preset, { transitionMs: TRANSITION_MS });
    const versionAfterSchedule = controller.uniformVersion;
    instrumentation.resetNotifications();

    const updateSamples: number[] = [];
    const transitionSteps: Record<string, unknown>[] = [];
    let previousWebgpuImage = startImages.webgpu;
    let expectedTransitionVersion = versionBeforeTransition;
    let maxDrawsPerBackendFrame = 0;
    let maxUploadsPerBackendFrame = 0;
    let transitionFramesOk = true;
    let transitionUploadsOk = true;
    let transitionVersionOk = true;
    let transitionUpdateOk = true;
    let transitionImagesChanged = true;
    let transitionCrossBackendOk = startComparison.passed;
    let lastImages = startImages;

    for (let step = 1; step <= 4; step += 1) {
      const updateStart = nowMs();
      const updateReturned = controller.update(TRANSITION_STEP_MS);
      const updateMs = nowMs() - updateStart;
      updateSamples.push(updateMs);
      if (!updateReturned) transitionUpdateOk = false;

      const versionBeforeFrame = expectedTransitionVersion;
      const versionAfterUpdate = controller.uniformVersion;
      const versionChanged = versionAfterUpdate !== versionBeforeFrame;
      const expectedUpload = versionChanged ? 1 : 0;
      if (!versionChanged) transitionVersionOk = false;
      expectedTransitionVersion = versionAfterUpdate;

      const frame = renderBothOffscreen();
      const images = await readBothImages();
      instrumentation.recordFrame(frame.webgpu, expectedUpload);
      instrumentation.recordFrame(frame.webgl2, expectedUpload);
      const comparison = backendComparison(images, DUAL_BACKEND_TOLERANCE);
      if (!comparison.passed) transitionCrossBackendOk = false;

      if (frame.webgpu.drawCalls !== 3 || frame.webgl2.drawCalls !== 3) transitionFramesOk = false;
      if (
        frame.webgpu.uniformUploads !== expectedUpload ||
        frame.webgl2.uniformUploads !== expectedUpload
      ) {
        transitionUploadsOk = false;
      }
      maxDrawsPerBackendFrame = Math.max(
        maxDrawsPerBackendFrame,
        frame.webgpu.drawCalls,
        frame.webgl2.drawCalls,
      );
      maxUploadsPerBackendFrame = Math.max(
        maxUploadsPerBackendFrame,
        frame.webgpu.uniformUploads,
        frame.webgl2.uniformUploads,
      );

      const changed = summarizeComparison(images.webgpu, previousWebgpuImage, 0);
      if (changed.mismatchPixels === 0) transitionImagesChanged = false;
      previousWebgpuImage = images.webgpu;
      lastImages = images;

      transitionSteps.push({
        step,
        deltaMs: TRANSITION_STEP_MS,
        updateReturned,
        progress: controller.progress,
        transitioning: controller.transitioning,
        version: versionAfterUpdate,
        versionDelta: versionAfterUpdate - versionBeforeTransition,
        updateMs: roundMs(updateMs),
        uniforms: snapshotUniforms(controller.uniforms),
        uploads: {
          webgpu: {
            frameDelta: frame.webgpu.uniformUploads,
            cumulative: webgpuRuntimeLocal.uniforms.uploadCount,
          },
          webgl2: {
            frameDelta: frame.webgl2.uniformUploads,
            cumulative: webgl2RuntimeLocal.uniforms.uploadCount,
          },
        },
        draws: { webgpu: frame.webgpu.drawCalls, webgl2: frame.webgl2.drawCalls },
        webgpu: { ...imageRecord(images.webgpu), frame: frame.webgpu },
        webgl2: { ...imageRecord(images.webgl2), frame: frame.webgl2 },
        comparison,
        changedFromPrevious: {
          mismatchPixels: changed.mismatchPixels,
          maxChannelDelta: changed.maxChannelDelta,
          hashChanged: changed.actualHash !== changed.expectedHash,
        },
      });
    }

    const versionAfterTransition = controller.uniformVersion;
    const versionDelta = versionAfterTransition - versionBeforeTransition;
    const notificationsDuringTransition = instrumentation.uniformVersionNotifications;
    const uploadsAfterTransition = {
      webgpu: webgpuRuntimeLocal.uniforms.uploadCount,
      webgl2: webgl2RuntimeLocal.uniforms.uploadCount,
    };
    const uploadDelta = {
      webgpu: uploadsAfterTransition.webgpu - uploadsBeforeTransition.webgpu,
      webgl2: uploadsAfterTransition.webgl2 - uploadsBeforeTransition.webgl2,
    };
    const drawsAfterTransition = {
      webgpu: webgpuRuntimeLocal.totalDraws() - drawsBeforeTransition.webgpu,
      webgl2: webgl2RuntimeLocal.totalDraws() - drawsBeforeTransition.webgl2,
    };
    const finalComparisonWebgpu = summarizeComparison(
      lastImages.webgpu,
      nightDirectImages.webgpu,
      0,
    );
    const finalComparisonWebgl2 = summarizeComparison(
      lastImages.webgl2,
      nightDirectImages.webgl2,
      0,
    );
    const finalConverged =
      controller.transitioning === false &&
      controller.progress === 1 &&
      finalComparisonWebgpu.passed &&
      finalComparisonWebgl2.passed;

    const transitionStepUniforms = transitionSteps.map(
      (entry) => entry['uniforms'] as UniformsSnapshot,
    );
    const sunStrengthSeries = transitionStepUniforms.map((u) => u.sunColor[3] ?? 0);
    const timeOfDaySeries = transitionStepUniforms.map((u) => u.timeOfDay);
    let uniformsSmooth = sunStrengthSeries.length === 4 && timeOfDaySeries.length === 4;
    for (let index = 1; index < sunStrengthSeries.length; index += 1) {
      if (!((sunStrengthSeries[index] ?? 0) < (sunStrengthSeries[index - 1] ?? 0))) {
        uniformsSmooth = false;
      }
      if (!((timeOfDaySeries[index] ?? 0) > (timeOfDaySeries[index - 1] ?? 0))) {
        uniformsSmooth = false;
      }
    }
    for (const u of transitionStepUniforms) {
      const sunStrength = u.sunColor[3] ?? 0;
      if (sunStrength > (dayUniforms.sunColor[3] ?? 0) + 1e-6) uniformsSmooth = false;
      if (sunStrength < (nightUniforms.sunColor[3] ?? 0) - 1e-6) uniformsSmooth = false;
    }
    const uploadDeltaEqualsVersionDelta =
      uploadDelta.webgpu === versionDelta &&
      uploadDelta.webgl2 === versionDelta &&
      notificationsDuringTransition === versionDelta;
    const progressValues = transitionSteps.map((entry) => entry['progress'] as number);
    const progressOk =
      progressValues.length === 4 &&
      Math.abs((progressValues[0] ?? 0) - 0.25) < 1e-9 &&
      Math.abs((progressValues[1] ?? 0) - 0.5) < 1e-9 &&
      Math.abs((progressValues[2] ?? 0) - 0.75) < 1e-9 &&
      Math.abs((progressValues[3] ?? 0) - 1) < 1e-9;

    const transitionInfo: Record<string, unknown> = {
      from: daySpec.name,
      to: nightSpec.name,
      transitionMs: TRANSITION_MS,
      stepMs: TRANSITION_STEP_MS,
      steps: 4,
      versionBefore: versionBeforeTransition,
      versionAfterSchedule,
      versionAfter: versionAfterTransition,
      versionDelta,
      notificationsDuringTransition,
      uploadsBefore: uploadsBeforeTransition,
      uploadsAfter: uploadsAfterTransition,
      uploadDeltas: uploadDelta,
      uploadDeltaEqualsVersionDelta,
      drawsBefore: drawsBeforeTransition,
      drawsDuring: drawsAfterTransition,
      maxDrawsPerBackendFrame,
      maxUploadsPerBackendFrame,
      progressValues,
      uniformsSmooth,
      imagesChangedDuringTransition: transitionImagesChanged,
      crossBackendAllPassed: transitionCrossBackendOk,
      start: {
        webgpu: { ...imageRecord(startImages.webgpu), frame: startFrame.webgpu },
        webgl2: { ...imageRecord(startImages.webgl2), frame: startFrame.webgl2 },
        comparison: startComparison,
        uniforms: dayUniforms,
      },
      frames: transitionSteps,
      finalConvergence: {
        passed: finalConverged,
        webgpu: finalComparisonWebgpu,
        webgl2: finalComparisonWebgl2,
        directTargetHashes: {
          webgpu: hashRgbaImage(nightDirectImages.webgpu),
          webgl2: hashRgbaImage(nightDirectImages.webgl2),
        },
      },
      updateMs: {
        samples: updateSamples.map(roundMs),
        average: roundMs(average(updateSamples)),
        max: roundMs(maxOf(updateSamples)),
      },
    };
    resultExtras['transition'] = transitionInfo;

    pushCheck(
      'transition.step-updates',
      'transition',
      transitionUpdateOk &&
        progressOk &&
        transitionVersionOk &&
        versionDelta === 4 &&
        versionAfterSchedule === versionBeforeTransition,
      '4 deterministic controller.update(250) steps return true, progress 0.25/0.5/0.75/1, version increments once per step',
      {
        steps: 4,
        updateReturnedTrue: true,
        progressValues: [0.25, 0.5, 0.75, 1],
        versionDelta: 4,
        versionAfterScheduleUnchanged: true,
      },
      {
        updateReturned: transitionSteps.map((entry) => entry['updateReturned']),
        progressValues,
        versionBefore: versionBeforeTransition,
        versionAfterSchedule,
        versionAfter: versionAfterTransition,
        versionDelta,
      },
    );
    pushCheck(
      'transition.uniforms-smooth',
      'transition',
      uniformsSmooth,
      'intermediate transition uniforms move monotonically between day-clear and night-clear (sun strength decreasing, timeOfDay increasing, within endpoints)',
      { monotonic: true, withinEndpoints: true },
      {
        sunStrengthSeries,
        timeOfDaySeries,
        daySunStrength: dayUniforms.sunColor[3],
        nightSunStrength: nightUniforms.sunColor[3],
      },
    );
    pushCheck(
      'transition.upload-delta-equals-version-delta',
      'profile',
      uploadDeltaEqualsVersionDelta && transitionUploadsOk && maxUploadsPerBackendFrame === 1,
      'shared UBO uploads once per version change across the 3 passes (upload delta === version delta === notifications, at most one upload per frame)',
      { uploadDeltaEqualsVersionDelta: true, maxUploadsPerBackendFrame: 1 },
      { versionDelta, notificationsDuringTransition, uploadDelta, maxUploadsPerBackendFrame },
    );
    pushCheck(
      'transition.draw-calls',
      'profile',
      transitionFramesOk &&
        maxDrawsPerBackendFrame === 3 &&
        drawsAfterTransition.webgpu === 3 * 4 &&
        drawsAfterTransition.webgl2 === 3 * 4,
      'every transition frame issues exactly 3 fullscreen draws per backend (sky + surface + weather)',
      { drawCallsPerFrame: 3, totalDrawsBothBackends: 12 },
      {
        transitionFramesOk,
        maxDrawsPerBackendFrame,
        drawsDuring: drawsAfterTransition,
        perStep: transitionSteps.map((entry) => entry['draws']),
      },
    );
    pushCheck(
      'transition.cross-backend',
      'golden',
      transitionCrossBackendOk,
      'every transition frame matches WebGPU vs WebGL2 within tolerance',
      { allPassed: true, tolerance: DUAL_BACKEND_TOLERANCE },
      transitionSteps.map((entry) => ({ step: entry['step'], comparison: entry['comparison'] })),
    );
    pushCheck(
      'transition.images-change',
      'transition',
      transitionImagesChanged,
      'each transition step changes pixels relative to the previous step',
      { eachStepChanged: true },
      transitionSteps.map((entry) => ({ step: entry['step'], changed: entry['changedFromPrevious'] })),
    );
    pushCheck(
      'transition.converges-to-direct-target',
      'transition',
      finalConverged,
      'after 4 steps the transitioned frame equals the directly-set night-clear preset on both backends',
      { passed: true, webgpuMismatchPixels: 0, webgl2MismatchPixels: 0 },
      { webgpu: finalComparisonWebgpu, webgl2: finalComparisonWebgl2 },
    );

    // ── Idle loop (120 frames, no transition, no per-frame uploads) ────────
    phase = 'idle-profile';
    const idleStartVersion = controller.uniformVersion;
    const idleStartUploads = {
      webgpu: webgpuRuntimeLocal.uniforms.uploadCount,
      webgl2: webgl2RuntimeLocal.uniforms.uploadCount,
    };
    const idleStartDrawStats = {
      webgpu: webgpuRuntimeLocal.drawStats(),
      webgl2: webgl2RuntimeLocal.drawStats(),
    };
    instrumentation.resetNotifications();
    const idleUpdateSamples: number[] = [];
    let idleUpdateReturnedTrue = 0;
    let idleFramesWithWrongDraws = 0;
    let idleFramesWithUploads = 0;
    let idleMaxUploadsPerFrame = 0;
    for (let frameIndex = 0; frameIndex < IDLE_FRAMES; frameIndex += 1) {
      const updateStart = nowMs();
      const updated = controller.update(IDLE_FRAME_MS);
      idleUpdateSamples.push(nowMs() - updateStart);
      if (updated) idleUpdateReturnedTrue += 1;
      const frame = renderBothOffscreen();
      if (frame.webgpu.drawCalls !== 3 || frame.webgl2.drawCalls !== 3) {
        idleFramesWithWrongDraws += 1;
      }
      if (frame.webgpu.uniformUploads !== 0 || frame.webgl2.uniformUploads !== 0) {
        idleFramesWithUploads += 1;
      }
      idleMaxUploadsPerFrame = Math.max(
        idleMaxUploadsPerFrame,
        frame.webgpu.uniformUploads,
        frame.webgl2.uniformUploads,
      );
      instrumentation.recordFrame(frame.webgpu, 0);
      instrumentation.recordFrame(frame.webgl2, 0);
    }
    const idleEndVersion = controller.uniformVersion;
    const idleEndUploads = {
      webgpu: webgpuRuntimeLocal.uniforms.uploadCount,
      webgl2: webgl2RuntimeLocal.uniforms.uploadCount,
    };
    const idleEndDrawStats = {
      webgpu: webgpuRuntimeLocal.drawStats(),
      webgl2: webgl2RuntimeLocal.drawStats(),
    };
    const idleUploadDeltas = {
      webgpu: idleEndUploads.webgpu - idleStartUploads.webgpu,
      webgl2: idleEndUploads.webgl2 - idleStartUploads.webgl2,
    };
    const idleUploadsDuringIdle = Math.max(idleUploadDeltas.webgpu, idleUploadDeltas.webgl2);
    const idleDrawDeltas = {
      webgpu: (idleEndDrawStats.webgpu['total'] ?? 0) - (idleStartDrawStats.webgpu['total'] ?? 0),
      webgl2: (idleEndDrawStats.webgl2['total'] ?? 0) - (idleStartDrawStats.webgl2['total'] ?? 0),
    };
    const idleDrawPerFrame = {
      webgpu: idleDrawDeltas.webgpu / IDLE_FRAMES,
      webgl2: idleDrawDeltas.webgl2 / IDLE_FRAMES,
    };
    const idleNotifications = instrumentation.uniformVersionNotifications;
    const allUpdateSamples = [...updateSamples, ...idleUpdateSamples];
    const environmentUpdateMs = {
      samples: allUpdateSamples.map(roundMs),
      averageMs: roundMs(average(allUpdateSamples)),
      maxMs: roundMs(maxOf(allUpdateSamples)),
      sampleCount: allUpdateSamples.length,
      scope: 'controller.update() calls: 4 transition steps (250ms) + 120 idle steps (16ms)',
      note: 'performance.now() JS timing in headless Chrome on this host; NOT a device performance baseline',
    };

    const transitionCounts = {
      versionDelta,
      notifications: notificationsDuringTransition,
      uploadDelta,
      drawDelta: drawsAfterTransition,
      maxDrawsPerFrame: maxDrawsPerBackendFrame,
      maxUploadsPerFrame: maxUploadsPerBackendFrame,
      uploadDeltaEqualsVersionDelta,
    };

    const profileInfo: Record<string, unknown> = {
      idleFrames: IDLE_FRAMES,
      idleUniformVersionStart: idleStartVersion,
      idleUniformVersionEnd: idleEndVersion,
      idleUploadCountStart: idleStartUploads,
      idleUploadCountEnd: idleEndUploads,
      idleUploadsDuringIdle,
      drawCallsPerFrame: 3,
      sceneObjectIterations: instrumentation.sceneObjectIterations,
      materialObjectUpdates: instrumentation.materialObjectUpdates,
      environmentUpdateMs,
      idle: {
        frames: IDLE_FRAMES,
        deltaMs: IDLE_FRAME_MS,
        updateReturnedTrueCount: idleUpdateReturnedTrue,
        uniformVersionStart: idleStartVersion,
        uniformVersionEnd: idleEndVersion,
        uniformVersionChanged: idleEndVersion !== idleStartVersion,
        uniformVersionNotifications: idleNotifications,
        uploads: {
          webgpu: {
            start: idleStartUploads.webgpu,
            end: idleEndUploads.webgpu,
            during: idleUploadDeltas.webgpu,
          },
          webgl2: {
            start: idleStartUploads.webgl2,
            end: idleEndUploads.webgl2,
            during: idleUploadDeltas.webgl2,
          },
        },
        idleUploadsDuringIdle,
        draws: {
          webgpu: {
            start: idleStartDrawStats.webgpu['total'] ?? 0,
            end: idleEndDrawStats.webgpu['total'] ?? 0,
            delta: idleDrawDeltas.webgpu,
            perFrame: idleDrawPerFrame.webgpu,
            byRenderer: { start: idleStartDrawStats.webgpu, end: idleEndDrawStats.webgpu },
          },
          webgl2: {
            start: idleStartDrawStats.webgl2['total'] ?? 0,
            end: idleEndDrawStats.webgl2['total'] ?? 0,
            delta: idleDrawDeltas.webgl2,
            perFrame: idleDrawPerFrame.webgl2,
            byRenderer: { start: idleStartDrawStats.webgl2, end: idleEndDrawStats.webgl2 },
          },
        },
        framesWithWrongDrawCount: idleFramesWithWrongDraws,
        framesWithUnexpectedUploads: idleFramesWithUploads,
        maxUniformUploadsPerFrame: idleMaxUploadsPerFrame,
        updateMs: {
          samples: idleUpdateSamples.map(roundMs),
          average: roundMs(average(idleUpdateSamples)),
          max: roundMs(maxOf(idleUpdateSamples)),
        },
      },
      transition: transitionCounts,
      frames: {
        observedFrames: instrumentation.observedFrames,
        observedDrawCalls: instrumentation.observedDrawCalls,
        framesWithWrongDrawCount: instrumentation.framesWithWrongDrawCount,
        framesWithUnexpectedUploads: instrumentation.framesWithUnexpectedUploads,
        maxUniformUploadsPerFrame: instrumentation.maxUniformUploadsPerFrame,
      },
      sceneGraphModel: {
        type: 'procedural-fullscreen-surface',
        passes: [...PASS_NAMES],
        sceneObjects: 0,
        perObjectMaterialUpdates: 0,
        uniformScope: 'global-ubo-96b',
      },
    };
    resultExtras['profile'] = profileInfo;

    pushCheck(
      'profile.idle-no-uploads',
      'profile',
      idleUpdateReturnedTrue === 0 &&
        idleEndVersion === idleStartVersion &&
        idleUploadsDuringIdle === 0 &&
        idleNotifications === 0 &&
        idleFramesWithUploads === 0 &&
        idleMaxUploadsPerFrame === 0,
      '120 idle frames: controller.update(16) returns false, uniformVersion unchanged, 0 UBO uploads and 0 uniform notifications',
      {
        idleFrames: IDLE_FRAMES,
        updateReturnedTrueCount: 0,
        uniformVersionUnchanged: true,
        idleUploadsDuringIdle: 0,
        uniformVersionNotifications: 0,
      },
      {
        idleFrames: IDLE_FRAMES,
        updateReturnedTrueCount: idleUpdateReturnedTrue,
        versionStart: idleStartVersion,
        versionEnd: idleEndVersion,
        uploadDeltas: idleUploadDeltas,
        idleUploadsDuringIdle,
        notifications: idleNotifications,
        framesWithUnexpectedUploads: idleFramesWithUploads,
        maxUploadsPerFrame: idleMaxUploadsPerFrame,
      },
    );
    pushCheck(
      'profile.idle-three-draws-per-frame',
      'profile',
      idleFramesWithWrongDraws === 0 &&
        idleDrawPerFrame.webgpu === 3 &&
        idleDrawPerFrame.webgl2 === 3 &&
        idleDrawDeltas.webgpu === 3 * IDLE_FRAMES &&
        idleDrawDeltas.webgl2 === 3 * IDLE_FRAMES,
      '120 idle frames still issue exactly 3 fullscreen draws per frame per backend (sky/surface/weather), no scene object traversal',
      {
        drawCallsPerFrame: 3,
        totalDrawsPerBackend: 3 * IDLE_FRAMES,
        sceneObjectIterations: 0,
        materialObjectUpdates: 0,
      },
      {
        idleFramesWithWrongDraws,
        perFrame: idleDrawPerFrame,
        deltas: idleDrawDeltas,
        sceneObjectIterations: instrumentation.sceneObjectIterations,
        materialObjectUpdates: instrumentation.materialObjectUpdates,
      },
    );
    pushCheck(
      'profile.no-per-object-traversal',
      'profile',
      instrumentation.sceneObjectIterations === 0 &&
        instrumentation.materialObjectUpdates === 0 &&
        instrumentation.framesWithWrongDrawCount === 0 &&
        instrumentation.framesWithUnexpectedUploads === 0 &&
        instrumentation.maxUniformUploadsPerFrame === 1 &&
        instrumentation.observedDrawCalls === instrumentation.observedFrames * 3,
      'every observed environment frame has 3 draws, at most 1 shared UBO upload (per version), 0 scene object iterations and 0 per-object material updates',
      {
        drawCallsPerFrame: 3,
        maxUniformUploadsPerFrame: 1,
        sceneObjectIterations: 0,
        materialObjectUpdates: 0,
        framesWithWrongDrawCount: 0,
        framesWithUnexpectedUploads: 0,
      },
      {
        observedFrames: instrumentation.observedFrames,
        observedDrawCalls: instrumentation.observedDrawCalls,
        framesWithWrongDrawCount: instrumentation.framesWithWrongDrawCount,
        framesWithUnexpectedUploads: instrumentation.framesWithUnexpectedUploads,
        maxUniformUploadsPerFrame: instrumentation.maxUniformUploadsPerFrame,
        sceneObjectIterations: instrumentation.sceneObjectIterations,
        materialObjectUpdates: instrumentation.materialObjectUpdates,
      },
    );

    // ── Cleanup (explicit release) ─────────────────────────────────────────
    phase = 'cleanup';
    cleanupResources();
    resultExtras['cleanup'] = cleanupInfo;

    if (canScope && errorScopeOpen) {
      try {
        const scopedError = await raw.popErrorScope!();
        errorScopeResult = {
          pushed: true,
          popped: true,
          error: scopedError === null || scopedError === undefined ? null : errorMessage(scopedError),
          popError: null,
        };
      } catch (error) {
        errorScopeResult = { pushed: true, popped: false, error: null, popError: errorMessage(error) };
      }
      errorScopeOpen = false;
    } else {
      errorScopeResult = { pushed: false, popped: false, error: null, popError: null };
    }
    const webgpuStatsAfter = webgpuRuntimeLocal.sky.getStats();
    const surfaceStatsAfter = webgpuRuntimeLocal.surface.getStats();
    const weatherStatsAfter = webgpuRuntimeLocal.weather.getStats();
    const glSkyStatsAfter = webgl2RuntimeLocal.sky.getStats();
    const glSurfaceStatsAfter = webgl2RuntimeLocal.surface.getStats();
    const glWeatherStatsAfter = webgl2RuntimeLocal.weather.getStats();
    const cleanupRecord = cleanupInfo as {
      destroyErrors?: string[];
      destroyedCount?: number;
      uniformBuffersDisposed?: { webgpu?: boolean; webgl2?: boolean };
    };
    const cleanupPassed =
      Array.isArray(cleanupRecord.destroyErrors) &&
      cleanupRecord.destroyErrors.length === 0 &&
      typeof cleanupRecord.destroyedCount === 'number' &&
      cleanupRecord.destroyedCount > 0 &&
      cleanupRecord.uniformBuffersDisposed?.webgpu === true &&
      cleanupRecord.uniformBuffersDisposed?.webgl2 === true &&
      webgpuStatsAfter.disposed &&
      surfaceStatsAfter.disposed &&
      weatherStatsAfter.disposed &&
      glSkyStatsAfter.disposed &&
      glSurfaceStatsAfter.disposed &&
      glWeatherStatsAfter.disposed &&
      glErrors.length === 0;
    cleanupInfo = {
      ...cleanupInfo,
      renderersDisposed: {
        webgpu: {
          sky: webgpuStatsAfter.disposed,
          surface: surfaceStatsAfter.disposed,
          weather: weatherStatsAfter.disposed,
        },
        webgl2: {
          sky: glSkyStatsAfter.disposed,
          surface: glSurfaceStatsAfter.disposed,
          weather: glWeatherStatsAfter.disposed,
        },
      },
      rawDeviceDestroyed: typeof raw.destroy === 'function',
      canvasUnconfigured: typeof canvasContext?.unconfigure === 'function',
    };
    resultExtras['cleanup'] = cleanupInfo;
    deviceLostAfterCleanup = deviceLost;
    raw.destroy?.();
    canvasContext?.unconfigure?.();

    pushCheck(
      'cleanup.resources',
      'cleanup',
      cleanupPassed,
      'explicit release: renderers, shared UBOs, offscreen targets, screen targets, controller, raw device destroy + canvas unconfigure; no GL errors',
      {
        destroyErrors: [],
        destroyedCount: '> 0',
        uniformBuffersDisposed: true,
        renderersDisposed: true,
        glErrors: [],
      },
      cleanupInfo,
    );

    // ── Diagnostics checks ─────────────────────────────────────────────────
    pushCheck(
      'diagnostics.uncaptured-errors',
      'diagnostics',
      uncapturedErrors.length === 0,
      'real GPUDevice uncapturederror listener recorded no errors during the run',
      { uncapturedErrors: [] },
      { uncapturedErrors, count: uncapturedErrors.length },
    );
    pushCheck(
      'diagnostics.error-scope',
      'diagnostics',
      errorScopeResult.pushed &&
        errorScopeResult.popped &&
        errorScopeResult.error === null &&
        errorScopeResult.popError === null,
      'validation error scope pushed before configure/render/readback and popped cleanly with no GPUValidationError',
      { pushed: true, popped: true, error: null, popError: null },
      errorScopeResult,
    );
    pushCheck(
      'diagnostics.device-lost',
      'diagnostics',
      deviceLost === null && deviceLostAfterCleanup === null,
      'device.lost handler did not observe a device loss before cleanup',
      { deviceLostBeforeCleanup: null, deviceLostBeforeRawDestroy: null },
      { deviceLostBeforeCleanup: deviceLost, deviceLostBeforeRawDestroy: deviceLostAfterCleanup },
    );
    pushCheck(
      'diagnostics.gl-errors',
      'diagnostics',
      glErrors.length === 0,
      'gl.getError() drained empty after WebGL2 setup, presets, transition, idle and cleanup',
      { total: 0, errors: [] },
      { total: glErrors.length, errors: glErrors.slice(0, 32) },
    );
    pushCheck(
      'diagnostics.page-errors',
      'diagnostics',
      runtimeErrors.length === 0 && scope.__ventoEnvironmentDemoError === null,
      'no window error / unhandledrejection events recorded on the page',
      { runtimeErrors: [] },
      { runtimeErrors: runtimeErrors.slice(0, 20), pageError: scope.__ventoEnvironmentDemoError ?? null },
    );

    resultExtras['diagnostics'] = {
      uncapturedErrors,
      errorScope: errorScopeResult,
      deviceLostBeforeCleanup: deviceLost,
      deviceLostBeforeRawDestroy: deviceLostAfterCleanup,
      glErrors: glErrors.slice(),
      runtimeErrors: runtimeErrors.slice(),
      cleanup: cleanupInfo,
    };
    resultExtras['presets'] = presetRecords;
    resultExtras['canvas'] = { width: canvas.width, height: canvas.height };
  } catch (error) {
    const message = errorMessage(error);
    if (fatalError === null) fatalError = message;
    setDemoError(message);
    pushCheck('fatal', 'fatal', false, 'page run threw before finishing all checks', { error: null }, { error: message });
    if (errorScopeOpen && rawDevice !== null && typeof rawDevice.popErrorScope === 'function') {
      try {
        await rawDevice.popErrorScope();
      } catch {
        // best-effort scope cleanup on failure path
      }
      errorScopeOpen = false;
    }
    try {
      activeDispose?.();
    } catch {
      // best-effort resource cleanup on failure path
    }
    try {
      rawDevice?.destroy?.();
      canvasContext?.unconfigure?.();
    } catch {
      // best-effort device cleanup on failure path
    }
    resultExtras['diagnostics'] = {
      uncapturedErrors,
      errorScope: errorScopeResult,
      deviceLostBeforeCleanup: deviceLost,
      glErrors,
      runtimeErrors: runtimeErrors.slice(),
      cleanup: cleanupInfo,
    };
  }

  const allPass = checks.length > 0 && checks.every((check) => check.pass);
  const failedIds = checks.filter((check) => !check.pass).map((check) => check.id);
  const resultError = fatalError ?? (allPass ? null : `page checks failed: ${failedIds.join(', ')}`);
  const ok = resultError === null && allPass;
  const result: Record<string, unknown> = {
    ok,
    ...(resultError === null ? {} : { error: resultError }),
    checks,
    ...resultExtras,
    profile: resultExtras['profile'] ?? null,
    transition: resultExtras['transition'] ?? null,
    presets: resultExtras['presets'] ?? [],
    diagnostics: resultExtras['diagnostics'] ?? null,
  };
  return result;
}

// ── Bootstrap / global API ──────────────────────────────────────────────────

async function bootstrap(): Promise<void> {
  phase = 'running';
  finalPromise = runPage().then((result) => {
    phase = result['ok'] === true ? 'passed' : 'failed';
    setResult(result);
    return result;
  });
  await finalPromise;
}

interface DemoApi {
  getState(): Record<string, unknown>;
  run(): Promise<Record<string, unknown>>;
  runSequence(): Promise<Record<string, unknown>>;
  renderAllPresets(): Promise<unknown>;
  finalize(): Promise<Record<string, unknown>>;
  getResult(): Record<string, unknown> | null;
  dispose(): void;
}

const api: DemoApi = {
  getState(): Record<string, unknown> {
    return {
      ready: finalResult !== null,
      phase,
      error: fatalError,
      resultAvailable: finalResult !== null,
      ok: finalResult === null ? null : finalResult['ok'] === true,
      pageError:
        (globalThis as unknown as BrowserGlobalScope).__ventoEnvironmentDemoError ?? null,
    };
  },
  run(): Promise<Record<string, unknown>> {
    if (finalPromise === null) {
      return bootstrap().then(() => finalResult ?? { ok: false, error: 'no result' });
    }
    return finalPromise;
  },
  runSequence(): Promise<Record<string, unknown>> {
    return api.run();
  },
  renderAllPresets(): Promise<unknown> {
    return api.run().then((result) => result['presets'] ?? []);
  },
  finalize(): Promise<Record<string, unknown>> {
    if (finalPromise === null) return Promise.resolve(finalResult ?? { ok: false, error: 'no result' });
    return finalPromise;
  },
  getResult(): Record<string, unknown> | null {
    return finalResult;
  },
  dispose(): void {
    // Resource release happens inside runPage; this is an idempotent no-op hook once
    // cleanup has completed (or a best-effort flag before completion).
  },
};

(globalThis as unknown as BrowserGlobalScope).__ventoEnvironmentDemo = api;

void bootstrap().catch((error: unknown) => {
  const message = errorMessage(error);
  fatalError = message;
  phase = 'failed';
  setDemoError(message);
  const failure: Record<string, unknown> = {
    ok: false,
    error: message,
    checks: [
      {
        id: 'fatal',
        group: 'fatal',
        pass: false,
        detail: 'bootstrap rejected before page run produced checks',
        expected: { error: null },
        actual: { error: message },
      },
    ],
    presets: [],
    transition: null,
    profile: null,
    diagnostics: { uncapturedErrors: [], errorScope: null, deviceLostBeforeCleanup: null, glErrors: [], runtimeErrors: runtimeErrors.slice(), cleanup: null },
  };
  setResult(failure);
  console.error(`[environment-demo] fatal: ${message}`);
});
