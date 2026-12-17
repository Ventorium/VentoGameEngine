/**
 * VentoGame WebGPU 2D Demo — browser entry (bundled by tools/spikes/web-gpu-demo/run.ts).
 *
 * Integration path:
 *   navigator.gpu.requestAdapter / requestDevice (real GPUDevice, passed straight into the
 *   DOM-free WebGPUDeviceLike boundary) → WebGPUDevice + WebGPUScreenProvider (canvas
 *   context configured rgba8unorm / opaque) → real WebGPU render of an OrthographicCamera2D /
 *   SpriteBatch scene using the injected WGSL source + build-time generated binding meta →
 *   RenderGraph multi-pass (scene → offscreen RGBA8 target → colorTexture sample pass →
 *   offscreen RGBA8 target → screen pass) → readPixelsAsync / captureScreenshotAsync.
 *
 *   In the same page, a second hidden canvas runs the WebGL2 reference render with the same
 *   scene data, same camera, same offscreen RGBA8 targets and the injected generated GLSL
 *   variant; offscreen pixels from both backends are compared with compareRgbaImages.
 *
 * This file is browser glue (example, not packages/**): structural browser types live on
 * globalThis because the tsconfig lib has no DOM. No shader source is written here; the WGSL
 * assets and generated GLSL + meta are injected at bundle time via __VENTO_SPRITE_SHADER__,
 * __VENTO_SPRITE_WGSL__ and __VENTO_MIPMAP_BLIT_WGSL__. The raw WebGPU path verifies the
 * generated mipmap-blit asset + shared descriptor builders on the real GPUDevice without
 * going through WebGPUResources (engine wiring is covered by fake-device tests).
 */

import {
  buildMipmapBlitBindGroupDescriptor,
  buildMipmapBlitBindGroupLayoutDescriptor,
  buildMipmapBlitPipelineLayoutDescriptor,
  buildMipmapBlitRenderPassDescriptor,
  buildMipmapBlitRenderPipelineDescriptor,
  buildMipmapBlitSamplerDescriptor,
  buildMipmapBlitShaderModuleDescriptor,
  buildMipmapBlitViewDescriptor,
  captureScreenshotAsync,
  compareRgbaImages,
  hashRgbaImage,
  loadNagaShaderMeta,
  RenderGraph,
  WebGL2GraphicsDevice,
  WebGPUDevice,
  WebGPUBufferUsage,
  WebGPUMapMode,
  WebGPUTextureUsage,
  type GraphicsDevice,
  type ReadPixelsResult,
  type RenderGraphReport,
  type RenderPass,
  type RenderTarget,
  type TextureHandle,
  type WebGL2Context,
  type WebGPUBindGroupLayout,
  type WebGPUBuffer,
  type WebGPUDeviceLike,
  type WebGPUPipelineLayout,
  type WebGPUSampler,
  type WebGPUScreenProvider,
  type WebGPUShaderModule,
  type WebGPUTexture,
  type WebGPUTextureView,
} from '@ventogame/graphics';
import {
  OrthographicCamera2D,
  SpriteBatch,
  spriteBatchShaderFromGenerated,
  spriteBatchShaderFromWgsl,
  type Sprite,
  type SpriteBatchShader,
  type SpriteBatchStats,
} from '@ventogame/renderer-2d';
import { runAdvancedSuites } from './advanced-suites';

// ── Build-time injected shader assets (no hand-written shader source in this file) ──

interface SpriteShaderBundleLike {
  readonly meta: unknown;
  readonly files: Readonly<Record<string, string>>;
}

declare const __VENTO_SPRITE_SHADER__: SpriteShaderBundleLike;
declare const __VENTO_SPRITE_WGSL__: string;
declare const __VENTO_MIPMAP_BLIT_WGSL__: string;
declare const __VENTO_MESH_LIT_SHADER__: SpriteShaderBundleLike;
declare const __VENTO_MESH_LIT_WGSL__: string;
declare const __VENTO_BUILTIN_SHADER__: SpriteShaderBundleLike;
declare const __VENTO_BUILTIN_PROBE_WGSL__: string;

// ── Structural browser types (tsconfig lib is ES2022, no DOM) ─────────────────

type Rgba = readonly [number, number, number, number];

interface CanvasElementLike {
  width: number;
  height: number;
  getContext(contextId: string, options?: unknown): unknown;
  toDataURL?(type?: string): string;
  getBoundingClientRect?(): { readonly left: number; readonly top: number; readonly width: number; readonly height: number };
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
  has?(name: string): boolean;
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

interface BrowserGlobalScope {
  readonly navigator?: BrowserNavigatorLike;
  readonly document?: DocumentLike;
  readonly OffscreenCanvas?: new (width: number, height: number) => OffscreenCanvasLike;
  readonly Blob?: new (parts: readonly unknown[], options?: { readonly type?: string }) => unknown;
  readonly createImageBitmap?: (source: unknown) => Promise<ImageBitmapLike>;
  readonly atob?: (data: string) => string;
  readonly setTimeout?: (callback: () => void, ms: number) => unknown;
  __VENTO_WEB_GPU_DEMO__?: unknown;
  __VENTO_WEB_GPU_DEMO_RESULT__?: unknown;
}

// ── Scene / result types ─────────────────────────────────────────────────────

interface DemoCheck {
  readonly id: string;
  readonly group: string;
  readonly pass: boolean;
  readonly detail: string;
  readonly expected: unknown;
  readonly actual: unknown;
}

interface SceneSpriteSpec {
  readonly id: string;
  readonly texture: 'A' | 'B';
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly originX?: number;
  readonly originY?: number;
  readonly rotation?: number;
  readonly tint?: readonly [number, number, number, number];
  readonly uvRect?: { readonly u0: number; readonly v0: number; readonly u1: number; readonly v1: number };
}

interface PixelSampleSpec {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly expected: Rgba;
}

interface GoldenComparisonSummary {
  readonly passed: boolean;
  readonly width: number;
  readonly height: number;
  readonly expectedWidth: number;
  readonly expectedHeight: number;
  readonly dimensionsMatch: boolean;
  readonly totalPixels: number;
  readonly comparedChannels: number;
  readonly mismatchPixels: number;
  readonly mismatchRatio: number;
  readonly maxChannelDelta: number | null;
  readonly maxDeltaPixel: unknown;
  readonly mismatchBounds: unknown;
  readonly thresholds: unknown;
  readonly tolerance: number;
  readonly actualHash: string;
  readonly expectedHash: string;
  readonly hashesMatch: boolean;
}

interface BackendStatsSnapshot {
  readonly passStats: Record<string, SpriteBatchStats>;
  readonly graphReport: RenderGraphReport;
}

interface SceneRuntime {
  readonly label: string;
  readonly device: GraphicsDevice;
  readonly screenTarget: RenderTarget;
  readonly textures: { readonly A: TextureHandle; readonly B: TextureHandle };
  readonly rtA: RenderTarget;
  readonly rtB: RenderTarget;
  readonly camera: OrthographicCamera2D;
  readonly batch: SpriteBatch;
  readonly graph: RenderGraph;
  lastPassStats: Record<string, SpriteBatchStats>;
  lastGraphReport: RenderGraphReport | null;
  frameCount: number;
  snapshot(): BackendStatsSnapshot;
  runFrame(): void;
}

interface ScreenReadbackAttempt {
  readonly attempted: boolean;
  readonly ok: boolean;
  readonly width?: number;
  readonly height?: number;
  readonly byteLength?: number;
  readonly hash?: string;
  readonly matchesOffscreen?: boolean;
  readonly mismatchPixels?: number;
  readonly maxChannelDelta?: number | null;
  readonly error?: string;
}

interface ScreenProbeResult {
  readonly attempted: boolean;
  readonly beforePresent: ScreenReadbackAttempt | null;
  readonly afterPresent: ScreenReadbackAttempt | null;
  readonly error?: string;
}

// ── Constants ────────────────────────────────────────────────────────────────

const WIDTH = 320;
const HEIGHT = 180;
const TEXTURE_SIZE = 4;
const CLEAR_COLOR: readonly [number, number, number, number] = [0.2, 0.4, 0.6, 1];
const SAMPLE_CLEAR_COLOR: readonly [number, number, number, number] = [0.08, 0.12, 0.16, 1];
const SCREEN_CLEAR_COLOR: readonly [number, number, number, number] = [0, 0, 0, 1];
const GOLDEN_TOLERANCE = 0;
const SAMPLE_TOLERANCE = 1;

const BLUE: Rgba = [0, 0, 255, 255];
const RED: Rgba = [255, 0, 0, 255];
const GREEN: Rgba = [0, 255, 0, 255];
const WHITE: Rgba = [255, 255, 255, 255];
const YELLOW: Rgba = [255, 255, 0, 255];
const CYAN: Rgba = [0, 255, 255, 255];
const BACKGROUND: Rgba = [51, 102, 153, 255];
// Tint [1, 0.25, 1, 1] applied to GREEN / WHITE (unambiguous 8-bit rounding, no .5 ties).
const TINT_GREEN: Rgba = [0, 64, 0, 255];
const TINT_WHITE: Rgba = [255, 64, 255, 255];
// Alpha 0.25 blend of YELLOW over BACKGROUND: 0.25*(255,255,0) + 0.75*(51,102,153).
const ALPHA_YELLOW_OVER_BACKGROUND: Rgba = [102, 140, 115, 255];

const SCENE_SPRITES: readonly SceneSpriteSpec[] = [
  { id: 's1-quadrants', texture: 'A', x: 24, y: 24, width: 64, height: 64 },
  { id: 's2-tint', texture: 'A', x: 104, y: 24, width: 64, height: 64, tint: [1, 0.25, 1, 1] },
  { id: 's3-checker', texture: 'B', x: 200, y: 24, width: 64, height: 64 },
  {
    id: 's4-rotated',
    texture: 'A',
    x: 104,
    y: 144,
    width: 48,
    height: 48,
    originX: 0.5,
    originY: 0.5,
    rotation: Math.PI / 2,
  },
  {
    id: 's5-uvrect-top-left',
    texture: 'A',
    x: 200,
    y: 112,
    width: 40,
    height: 40,
    uvRect: { u0: 0, v0: 0.5, u1: 0.5, v1: 1 },
  },
  {
    id: 's6-uvrect-bottom-right',
    texture: 'A',
    x: 250,
    y: 112,
    width: 40,
    height: 40,
    uvRect: { u0: 0.5, v0: 0, u1: 1, v1: 0.5 },
  },
  { id: 's7-alpha', texture: 'B', x: 24, y: 132, width: 40, height: 40, tint: [1, 1, 1, 0.25] },
];

const PIXEL_SAMPLES: readonly PixelSampleSpec[] = [
  { id: 'background.top-left', x: 8, y: 8, expected: BACKGROUND },
  { id: 'background.bottom-right', x: 300, y: 170, expected: BACKGROUND },
  { id: 's1.top-left', x: 40, y: 40, expected: BLUE },
  { id: 's1.top-right', x: 72, y: 40, expected: RED },
  { id: 's1.bottom-left', x: 40, y: 72, expected: GREEN },
  { id: 's1.bottom-right', x: 72, y: 72, expected: WHITE },
  { id: 's2.tint.top-left', x: 120, y: 40, expected: BLUE },
  { id: 's2.tint.top-right', x: 152, y: 40, expected: RED },
  { id: 's2.tint.bottom-left', x: 120, y: 72, expected: TINT_GREEN },
  { id: 's2.tint.bottom-right', x: 152, y: 72, expected: TINT_WHITE },
  { id: 's3.checker.top-left', x: 216, y: 40, expected: YELLOW },
  { id: 's3.checker.top-right', x: 248, y: 40, expected: CYAN },
  { id: 's3.checker.bottom-left', x: 216, y: 72, expected: CYAN },
  { id: 's3.checker.bottom-right', x: 248, y: 72, expected: YELLOW },
  { id: 's4.rotated.top-left', x: 92, y: 132, expected: GREEN },
  { id: 's4.rotated.top-right', x: 116, y: 132, expected: BLUE },
  { id: 's4.rotated.bottom-left', x: 92, y: 156, expected: WHITE },
  { id: 's4.rotated.bottom-right', x: 116, y: 156, expected: RED },
  { id: 's5.uvrect.center', x: 220, y: 132, expected: BLUE },
  { id: 's6.uvrect.center', x: 270, y: 132, expected: WHITE },
  { id: 's7.alpha.blend', x: 34, y: 142, expected: ALPHA_YELLOW_OVER_BACKGROUND },
];

const EXPECTED_PASS_STATS: Readonly<Record<string, SpriteBatchStats>> = {
  'scene-rt': { sprites: 7, batches: 4, drawCalls: 4, vertices: 28, indices: 42 },
  'sample-rt': { sprites: 1, batches: 1, drawCalls: 1, vertices: 4, indices: 6 },
  screen: { sprites: 1, batches: 1, drawCalls: 1, vertices: 4, indices: 6 },
};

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

function pixelAt(image: ReadPixelsResult, x: number, y: number): Rgba | null {
  if (x < 0 || y < 0 || x >= image.width || y >= image.height) return null;
  const offset = (y * image.width + x) * 4;
  if (offset + 3 >= image.data.length) return null;
  return [image.data[offset]!, image.data[offset + 1]!, image.data[offset + 2]!, image.data[offset + 3]!];
}

function rgbaMatches(actual: Rgba | null, expected: Rgba, tolerance: number): boolean {
  if (actual === null) return false;
  for (let channel = 0; channel < 4; channel += 1) {
    if (Math.abs((actual[channel] ?? 0) - (expected[channel] ?? 0)) > tolerance) return false;
  }
  return true;
}

function evaluateSamples(image: ReadPixelsResult): {
  readonly passed: boolean;
  readonly samples: Record<string, Rgba | null>;
  readonly expected: Record<string, Rgba>;
  readonly mismatches: readonly string[];
} {
  const samples: Record<string, Rgba | null> = {};
  const expected: Record<string, Rgba> = {};
  const mismatches: string[] = [];
  for (const spec of PIXEL_SAMPLES) {
    const actual = pixelAt(image, spec.x, spec.y);
    samples[spec.id] = actual;
    expected[spec.id] = spec.expected;
    if (!rgbaMatches(actual, spec.expected, SAMPLE_TOLERANCE)) {
      mismatches.push(`${spec.id}@(${spec.x},${spec.y}) expected ${JSON.stringify(spec.expected)} got ${JSON.stringify(actual)}`);
    }
  }
  return { passed: mismatches.length === 0, samples, expected, mismatches };
}

function summarizeComparison(
  actual: ReadPixelsResult,
  expected: ReadPixelsResult,
  tolerance = GOLDEN_TOLERANCE,
): GoldenComparisonSummary {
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
    totalPixels: result.totalPixels,
    comparedChannels: result.comparedChannels,
    mismatchPixels: result.mismatchPixels,
    mismatchRatio: result.mismatchRatio,
    maxChannelDelta: result.maxChannelDelta,
    maxDeltaPixel: result.maxDeltaPixel,
    mismatchBounds: result.mismatchBounds,
    thresholds: result.thresholds,
    tolerance: result.thresholds.tolerance,
    actualHash,
    expectedHash,
    hashesMatch: actualHash === expectedHash,
  };
}

// ── Texture data (top-down pattern → engine writeTexture row order) ──────────

function texturePatternA(x: number, y: number): Rgba {
  if (x < TEXTURE_SIZE / 2) return y < TEXTURE_SIZE / 2 ? BLUE : GREEN;
  return y < TEXTURE_SIZE / 2 ? RED : WHITE;
}

function texturePatternB(x: number, y: number): Rgba {
  const half = TEXTURE_SIZE / 2;
  return (Math.floor(x / half) + Math.floor(y / half)) % 2 === 0 ? YELLOW : CYAN;
}

function buildTopDownTexture(pattern: (x: number, y: number) => Rgba): Uint8Array {
  const out = new Uint8Array(TEXTURE_SIZE * TEXTURE_SIZE * 4);
  for (let y = 0; y < TEXTURE_SIZE; y += 1) {
    for (let x = 0; x < TEXTURE_SIZE; x += 1) {
      const rgba = pattern(x, y);
      const offset = (y * TEXTURE_SIZE + x) * 4;
      out[offset] = rgba[0];
      out[offset + 1] = rgba[1];
      out[offset + 2] = rgba[2];
      out[offset + 3] = rgba[3];
    }
  }
  return out;
}

function reverseRows(data: Uint8Array, width: number, height: number): Uint8Array {
  const rowBytes = width * 4;
  const out = new Uint8Array(data.length);
  for (let y = 0; y < height; y += 1) {
    const sourceStart = y * rowBytes;
    const targetStart = (height - 1 - y) * rowBytes;
    out.set(data.subarray(sourceStart, sourceStart + rowBytes), targetStart);
  }
  return out;
}

/**
 * Engine writeTexture contract: data row 0 ↔ v=0 (v up, WebGL2 physical layout).
 * The patterns are authored top-down, so rows are reversed once here and the SAME bytes
 * are uploaded to both backends (the WebGPU backend normalizes row order internally).
 */
function buildTextureUploads(): { readonly A: Uint8Array; readonly B: Uint8Array } {
  return {
    A: reverseRows(buildTopDownTexture(texturePatternA), TEXTURE_SIZE, TEXTURE_SIZE),
    B: reverseRows(buildTopDownTexture(texturePatternB), TEXTURE_SIZE, TEXTURE_SIZE),
  };
}

// ── PNG helpers ──────────────────────────────────────────────────────────────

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

// ── Scene runtime (identical code path for both backends) ────────────────────

function makeSprite(spec: SceneSpriteSpec, textureA: TextureHandle, textureB: TextureHandle): Sprite {
  return {
    texture: spec.texture === 'A' ? textureA : textureB,
    x: spec.x,
    y: spec.y,
    width: spec.width,
    height: spec.height,
    ...(spec.originX === undefined ? {} : { originX: spec.originX }),
    ...(spec.originY === undefined ? {} : { originY: spec.originY }),
    ...(spec.rotation === undefined ? {} : { rotation: spec.rotation }),
    ...(spec.tint === undefined ? {} : { tint: spec.tint }),
    ...(spec.uvRect === undefined ? {} : { uvRect: spec.uvRect }),
  };
}

function createSceneRuntime(
  label: string,
  device: GraphicsDevice,
  shader: SpriteBatchShader,
  screenTarget: RenderTarget,
  uploads: { readonly A: Uint8Array; readonly B: Uint8Array },
): SceneRuntime {
  const textureA = device.createTexture({
    label: `${label}:texture-a-quadrants`,
    width: TEXTURE_SIZE,
    height: TEXTURE_SIZE,
    format: 'RGBA8',
    usage: ['sampled'],
  });
  const textureB = device.createTexture({
    label: `${label}:texture-b-checker`,
    width: TEXTURE_SIZE,
    height: TEXTURE_SIZE,
    format: 'RGBA8',
    usage: ['sampled'],
  });
  device.writeTexture(textureA, uploads.A);
  device.writeTexture(textureB, uploads.B);

  const rtA = device.createRenderTarget({
    label: `${label}:rt-a-scene`,
    width: WIDTH,
    height: HEIGHT,
    colorFormat: 'RGBA8',
  });
  const rtB = device.createRenderTarget({
    label: `${label}:rt-b-sampled`,
    width: WIDTH,
    height: HEIGHT,
    colorFormat: 'RGBA8',
  });

  const camera = new OrthographicCamera2D({
    position: { x: WIDTH / 2, y: HEIGHT / 2 },
    zoom: 1,
    viewportWidth: WIDTH,
    viewportHeight: HEIGHT,
  });
  const batch = new SpriteBatch(device, {
    shader,
    maxSpritesPerDraw: 2048,
    label: `${label}:sprite-batch`,
  });

  const runtime: SceneRuntime = {
    label,
    device,
    screenTarget,
    textures: { A: textureA, B: textureB },
    rtA,
    rtB,
    camera,
    batch,
    graph: new RenderGraph(),
    lastPassStats: {},
    lastGraphReport: null,
    frameCount: 0,
    snapshot(): BackendStatsSnapshot {
      const passStats: Record<string, SpriteBatchStats> = {};
      for (const key of Object.keys(this.lastPassStats)) passStats[key] = { ...this.lastPassStats[key]! };
      if (this.lastGraphReport === null) throw new Error(`${label}: graph report unavailable`);
      return { passStats, graphReport: this.lastGraphReport };
    },
    runFrame(): void {
      if (this.lastGraphReport === null && this.frameCount === 0) {
        // Build once on first use so pass closures can capture `runtime`.
        const scenePass: RenderPass = {
          name: 'scene-rt',
          target: rtA,
          inputs: [],
          enabled: true,
          clearColor: CLEAR_COLOR,
          execute(context) {
            for (const spec of SCENE_SPRITES) batch.add(makeSprite(spec, textureA, textureB));
            runtime.lastPassStats['scene-rt'] = batch.render(context.passEncoder, camera);
          },
        };
        const samplePass: RenderPass = {
          name: 'sample-rt',
          target: rtB,
          inputs: [rtA],
          enabled: true,
          clearColor: SAMPLE_CLEAR_COLOR,
          execute(context) {
            const colorTexture = rtA.colorTexture;
            if (colorTexture === null) throw new Error(`${label}: rtA has no colorTexture`);
            batch.add({ texture: colorTexture, x: 0, y: 0, width: WIDTH, height: HEIGHT });
            runtime.lastPassStats['sample-rt'] = batch.render(context.passEncoder, camera);
          },
        };
        const screenPass: RenderPass = {
          name: 'screen',
          target: screenTarget,
          inputs: [rtB],
          enabled: true,
          clearColor: SCREEN_CLEAR_COLOR,
          execute(context) {
            const colorTexture = rtB.colorTexture;
            if (colorTexture === null) throw new Error(`${label}: rtB has no colorTexture`);
            batch.add({ texture: colorTexture, x: 0, y: 0, width: WIDTH, height: HEIGHT });
            runtime.lastPassStats['screen'] = batch.render(context.passEncoder, camera);
          },
        };
        runtime.graph.addPass(scenePass).addPass(samplePass).addPass(screenPass);
      }
      runtime.lastPassStats = {};
      runtime.lastGraphReport = runtime.graph.execute(device);
      runtime.frameCount += 1;
    },
  };
  return runtime;
}

// ── WebGPU screen readback probe ────────────────────────────────────────────

async function attemptScreenReadback(
  device: WebGPUDevice,
  targetId: RenderTarget['id'],
  reference: ReadPixelsResult | null,
): Promise<ScreenReadbackAttempt> {
  try {
    const result = await device.readPixelsAsync(targetId);
    const hash = hashRgbaImage(result);
    let matchesOffscreen: boolean | undefined;
    let mismatchPixels: number | undefined;
    let maxChannelDelta: number | null | undefined;
    if (reference !== null) {
      const comparison = compareRgbaImages(result, reference, { tolerance: 0 });
      matchesOffscreen = comparison.passed;
      mismatchPixels = comparison.mismatchPixels;
      maxChannelDelta = comparison.maxChannelDelta;
    }
    return {
      attempted: true,
      ok: true,
      width: result.width,
      height: result.height,
      byteLength: result.data.byteLength,
      hash,
      ...(matchesOffscreen === undefined ? {} : { matchesOffscreen }),
      ...(mismatchPixels === undefined ? {} : { mismatchPixels }),
      ...(maxChannelDelta === undefined ? {} : { maxChannelDelta }),
    };
  } catch (error) {
    return { attempted: true, ok: false, error: errorMessage(error) };
  }
}

async function probeScreenReadback(
  device: WebGPUDevice,
  runtime: SceneRuntime,
  reference: ReadPixelsResult | null,
): Promise<ScreenProbeResult> {
  const probe: { attempted: boolean; beforePresent: ScreenReadbackAttempt | null; afterPresent: ScreenReadbackAttempt | null; error?: string } = {
    attempted: true,
    beforePresent: null,
    afterPresent: null,
  };
  try {
    const encoder = device.beginFrame();
    const pass = encoder.beginPass({ targets: [runtime.screenTarget.id], clearColor: SCREEN_CLEAR_COLOR });
    const colorTexture = runtime.rtB.colorTexture;
    if (colorTexture === null) throw new Error('rtB has no colorTexture');
    runtime.batch.add({ texture: colorTexture, x: 0, y: 0, width: WIDTH, height: HEIGHT });
    runtime.batch.render(pass, runtime.camera);
    encoder.endPass();
    device.submit(encoder);
    // Authoritative timing: after submit, before present. This path copies the frame's
    // registered screen texture and is covered by the validation error scope.
    probe.beforePresent = await attemptScreenReadback(device, runtime.screenTarget.id, reference);
    device.present();
    // After present the browser owns the swapchain texture; a second readback here can
    // race compositing / getCurrentTexture() and produce validation errors or an empty
    // texture. Record the omission explicitly instead of touching the screen target again.
    probe.afterPresent = {
      attempted: false,
      ok: false,
      error: 'skipped: screen texture is owned by the browser after present; use canvas.toDataURL as the presentation check',
    };
  } catch (error) {
    probe.error = errorMessage(error);
  }
  return probe;
}

// ── Main page run ────────────────────────────────────────────────────────────

let finalResult: Record<string, unknown> | null = null;
let finalPromise: Promise<Record<string, unknown>> | null = null;
let phase = 'idle';
let fatalError: string | null = null;

function setResult(result: Record<string, unknown>): void {
  finalResult = result;
  (globalThis as unknown as BrowserGlobalScope).__VENTO_WEB_GPU_DEMO_RESULT__ = result;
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
  if (isRecord(source) || (typeof source === 'object' && source !== null)) {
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

function waitMs(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const setTimeoutFn = (globalThis as unknown as BrowserGlobalScope).setTimeout;
    if (typeof setTimeoutFn === 'function') setTimeoutFn(resolve, ms);
    else resolve();
  });
}

// ── Raw WebGPU mipmap-blit verification (real device, no WebGPUResources) ────

const RAW_MIPMAP_SIZE = 4;
const RAW_MIPMAP_MIP_LEVELS = 3;
const RAW_MIPMAP_BYTES_PER_ROW = 256;
const RAW_MIPMAP_STAGING_BYTES = RAW_MIPMAP_BYTES_PER_ROW * 3;
const RAW_MIPMAP_MIP1_OFFSET = 0;
const RAW_MIPMAP_MIP2_OFFSET = RAW_MIPMAP_BYTES_PER_ROW * 2;
const RAW_MIPMAP_TOLERANCE = 1;

// Quadrant colors are multiples of 4 per channel so 2x2 averages stay exact 8-bit values.
const RAW_MIPMAP_TOP_LEFT: Rgba = [32, 0, 0, 255];
const RAW_MIPMAP_TOP_RIGHT: Rgba = [96, 64, 0, 255];
const RAW_MIPMAP_BOTTOM_LEFT: Rgba = [160, 128, 64, 255];
const RAW_MIPMAP_BOTTOM_RIGHT: Rgba = [224, 192, 128, 255];
const RAW_MIPMAP_AVERAGE: Rgba = [128, 96, 48, 255];
const RAW_MIPMAP_MIP1_EXPECTED: readonly Rgba[] = [
  RAW_MIPMAP_TOP_LEFT,
  RAW_MIPMAP_TOP_RIGHT,
  RAW_MIPMAP_BOTTOM_LEFT,
  RAW_MIPMAP_BOTTOM_RIGHT,
];
const RAW_MIPMAP_MIP1_ORDER = ['top-left', 'top-right', 'bottom-left', 'bottom-right'] as const;

interface InjectedMipmapWgslInfo {
  readonly source: string;
  readonly define: string;
  readonly injected: boolean;
  readonly bytes: number;
  readonly charLength: number;
  readonly hash: string;
  readonly hasVertexEntryPoint: boolean;
  readonly hasFragmentEntryPoint: boolean;
}

interface RawMipmapPipelineInfo {
  readonly shaderModule: boolean;
  readonly bindGroupLayout: boolean;
  readonly pipelineLayout: boolean;
  readonly sampler: boolean;
  readonly renderPipeline: boolean;
  readonly texture: boolean;
  readonly bindGroups: number;
  readonly renderPasses: number;
  readonly commandBuffersSubmitted: number;
}

interface RawMipmapPassInfo {
  readonly level: number;
  readonly sourceMip: number;
  readonly targetMip: number;
  readonly drawVertices: number;
  readonly targetWidth: number;
  readonly targetHeight: number;
}

interface RawMipmapMip1Info {
  readonly width: number;
  readonly height: number;
  readonly order: readonly string[];
  readonly pixels: readonly (Rgba | null)[];
  readonly expected: readonly Rgba[];
  readonly matches: boolean;
  readonly maxChannelDelta: number | null;
}

interface RawMipmapMip2Info {
  readonly width: number;
  readonly height: number;
  readonly pixel: Rgba | null;
  readonly expected: Rgba;
  readonly matches: boolean;
  readonly maxChannelDelta: number | null;
}

interface RawMipmapValidationInfo {
  readonly pushed: boolean;
  readonly popped: boolean;
  readonly error: string | null;
  readonly popError: string | null;
}

interface RawMipmapBlitResult {
  readonly wgsl: InjectedMipmapWgslInfo;
  readonly texture: {
    readonly width: number;
    readonly height: number;
    readonly format: string;
    readonly mipLevelCount: number;
    readonly usage: number;
    readonly usageFlags: readonly string[];
    readonly sourceLayout: string;
  };
  readonly pipeline: RawMipmapPipelineInfo;
  readonly passes: readonly RawMipmapPassInfo[];
  readonly mip1: RawMipmapMip1Info;
  readonly mip2: RawMipmapMip2Info;
  readonly noMirror: boolean;
  readonly readback: {
    readonly bytesPerRow: number;
    readonly stagingBytes: number;
    readonly mapped: boolean;
    readonly bytes: number;
  };
  readonly validation: RawMipmapValidationInfo;
  readonly error: string | null;
}

function requireRawHandle<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) {
    throw new Error(`${what} returned null`);
  }
  return value;
}

function describeInjectedMipmapWgsl(wgslSource: string): InjectedMipmapWgslInfo {
  const injected = typeof wgslSource === 'string' && wgslSource.length > 0;
  return {
    source: 'assets/shaders/mipmap-blit.wgsl',
    define: '__VENTO_MIPMAP_BLIT_WGSL__',
    injected,
    bytes: injected ? utf8ByteLength(wgslSource) : 0,
    charLength: injected ? wgslSource.length : 0,
    hash: injected ? hashText(wgslSource) : '',
    hasVertexEntryPoint: injected && wgslSource.includes('vs_main'),
    hasFragmentEntryPoint: injected && wgslSource.includes('fs_main'),
  };
}

function buildRawMipmapSourceData(): Uint8Array {
  const data = new Uint8Array(RAW_MIPMAP_SIZE * RAW_MIPMAP_SIZE * 4);
  for (let y = 0; y < RAW_MIPMAP_SIZE; y += 1) {
    for (let x = 0; x < RAW_MIPMAP_SIZE; x += 1) {
      const color = y < 2 ? (x < 2 ? RAW_MIPMAP_TOP_LEFT : RAW_MIPMAP_TOP_RIGHT) : x < 2 ? RAW_MIPMAP_BOTTOM_LEFT : RAW_MIPMAP_BOTTOM_RIGHT;
      const offset = (y * RAW_MIPMAP_SIZE + x) * 4;
      data[offset] = color[0];
      data[offset + 1] = color[1];
      data[offset + 2] = color[2];
      data[offset + 3] = color[3];
    }
  }
  return data;
}

function readMappedRgba(
  bytes: Uint8Array,
  baseOffset: number,
  x: number,
  y: number,
  bytesPerRow: number,
): Rgba | null {
  const offset = baseOffset + y * bytesPerRow + x * 4;
  if (offset < 0 || offset + 3 >= bytes.length) return null;
  return [bytes[offset] ?? 0, bytes[offset + 1] ?? 0, bytes[offset + 2] ?? 0, bytes[offset + 3] ?? 0];
}

function rgbaChannelDelta(actual: Rgba | null, expected: Rgba): number | null {
  if (actual === null) return null;
  let max = 0;
  for (let channel = 0; channel < 4; channel += 1) {
    max = Math.max(max, Math.abs((actual[channel] ?? 0) - (expected[channel] ?? 0)));
  }
  return max;
}

function maxPixelChannelDelta(
  actual: readonly (Rgba | null)[],
  expected: readonly Rgba[],
): number | null {
  let max: number | null = null;
  for (let index = 0; index < expected.length; index += 1) {
    const delta = rgbaChannelDelta(actual[index] ?? null, expected[index] ?? [0, 0, 0, 0]);
    if (delta === null) continue;
    max = max === null ? delta : Math.max(max, delta);
  }
  return max;
}

function scopedErrorMessage(error: RawGpuErrorLike | null | undefined): string | null {
  if (error === null || error === undefined) return null;
  if (typeof error.message === 'string' && error.message.length > 0) return error.message;
  return errorMessage(error);
}

async function executeRawMipmapBlit(
  raw: RawGpuDeviceLike,
  wgslSource: string,
): Promise<RawMipmapBlitResult> {
  const gpu = raw as unknown as WebGPUDeviceLike;
  const wgsl = describeInjectedMipmapWgsl(wgslSource);
  const pipelineInfo = {
    shaderModule: false,
    bindGroupLayout: false,
    pipelineLayout: false,
    sampler: false,
    renderPipeline: false,
    texture: false,
    bindGroups: 0,
    renderPasses: 0,
    commandBuffersSubmitted: 0,
  };
  const passRecords: RawMipmapPassInfo[] = [];
  let validation: RawMipmapValidationInfo = {
    pushed: false,
    popped: false,
    error: null,
    popError: null,
  };
  let readbackMapped = false;
  let readbackBytes = 0;
  let mip1Pixels: (Rgba | null)[] = [null, null, null, null];
  let mip2Pixel: Rgba | null = null;
  let error: string | null = null;
  let staging: WebGPUBuffer | null = null;
  let texture: WebGPUTexture | null = null;
  let bufferMapped = false;
  const canScope =
    typeof raw.pushErrorScope === 'function' && typeof raw.popErrorScope === 'function';
  if (canScope) {
    raw.pushErrorScope!('validation');
    validation = { ...validation, pushed: true };
  }
  try {
    if (!wgsl.injected) {
      throw new Error('__VENTO_MIPMAP_BLIT_WGSL__ define is missing or empty');
    }
    // Raw device methods are called directly on the native GPUDevice / queue / encoder objects.
    const shaderModule = requireRawHandle<WebGPUShaderModule>(
      gpu.createShaderModule(buildMipmapBlitShaderModuleDescriptor(wgslSource)),
      'createShaderModule',
    );
    pipelineInfo.shaderModule = true;
    const bindGroupLayout = requireRawHandle<WebGPUBindGroupLayout>(
      gpu.createBindGroupLayout(buildMipmapBlitBindGroupLayoutDescriptor()),
      'createBindGroupLayout',
    );
    pipelineInfo.bindGroupLayout = true;
    const pipelineLayout = requireRawHandle<WebGPUPipelineLayout>(
      gpu.createPipelineLayout(buildMipmapBlitPipelineLayoutDescriptor(bindGroupLayout)),
      'createPipelineLayout',
    );
    pipelineInfo.pipelineLayout = true;
    const sampler = requireRawHandle<WebGPUSampler>(
      gpu.createSampler(buildMipmapBlitSamplerDescriptor()),
      'createSampler',
    );
    pipelineInfo.sampler = true;
    const pipeline = requireRawHandle(
      gpu.createRenderPipeline(
        buildMipmapBlitRenderPipelineDescriptor({
          module: shaderModule,
          layout: pipelineLayout,
          format: 'RGBA8',
          label: 'mipmap-blit-raw:rgba8unorm',
        }),
      ),
      'createRenderPipeline',
    );
    pipelineInfo.renderPipeline = true;

    const textureUsage =
      WebGPUTextureUsage.RENDER_ATTACHMENT |
      WebGPUTextureUsage.TEXTURE_BINDING |
      WebGPUTextureUsage.COPY_SRC |
      WebGPUTextureUsage.COPY_DST;
    texture = requireRawHandle(
      gpu.createTexture({
        label: 'mipmap-blit-raw:4x4',
        size: { width: RAW_MIPMAP_SIZE, height: RAW_MIPMAP_SIZE, depthOrArrayLayers: 1 },
        format: 'rgba8unorm',
        usage: textureUsage,
        mipLevelCount: RAW_MIPMAP_MIP_LEVELS,
        sampleCount: 1,
        dimension: '2d',
      }),
      'createTexture',
    );
    pipelineInfo.texture = true;

    // Raw queue upload uses physical top-down rows (row 0 = top of the texture, no engine row flip).
    gpu.queue.writeTexture(
      { texture, mipLevel: 0, origin: [0, 0, 0] },
      buildRawMipmapSourceData(),
      { offset: 0, bytesPerRow: RAW_MIPMAP_SIZE * 4, rowsPerImage: RAW_MIPMAP_SIZE },
      { width: RAW_MIPMAP_SIZE, height: RAW_MIPMAP_SIZE, depthOrArrayLayers: 1 },
    );

    const createView = texture.createView;
    if (typeof createView !== 'function') throw new Error('raw texture.createView is unavailable');
    const views: WebGPUTextureView[] = [];
    for (let level = 0; level < RAW_MIPMAP_MIP_LEVELS; level += 1) {
      const view = createView.call(
        texture,
        buildMipmapBlitViewDescriptor(level, `mipmap-blit-raw:view:${level}`),
      ) as WebGPUTextureView | null;
      if (view === null || view === undefined) {
        throw new Error(`raw createView(${level}) returned null`);
      }
      views.push(view);
    }
    const view0 = views[0]!;
    const view1 = views[1]!;
    const view2 = views[2]!;

    const bindGroup0 = requireRawHandle(
      gpu.createBindGroup(
        buildMipmapBlitBindGroupDescriptor({
          label: 'mipmap-blit-raw:bind-group:0',
          layout: bindGroupLayout,
          sourceView: view0,
          sampler,
        }),
      ),
      'createBindGroup(0)',
    );
    const bindGroup1 = requireRawHandle(
      gpu.createBindGroup(
        buildMipmapBlitBindGroupDescriptor({
          label: 'mipmap-blit-raw:bind-group:1',
          layout: bindGroupLayout,
          sourceView: view1,
          sampler,
        }),
      ),
      'createBindGroup(1)',
    );
    pipelineInfo.bindGroups = 2;

    const encoder = gpu.createCommandEncoder({ label: 'mipmap-blit-raw:generate' });
    const pass0 = encoder.beginRenderPass(
      buildMipmapBlitRenderPassDescriptor({
        label: 'mipmap-blit-raw:0->1',
        targetView: view1,
      }),
    );
    pass0.setPipeline(pipeline);
    pass0.setBindGroup(0, bindGroup0);
    pass0.draw(3, 1, 0, 0);
    pass0.end();
    pipelineInfo.renderPasses += 1;
    passRecords.push({
      level: 0,
      sourceMip: 0,
      targetMip: 1,
      drawVertices: 3,
      targetWidth: 2,
      targetHeight: 2,
    });
    const pass1 = encoder.beginRenderPass(
      buildMipmapBlitRenderPassDescriptor({
        label: 'mipmap-blit-raw:1->2',
        targetView: view2,
      }),
    );
    pass1.setPipeline(pipeline);
    pass1.setBindGroup(0, bindGroup1);
    pass1.draw(3, 1, 0, 0);
    pass1.end();
    pipelineInfo.renderPasses += 1;
    passRecords.push({
      level: 1,
      sourceMip: 1,
      targetMip: 2,
      drawVertices: 3,
      targetWidth: 1,
      targetHeight: 1,
    });
    const commandBuffer = encoder.finish();
    gpu.queue.submit([commandBuffer]);
    pipelineInfo.commandBuffersSubmitted += 1;

    staging = requireRawHandle(
      gpu.createBuffer({
        label: 'mipmap-blit-raw:readback',
        size: RAW_MIPMAP_STAGING_BYTES,
        usage: WebGPUBufferUsage.MAP_READ | WebGPUBufferUsage.COPY_DST,
      }),
      'createBuffer(staging)',
    );
    const copyEncoder = gpu.createCommandEncoder({ label: 'mipmap-blit-raw:copy' });
    const copyTextureToBuffer = copyEncoder.copyTextureToBuffer;
    if (typeof copyTextureToBuffer !== 'function') {
      throw new Error('command encoder copyTextureToBuffer is unavailable');
    }
    copyTextureToBuffer.call(
      copyEncoder,
      { texture, mipLevel: 1, origin: { x: 0, y: 0, z: 0 } },
      {
        buffer: staging,
        offset: RAW_MIPMAP_MIP1_OFFSET,
        bytesPerRow: RAW_MIPMAP_BYTES_PER_ROW,
        rowsPerImage: 2,
      },
      { width: 2, height: 2, depthOrArrayLayers: 1 },
    );
    copyTextureToBuffer.call(
      copyEncoder,
      { texture, mipLevel: 2, origin: { x: 0, y: 0, z: 0 } },
      {
        buffer: staging,
        offset: RAW_MIPMAP_MIP2_OFFSET,
        bytesPerRow: RAW_MIPMAP_BYTES_PER_ROW,
        rowsPerImage: 1,
      },
      { width: 1, height: 1, depthOrArrayLayers: 1 },
    );
    const copyCommandBuffer = copyEncoder.finish();
    gpu.queue.submit([copyCommandBuffer]);
    pipelineInfo.commandBuffersSubmitted += 1;

    const mapAsync = staging.mapAsync;
    const getMappedRange = staging.getMappedRange;
    const unmap = staging.unmap;
    if (
      typeof mapAsync !== 'function' ||
      typeof getMappedRange !== 'function' ||
      typeof unmap !== 'function'
    ) {
      throw new Error('staging buffer map/unmap API is unavailable');
    }
    await mapAsync.call(staging, WebGPUMapMode.READ, 0, RAW_MIPMAP_STAGING_BYTES);
    bufferMapped = true;
    const mappedRange = getMappedRange.call(staging, 0, RAW_MIPMAP_STAGING_BYTES) as unknown;
    if (!(mappedRange instanceof ArrayBuffer)) {
      throw new Error('staging buffer getMappedRange did not return an ArrayBuffer');
    }
    const mappedBytes = new Uint8Array(mappedRange);
    readbackBytes = mappedBytes.byteLength;
    mip1Pixels = [
      readMappedRgba(mappedBytes, RAW_MIPMAP_MIP1_OFFSET, 0, 0, RAW_MIPMAP_BYTES_PER_ROW),
      readMappedRgba(mappedBytes, RAW_MIPMAP_MIP1_OFFSET, 1, 0, RAW_MIPMAP_BYTES_PER_ROW),
      readMappedRgba(mappedBytes, RAW_MIPMAP_MIP1_OFFSET, 0, 1, RAW_MIPMAP_BYTES_PER_ROW),
      readMappedRgba(mappedBytes, RAW_MIPMAP_MIP1_OFFSET, 1, 1, RAW_MIPMAP_BYTES_PER_ROW),
    ];
    mip2Pixel = readMappedRgba(mappedBytes, RAW_MIPMAP_MIP2_OFFSET, 0, 0, RAW_MIPMAP_BYTES_PER_ROW);
    unmap.call(staging);
    bufferMapped = false;
    readbackMapped = true;
  } catch (caught) {
    error = errorMessage(caught);
  } finally {
    if (staging !== null) {
      if (bufferMapped) {
        try {
          staging.unmap?.();
        } catch {
          // best-effort unmap on failure path
        }
      }
      try {
        staging.destroy?.();
      } catch {
        // best-effort staging cleanup
      }
    }
    if (texture !== null) {
      try {
        texture.destroy?.();
      } catch {
        // best-effort raw texture cleanup
      }
    }
    if (validation.pushed && !validation.popped && typeof raw.popErrorScope === 'function') {
      try {
        const scopedError = await raw.popErrorScope();
        validation = {
          ...validation,
          popped: true,
          error: scopedErrorMessage(scopedError),
        };
      } catch (popError) {
        validation = {
          ...validation,
          popError: errorMessage(popError),
        };
      }
    }
  }

  const mip1Matches = mip1Pixels.every((pixel, index) =>
    rgbaMatches(pixel, RAW_MIPMAP_MIP1_EXPECTED[index] ?? [0, 0, 0, 0], RAW_MIPMAP_TOLERANCE),
  );
  const mip2Matches = rgbaMatches(mip2Pixel, RAW_MIPMAP_AVERAGE, RAW_MIPMAP_TOLERANCE);
  const distinctColors = new Set(RAW_MIPMAP_MIP1_EXPECTED.map((color) => color.join(','))).size;
  const noMirror = mip1Matches && distinctColors === RAW_MIPMAP_MIP1_EXPECTED.length;
  const textureUsage =
    WebGPUTextureUsage.RENDER_ATTACHMENT |
    WebGPUTextureUsage.TEXTURE_BINDING |
    WebGPUTextureUsage.COPY_SRC |
    WebGPUTextureUsage.COPY_DST;

  return {
    wgsl,
    texture: {
      width: RAW_MIPMAP_SIZE,
      height: RAW_MIPMAP_SIZE,
      format: 'rgba8unorm',
      mipLevelCount: RAW_MIPMAP_MIP_LEVELS,
      usage: textureUsage,
      usageFlags: ['RENDER_ATTACHMENT', 'TEXTURE_BINDING', 'COPY_SRC', 'COPY_DST'],
      sourceLayout: 'top-down-physical-raw',
    },
    pipeline: { ...pipelineInfo },
    passes: passRecords,
    mip1: {
      width: 2,
      height: 2,
      order: RAW_MIPMAP_MIP1_ORDER,
      pixels: mip1Pixels,
      expected: RAW_MIPMAP_MIP1_EXPECTED,
      matches: mip1Matches,
      maxChannelDelta: maxPixelChannelDelta(mip1Pixels, RAW_MIPMAP_MIP1_EXPECTED),
    },
    mip2: {
      width: 1,
      height: 1,
      pixel: mip2Pixel,
      expected: RAW_MIPMAP_AVERAGE,
      matches: mip2Matches,
      maxChannelDelta: rgbaChannelDelta(mip2Pixel, RAW_MIPMAP_AVERAGE),
    },
    noMirror,
    readback: {
      bytesPerRow: RAW_MIPMAP_BYTES_PER_ROW,
      stagingBytes: RAW_MIPMAP_STAGING_BYTES,
      mapped: readbackMapped,
      bytes: readbackBytes,
    },
    validation,
    error,
  };
}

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
  let errorScopeResult: { readonly pushed: boolean; readonly popped: boolean; readonly error: string | null; readonly popError: string | null } = {
    pushed: false,
    popped: false,
    error: null,
    popError: null,
  };
  let cleanupInfo: Record<string, unknown> = {};
  let webgpuRuntime: SceneRuntime | null = null;
  let webgl2Runtime: SceneRuntime | null = null;
  let gl: WebGL2Context | null = null;
  let glDevice: WebGL2GraphicsDevice | null = null;
  let device: WebGPUDevice | null = null;

  const pixelResults: Record<string, unknown> = {};
  const screenshotInfo: Record<string, unknown> = {};
  const goldenInfo: Record<string, unknown> = {};
  const resultExtras: Record<string, unknown> = {};

  try {
    // ── Environment / globals ───────────────────────────────────────────────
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
      gpu !== undefined && typeof gpu.requestAdapter === 'function' && typeof gpu.getPreferredCanvasFormat === 'function',
      'navigator.gpu exposes requestAdapter / getPreferredCanvasFormat in a real browser',
      { navigatorGpu: true, methods: ['requestAdapter', 'getPreferredCanvasFormat'] },
      {
        navigatorGpu: gpu !== undefined,
        userAgent: navigatorRef?.userAgent ?? null,
        canvas: { id: 'game-canvas', width: canvas.width, height: canvas.height },
        webgl2Canvas: { id: 'webgl2-canvas', width: glCanvas.width, height: glCanvas.height },
      },
    );
    if (gpu === undefined) throw new Error('navigator.gpu is unavailable');

    // ── WebGPU adapter / device / canvas context ───────────────────────────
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
          ? { reason: typeof info['reason'] === 'string' ? info['reason'] : String(info['reason']), message: typeof info['message'] === 'string' ? info['message'] : '' }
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
    if (contextRaw === null || contextRaw === undefined) throw new Error('canvas.getContext("webgpu") returned null');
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

    const adapterRecord = {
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
    };
    resultExtras['adapter'] = adapterRecord;

    // ── WebGL2 reference device on the hidden canvas ───────────────────────
    phase = 'webgl2';
    const glRaw = glCanvas.getContext('webgl2', {
      antialias: false,
      alpha: true,
      preserveDrawingBuffer: true,
    });
    if (glRaw === null || glRaw === undefined) throw new Error('webgl2 context unavailable on hidden canvas');
    const glContext = glRaw as unknown as WebGL2Context;
    gl = glContext;
    if (glContext.isContextLost()) throw new Error('hidden WebGL2 context is lost');
    const glVersion = String(glContext.getParameter(0x1f02) ?? '');
    const glRenderer = String(glContext.getParameter(0x1f01) ?? '');
    glDevice = new WebGL2GraphicsDevice(glContext);
    const glDeviceInfo = snapshotGraphicsDevice(glDevice);
    glErrors.push(...drainGlErrors(glContext));
    const webgl2Record = {
      available: true,
      renderer: glRenderer,
      version: glVersion,
      contextLost: glContext.isContextLost(),
      canvas: { width: glCanvas.width, height: glCanvas.height, context: 'webgl2' },
      device: glDeviceInfo,
    };
    resultExtras['webgl2'] = webgl2Record;

    // ── Injected shader assets → SpriteBatchShader for both backends ────────
    phase = 'shaders';
    const bundle = requireRecord(__VENTO_SPRITE_SHADER__, '__VENTO_SPRITE_SHADER__');
    const bundleMeta = bundle['meta'];
    const rawFiles = requireRecord(bundle['files'], '__VENTO_SPRITE_SHADER__.files');
    const files: Record<string, string> = {};
    for (const [key, value] of Object.entries(rawFiles)) {
      if (typeof value === 'string') files[key] = value;
    }
    const wgslSource = __VENTO_SPRITE_WGSL__;
    if (typeof wgslSource !== 'string' || wgslSource.length === 0) {
      throw new Error('__VENTO_SPRITE_WGSL__ define is missing or empty');
    }
    const mipmapWgslSource = __VENTO_MIPMAP_BLIT_WGSL__;
    const mipmapWgslInfo = describeInjectedMipmapWgsl(mipmapWgslSource);
    const stages = loadNagaShaderMeta(bundleMeta);
    const vertexStages = stages.filter((stage) => stage.stage === 'vertex');
    const fragmentStages = stages.filter((stage) => stage.stage === 'fragment');
    if (vertexStages.length !== 1 || fragmentStages.length !== 1) {
      throw new Error('build-time shader meta must contain exactly one vertex and one fragment stage');
    }
    const vertexStage = vertexStages[0]!;
    const fragmentStage = fragmentStages[0]!;
    const glShader = spriteBatchShaderFromGenerated(bundleMeta, files);
    const wgslShader = spriteBatchShaderFromWgsl(wgslSource, {
      vertexBindings: vertexStage.bindings,
      fragmentBindings: fragmentStage.bindings,
      vertexEntryPoint: vertexStage.entryPoint,
      fragmentEntryPoint: fragmentStage.entryPoint,
    });
    const shaderInfo = {
      wgsl: {
        bytes: utf8ByteLength(wgslSource),
        charLength: wgslSource.length,
        hash: hashText(wgslSource),
        entryPoints: [vertexStage.entryPoint, fragmentStage.entryPoint],
        language: wgslShader.language ?? null,
        sharedVertexFragmentSource: wgslShader.vertexCode === wgslSource && wgslShader.fragmentCode === wgslSource,
        vertexBindings: {
          uniformBlocks: wgslShader.vertexBindings.uniformBlocks.length,
          textures: wgslShader.vertexBindings.textures.length,
        },
        fragmentBindings: {
          uniformBlocks: wgslShader.fragmentBindings.uniformBlocks.length,
          textures: wgslShader.fragmentBindings.textures.length,
        },
      },
      glsl: {
        vertexBytes: glShader.vertexCode.length,
        fragmentBytes: glShader.fragmentCode.length,
        language: glShader.language ?? null,
        vertexEntryPoint: glShader.vertexEntryPoint ?? null,
        fragmentEntryPoint: glShader.fragmentEntryPoint ?? null,
        vertexBindings: {
          uniformBlocks: glShader.vertexBindings.uniformBlocks.length,
          textures: glShader.vertexBindings.textures.length,
        },
        fragmentBindings: {
          uniformBlocks: glShader.fragmentBindings.uniformBlocks.length,
          textures: glShader.fragmentBindings.textures.length,
        },
        metaBytes: JSON.stringify(bundleMeta).length,
        metaFiles: stages.map((stage) => stage.file).sort(),
      },
      mipmapWgsl: mipmapWgslInfo,
    };
    resultExtras['shader'] = shaderInfo;
    pushCheck(
      'shader.injected-assets',
      'shader',
      shaderInfo.wgsl.bytes > 0 &&
        shaderInfo.wgsl.sharedVertexFragmentSource &&
        shaderInfo.wgsl.vertexBindings.uniformBlocks === 1 &&
        shaderInfo.wgsl.fragmentBindings.textures === 1 &&
        shaderInfo.glsl.vertexBytes > 0 &&
        shaderInfo.glsl.fragmentBytes > 0 &&
        shaderInfo.glsl.vertexBindings.uniformBlocks === 1 &&
        shaderInfo.glsl.fragmentBindings.textures === 1,
      'WGSL asset + build-time generated GLSL/meta injected at bundle time; bindings derived from generated meta',
      {
        wgslBytes: '> 0',
        wgslBindings: { vertexUniformBlocks: 1, fragmentTextures: 1 },
        glslBytes: '> 0',
        glslBindings: { vertexUniformBlocks: 1, fragmentTextures: 1 },
      },
      shaderInfo,
    );

    // ── Raw WebGPU mipmap-blit verification on the real GPUDevice ──────────
    // Executed before engine devices; checks are appended after the original 23 checks.
    phase = 'mipmap-blit-raw';
    const rawMipmap = await executeRawMipmapBlit(raw, mipmapWgslSource);
    resultExtras['mipmap'] = rawMipmap;

    // ── Engines / scenes ───────────────────────────────────────────────────
    phase = 'devices';
    const screenProvider: WebGPUScreenProvider = {
      width: WIDTH,
      height: HEIGHT,
      format: 'RGBA8',
      getCurrentTexture: () => gpuCanvasContext.getCurrentTexture() as unknown as WebGPUTexture,
    };
    device = new WebGPUDevice(raw as unknown as WebGPUDeviceLike, {
      screen: screenProvider,
      label: 'web-gpu-demo',
    });
    const webgpuDeviceInfo = snapshotGraphicsDevice(device);
    resultExtras['device'] = { webgpu: webgpuDeviceInfo, webgl2: glDeviceInfo };
    pushCheck(
      'env.webgpu-device',
      'environment',
      webgpuDeviceInfo['backend'] === 'webgpu' &&
        Array.isArray((webgpuDeviceInfo['caps'] as Record<string, unknown>)['shaderLanguage']) &&
        ((webgpuDeviceInfo['caps'] as { shaderLanguage?: unknown[] }).shaderLanguage ?? []).includes('wgsl'),
      'real WebGPU device passed through WebGPUDeviceLike boundary; caps.shaderLanguage includes wgsl',
      { backend: 'webgpu', shaderLanguageIncludes: 'wgsl', featureLevel: 'L0 or higher' },
      webgpuDeviceInfo,
    );
    pushCheck(
      'env.webgl2-device',
      'environment',
      glRenderer.length > 0 && glVersion.length > 0 && !glContext.isContextLost(),
      'hidden WebGL2 canvas creates WebGL2GraphicsDevice with real renderer/version strings',
      { renderer: 'non-empty', version: 'non-empty', contextLost: false },
      { renderer: glRenderer, version: glVersion, contextLost: glContext.isContextLost(), glErrorsAfterSetup: glErrors.slice() },
    );

    const uploads = buildTextureUploads();
    webgpuRuntime = createSceneRuntime('webgpu', device, wgslShader, device.getScreenRenderTarget(), uploads);
    webgl2Runtime = createSceneRuntime('webgl2', glDevice, glShader, glDevice.getScreenRenderTarget(), uploads);

    phase = 'render';
    webgpuRuntime.runFrame();
    webgl2Runtime.runFrame();
    glErrors.push(...drainGlErrors(gl));
    const webgpuFrame1 = webgpuRuntime.snapshot();
    const webgl2Frame1 = webgl2Runtime.snapshot();
    const frameStatsInfo = {
      webgpu: webgpuFrame1,
      webgl2: webgl2Frame1,
    };
    resultExtras['frames'] = frameStatsInfo;

    const statsMatch = (snapshot: BackendStatsSnapshot): boolean => {
      for (const name of ['scene-rt', 'sample-rt', 'screen']) {
        const actual = snapshot.passStats[name];
        const expected = EXPECTED_PASS_STATS[name];
        if (actual === undefined || expected === undefined) return false;
        if (
          actual.sprites !== expected.sprites ||
          actual.batches !== expected.batches ||
          actual.drawCalls !== expected.drawCalls ||
          actual.vertices !== expected.vertices ||
          actual.indices !== expected.indices
        ) {
          return false;
        }
      }
      const executed = snapshot.graphReport.executed;
      return (
        executed.length === 3 &&
        executed[0] === 'scene-rt' &&
        executed[1] === 'sample-rt' &&
        executed[2] === 'screen' &&
        snapshot.graphReport.skipped.length === 0 &&
        snapshot.graphReport.degradations.length === 0
      );
    };
    pushCheck(
      'scene.webgpu-graph-stats',
      'scene',
      statsMatch(webgpuFrame1),
      'WebGPU RenderGraph executes scene-rt → sample-rt → screen with expected SpriteBatch run/stats',
      { executed: ['scene-rt', 'sample-rt', 'screen'], passStats: EXPECTED_PASS_STATS },
      webgpuFrame1,
    );
    pushCheck(
      'scene.webgl2-graph-stats',
      'scene',
      statsMatch(webgl2Frame1),
      'WebGL2 reference uses the same RenderGraph passes / scene code path and stats',
      { executed: ['scene-rt', 'sample-rt', 'screen'], passStats: EXPECTED_PASS_STATS },
      webgl2Frame1,
    );

    // ── Readbacks ──────────────────────────────────────────────────────────
    phase = 'readback';
    const readPixelsText = (image: ReadPixelsResult): string => `${image.width}x${image.height}:${image.data.byteLength}:${hashRgbaImage(image)}`;
    let webgpuRtA: ReadPixelsResult | null = null;
    let webgpuRtB: ReadPixelsResult | null = null;
    let webgpuReadbackError: string | null = null;
    try {
      webgpuRtA = await device.readPixelsAsync(webgpuRuntime.rtA.id);
      webgpuRtB = await device.readPixelsAsync(webgpuRuntime.rtB.id);
    } catch (error) {
      webgpuReadbackError = errorMessage(error);
    }
    const webgl2RtA = glDevice.readPixels(webgl2Runtime.rtA.id);
    const webgl2RtB = glDevice.readPixels(webgl2Runtime.rtB.id);
    let webgl2Screen: ReadPixelsResult | null = null;
    let webgl2ScreenError: string | null = null;
    try {
      webgl2Screen = glDevice.readPixels(glDevice.getScreenRenderTarget().id);
    } catch (error) {
      webgl2ScreenError = errorMessage(error);
    }
    const readbackInfo = {
      webgpu: {
        rtA: webgpuRtA === null ? null : { width: webgpuRtA.width, height: webgpuRtA.height, bytes: webgpuRtA.data.byteLength, hash: hashRgbaImage(webgpuRtA) },
        rtB: webgpuRtB === null ? null : { width: webgpuRtB.width, height: webgpuRtB.height, bytes: webgpuRtB.data.byteLength, hash: hashRgbaImage(webgpuRtB) },
        error: webgpuReadbackError,
        api: 'readPixelsAsync',
      },
      webgl2: {
        rtA: { width: webgl2RtA.width, height: webgl2RtA.height, bytes: webgl2RtA.data.byteLength, hash: hashRgbaImage(webgl2RtA) },
        rtB: { width: webgl2RtB.width, height: webgl2RtB.height, bytes: webgl2RtB.data.byteLength, hash: hashRgbaImage(webgl2RtB) },
        screen: webgl2Screen === null ? null : { width: webgl2Screen.width, height: webgl2Screen.height, bytes: webgl2Screen.data.byteLength, hash: hashRgbaImage(webgl2Screen) },
        screenError: webgl2ScreenError,
        api: 'readPixels',
      },
    };
    resultExtras['readback'] = readbackInfo;
    const expectedBytes = WIDTH * HEIGHT * 4;
    pushCheck(
      'readback.webgpu-async',
      'readback',
      webgpuRtA !== null &&
        webgpuRtB !== null &&
        webgpuRtA.width === WIDTH &&
        webgpuRtA.height === HEIGHT &&
        webgpuRtB.width === WIDTH &&
        webgpuRtB.height === HEIGHT &&
        webgpuRtA.data.byteLength === expectedBytes &&
        webgpuRtB.data.byteLength === expectedBytes,
      'WebGPU readPixelsAsync(offscreen RGBA8 targets) returns 320x180 top-down RGBA8 images',
      { width: WIDTH, height: HEIGHT, bytes: expectedBytes, api: 'readPixelsAsync' },
      { ...readbackInfo.webgpu, readPixelsText: webgpuRtA && webgpuRtB ? [readPixelsText(webgpuRtA), readPixelsText(webgpuRtB)] : null },
    );
    pushCheck(
      'readback.webgl2-sync',
      'readback',
      webgl2RtA.width === WIDTH &&
        webgl2RtA.height === HEIGHT &&
        webgl2RtB.width === WIDTH &&
        webgl2RtB.height === HEIGHT &&
        webgl2RtA.data.byteLength === expectedBytes &&
        webgl2RtB.data.byteLength === expectedBytes,
      'WebGL2 readPixels(offscreen RGBA8 targets) returns 320x180 top-down RGBA8 images',
      { width: WIDTH, height: HEIGHT, bytes: expectedBytes, api: 'readPixels' },
      { ...readbackInfo.webgl2, readPixelsText: [readPixelsText(webgl2RtA), readPixelsText(webgl2RtB)] },
    );

    // ── PNG screenshot via captureScreenshotAsync (offscreen rtB) ─────────
    phase = 'screenshot';
    let png: Uint8Array | null = null;
    let pngError: string | null = null;
    try {
      png = await captureScreenshotAsync(device, { target: webgpuRuntime.rtB.id, format: 'png' });
    } catch (error) {
      pngError = errorMessage(error);
    }
    let pngDecode: { readonly passed: boolean; readonly mismatchPixels: number; readonly maxChannelDelta: number | null; readonly decoded: boolean; readonly error?: string } = {
      passed: false,
      mismatchPixels: 0,
      maxChannelDelta: null,
      decoded: false,
    };
    let pngHeader = { signatureOk: false, width: 0, height: 0, bitDepth: 0, colorType: 0 };
    if (png !== null) {
      pngHeader = parsePngHeader(png);
      try {
        const decoded = await decodePngPixels(png, WIDTH, HEIGHT);
        if (decoded !== null && webgpuRtB !== null) {
          const comparison = compareRgbaImages({ width: WIDTH, height: HEIGHT, data: decoded }, webgpuRtB, { tolerance: 0 });
          pngDecode = {
            passed: comparison.passed,
            mismatchPixels: comparison.mismatchPixels,
            maxChannelDelta: comparison.maxChannelDelta,
            decoded: true,
          };
        }
      } catch (error) {
        pngDecode = { passed: false, mismatchPixels: 0, maxChannelDelta: null, decoded: false, error: errorMessage(error) };
      }
    }
    Object.assign(screenshotInfo, {
      source: 'webgpu-offscreen-rtB',
      bytes: png === null ? 0 : png.byteLength,
      width: pngHeader.width,
      height: pngHeader.height,
      pngSignatureOk: pngHeader.signatureOk,
      bitDepth: pngHeader.bitDepth,
      colorType: pngHeader.colorType,
      decodedPixelsMatch: pngDecode.passed,
      decodedMismatchPixels: pngDecode.mismatchPixels,
      decodedMaxChannelDelta: pngDecode.maxChannelDelta,
      ...(pngError === null ? {} : { error: pngError }),
      ...(pngDecode.error === undefined ? {} : { decodeError: pngDecode.error }),
    });
    pushCheck(
      'screenshot.webgpu-png',
      'screenshot',
      png !== null &&
        png.byteLength > 0 &&
        pngHeader.signatureOk &&
        pngHeader.width === WIDTH &&
        pngHeader.height === HEIGHT &&
        pngHeader.bitDepth === 8 &&
        pngHeader.colorType === 6 &&
        pngDecode.decoded &&
        pngDecode.passed &&
        pngDecode.mismatchPixels === 0,
      'captureScreenshotAsync(device, { target: rtB, format: "png" }) produces PNG (320x180 RGBA8) whose decoded pixels equal readPixelsAsync(rtB)',
      { bytes: '> 0', width: WIDTH, height: HEIGHT, bitDepth: 8, colorType: 6, decodedPixelsMatch: true, mismatchPixels: 0 },
      screenshotInfo,
    );

    // ── Screen readback timing probe + frame 2 re-present + canvas capture ─
    phase = 'screen';
    const screenProbe = await probeScreenReadback(device, webgpuRuntime, webgpuRtA);
    // Re-render the graph so the canvas presents a fresh, deterministic frame after the probe.
    webgpuRuntime.runFrame();
    glErrors.push(...drainGlErrors(gl));
    await waitMs(80);
    let canvasToDataUrlInfo: Record<string, unknown> = { attempted: false };
    let canvasPng: Uint8Array | null = null;
    try {
      if (typeof canvas.toDataURL !== 'function') throw new Error('canvas.toDataURL unavailable');
      const dataUrl = canvas.toDataURL('image/png');
      canvasPng = parseDataUrlPng(dataUrl);
      const header = parsePngHeader(canvasPng);
      const decoded = await decodePngPixels(canvasPng, WIDTH, HEIGHT);
      let comparisonInfo: Record<string, unknown> = { decoded: decoded !== null };
      if (decoded !== null && webgpuRtA !== null) {
        const comparison = summarizeComparison({ width: WIDTH, height: HEIGHT, data: decoded }, webgpuRtA);
        comparisonInfo = { decoded: true, ...comparison };
      } else if (decoded !== null) {
        const hashes = hashRgbaImage({ width: WIDTH, height: HEIGHT, data: decoded });
        comparisonInfo = { decoded: true, hash: hashes };
      }
      canvasToDataUrlInfo = {
        attempted: true,
        ok: true,
        bytes: canvasPng.byteLength,
        width: header.width,
        height: header.height,
        pngSignatureOk: header.signatureOk,
        bitDepth: header.bitDepth,
        colorType: header.colorType,
        ...comparisonInfo,
      };
    } catch (error) {
      canvasToDataUrlInfo = { attempted: true, ok: false, error: errorMessage(error) };
    }
    Object.assign(screenshotInfo, { canvasToDataURL: canvasToDataUrlInfo });
    pushCheck(
      'screenshot.canvas-presentation',
      'screenshot',
      canvasToDataUrlInfo['attempted'] === true &&
        canvasToDataUrlInfo['ok'] === true &&
        canvasToDataUrlInfo['pngSignatureOk'] === true &&
        canvasToDataUrlInfo['width'] === WIDTH &&
        canvasToDataUrlInfo['height'] === HEIGHT &&
        typeof canvasToDataUrlInfo['passed'] === 'boolean' &&
        canvasToDataUrlInfo['passed'] === true &&
        canvasToDataUrlInfo['mismatchPixels'] === 0,
      'after the screen pass presents, canvas.toDataURL("image/png") decodes to the same pixels as readPixelsAsync(rtA/rtB)',
      { pngSignatureOk: true, width: WIDTH, height: HEIGHT, decodedPixelsMatch: true, mismatchPixels: 0 },
      canvasToDataUrlInfo,
    );

    // ── Pixel samples ──────────────────────────────────────────────────────
    phase = 'pixels';
    const webgpuSamples = webgpuRtA === null ? null : evaluateSamples(webgpuRtA);
    const webgl2Samples = evaluateSamples(webgl2RtA);
    pixelResults['samples'] = {
      webgpu: webgpuSamples,
      webgl2: webgl2Samples,
      tolerance: SAMPLE_TOLERANCE,
    };
    pushCheck(
      'pixels.webgpu-samples',
      'pixels',
      webgpuSamples !== null && webgpuSamples.passed,
      'WebGPU offscreen RT A named pixels match expected background / quadrant / tint / rotation / uvRect / alpha blend values (±1)',
      { background: BACKGROUND, s1: [BLUE, RED, GREEN, WHITE], s2Tint: [TINT_GREEN, TINT_WHITE], s4Rotated: [GREEN, BLUE, WHITE, RED], s7Alpha: ALPHA_YELLOW_OVER_BACKGROUND, tolerance: SAMPLE_TOLERANCE },
      webgpuSamples,
    );
    pushCheck(
      'pixels.webgl2-samples',
      'pixels',
      webgl2Samples.passed,
      'WebGL2 reference named pixels match the same expected values (±1)',
      { expected: webgl2Samples.expected, tolerance: SAMPLE_TOLERANCE },
      webgl2Samples,
    );

    // ── Golden comparisons (WebGPU vs WebGL2 + within-backend RT identity) ─
    phase = 'golden';
    const rtAComparison = webgpuRtA !== null ? summarizeComparison(webgpuRtA, webgl2RtA) : null;
    const rtBComparison = webgpuRtB !== null ? summarizeComparison(webgpuRtB, webgl2RtB) : null;
    const webgpuRtIdentity = webgpuRtA !== null && webgpuRtB !== null ? summarizeComparison(webgpuRtA, webgpuRtB) : null;
    const webgl2RtIdentity = summarizeComparison(webgl2RtA, webgl2RtB);
    const comparisons: Record<string, unknown> = {
      'rt-a-scene.webgpu-vs-webgl2': rtAComparison,
      'rt-b-sampled.webgpu-vs-webgl2': rtBComparison,
      'rt-a-vs-rt-b.webgpu': webgpuRtIdentity,
      'rt-a-vs-rt-b.webgl2': webgl2RtIdentity,
    };
    const maxChannelDelta = Math.max(
      rtAComparison?.maxChannelDelta ?? 0,
      rtBComparison?.maxChannelDelta ?? 0,
      webgpuRtIdentity?.maxChannelDelta ?? 0,
      webgl2RtIdentity.maxChannelDelta ?? 0,
    );
    const mismatchPixels = (rtAComparison?.mismatchPixels ?? 0) + (rtBComparison?.mismatchPixels ?? 0);
    const dimensionsMatch =
      rtAComparison?.dimensionsMatch === true &&
      rtBComparison?.dimensionsMatch === true &&
      webgpuRtIdentity?.dimensionsMatch === true &&
      webgl2RtIdentity.dimensionsMatch === true;
    const goldenPassed =
      rtAComparison?.passed === true &&
      rtBComparison?.passed === true &&
      webgpuRtIdentity?.passed === true &&
      webgl2RtIdentity.passed === true;
    const hashes = {
      webgpu: {
        rtA: webgpuRtA === null ? null : hashRgbaImage(webgpuRtA),
        rtB: webgpuRtB === null ? null : hashRgbaImage(webgpuRtB),
      },
      webgl2: {
        rtA: hashRgbaImage(webgl2RtA),
        rtB: hashRgbaImage(webgl2RtB),
      },
      rtAEqual: rtAComparison?.hashesMatch === true,
      rtBEqual: rtBComparison?.hashesMatch === true,
      webgpuRtIdentity: webgpuRtIdentity?.hashesMatch === true,
      webgl2RtIdentity: webgl2RtIdentity.hashesMatch === true,
    };
    Object.assign(goldenInfo, {
      tolerance: GOLDEN_TOLERANCE,
      passed: goldenPassed,
      dimensionsMatch,
      mismatchPixels,
      maxChannelDelta,
      comparisons,
      hashes,
      scenarios: {
        uploadedTextureSampling: {
          passed: rtAComparison?.passed === true && webgpuSamples?.passed === true && webgl2Samples.passed,
          detail: 'same writeTexture data + Sprite uvRect / rotation / tint rendered via WGSL vs generated GLSL',
          comparison: 'rt-a-scene.webgpu-vs-webgl2',
        },
        renderTargetColorSampling: {
          passed:
            rtBComparison?.passed === true &&
            webgpuRtIdentity?.passed === true &&
            webgl2RtIdentity.passed,
          detail: 'pass 2 samples pass 1 colorTexture 1:1; rtB equals rtA within each backend and across backends',
          comparison: 'rt-b-sampled.webgpu-vs-webgl2',
        },
        finalOffscreen: {
          passed: goldenPassed,
          detail: 'offscreen RGBA8 targets rtA / rtB are pixel-identical across WebGPU and WebGL2',
          comparison: 'rt-a-scene.webgpu-vs-webgl2 + rt-b-sampled.webgpu-vs-webgl2',
        },
      },
    });
    resultExtras['golden'] = goldenInfo;
    pushCheck(
      'golden.rt-scene-webgpu-vs-webgl2',
      'golden',
      rtAComparison?.passed === true,
      'compareRgbaImages(webgpu rtA, webgl2 rtA) at tolerance 0: clear + all sprites (uploaded textures, tint, rotation, uvRect, alpha)',
      { passed: true, dimensionsMatch: true, mismatchPixels: 0, maxChannelDelta: 0, tolerance: GOLDEN_TOLERANCE },
      rtAComparison,
    );
    pushCheck(
      'golden.rt-sampled-webgpu-vs-webgl2',
      'golden',
      rtBComparison?.passed === true,
      'compareRgbaImages(webgpu rtB, webgl2 rtB) at tolerance 0: multi-pass RenderTarget colorTexture sampling',
      { passed: true, dimensionsMatch: true, mismatchPixels: 0, maxChannelDelta: 0, tolerance: GOLDEN_TOLERANCE },
      rtBComparison,
    );
    pushCheck(
      'golden.rt-sampling-identity',
      'golden',
      webgpuRtIdentity?.passed === true && webgl2RtIdentity.passed,
      'rtB (full-screen sample of rtA.colorTexture) equals rtA within both WebGPU and WebGL2',
      { webgpu: { passed: true, mismatchPixels: 0, maxChannelDelta: 0 }, webgl2: { passed: true, mismatchPixels: 0, maxChannelDelta: 0 } },
      { webgpu: webgpuRtIdentity, webgl2: webgl2RtIdentity },
    );
    pushCheck(
      'golden.hashes',
      'golden',
      goldenPassed && hashes.rtAEqual && hashes.rtBEqual && hashes.webgpuRtIdentity && hashes.webgl2RtIdentity,
      'hashRgbaImage hashes match for cross-backend rtA/rtB and within-backend rtA/rtB',
      { rtAEqual: true, rtBEqual: true, webgpuRtIdentity: true, webgl2RtIdentity: true },
      hashes,
    );

    // ── Screen readback probe observations ────────────────────────────────
    pixelResults['screenReadbackProbe'] = screenProbe;
    pushCheck(
      'readback.screen-probe',
      'readback',
      screenProbe.attempted &&
        screenProbe.beforePresent !== null &&
        screenProbe.afterPresent !== null &&
        (screenProbe.beforePresent.attempted || screenProbe.afterPresent.attempted),
      'observation: readPixelsAsync(screen) after submit/before present; after present is recorded as skipped so the browser-owned swapchain texture is never touched; offscreen + canvas capture are authoritative',
      { attempted: true, beforePresentRecorded: true, afterPresentRecorded: true, afterPresentReadback: 'skipped', offscreenAuthoritative: true },
      screenProbe,
    );
    if (webgl2Screen !== null && webgpuRtA !== null) {
      const webgl2ScreenVsRtA = summarizeComparison(webgl2Screen, webgl2RtA);
      pixelResults['webgl2ScreenVsRtA'] = webgl2ScreenVsRtA;
      pushCheck(
        'pixels.webgl2-screen-vs-offscreen',
        'pixels',
        webgl2ScreenVsRtA.passed,
        'WebGL2 screen target (hidden canvas) readPixels equals its rtA (screen pass samples rtB)',
        { passed: true, mismatchPixels: 0, maxChannelDelta: 0 },
        webgl2ScreenVsRtA,
      );
    }

    // ── 3D / builtin 真实双后端像素验收（ADR-0038） ───────────────────────
    phase = 'advanced';
    const advanced = await runAdvancedSuites(device, glDevice, {
      meshLit: __VENTO_MESH_LIT_SHADER__,
      meshLitShaderText: __VENTO_MESH_LIT_WGSL__,
      builtin: __VENTO_BUILTIN_SHADER__,
      builtinWgsl: __VENTO_BUILTIN_PROBE_WGSL__,
    });
    resultExtras['advanced'] = advanced.info;
    for (const check of advanced.checks) {
      pushCheck(check.id, check.group, check.pass, check.detail, check.expected, check.actual);
    }
    glErrors.push(...drainGlErrors(gl));

    // ── Cleanup (explicit release) ────────────────────────────────────────
    phase = 'cleanup';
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
    attemptDestroy('webgpu.batch.dispose', () => webgpuRuntime!.batch.dispose());
    attemptDestroy('webgl2.batch.dispose', () => webgl2Runtime!.batch.dispose());
    attemptDestroy('webgpu.textureA.destroy', () => device!.destroy(webgpuRuntime!.textures.A));
    attemptDestroy('webgpu.textureB.destroy', () => device!.destroy(webgpuRuntime!.textures.B));
    attemptDestroy('webgpu.rtA.destroy', () => webgpuRuntime!.rtA.destroy());
    attemptDestroy('webgpu.rtB.destroy', () => webgpuRuntime!.rtB.destroy());
    attemptDestroy('webgpu.screenTarget.destroy', () => device!.getScreenRenderTarget().destroy());
    attemptDestroy('webgl2.textureA.destroy', () => glDevice!.destroy(webgl2Runtime!.textures.A));
    attemptDestroy('webgl2.textureB.destroy', () => glDevice!.destroy(webgl2Runtime!.textures.B));
    attemptDestroy('webgl2.rtA.destroy', () => webgl2Runtime!.rtA.destroy());
    attemptDestroy('webgl2.rtB.destroy', () => webgl2Runtime!.rtB.destroy());
    attemptDestroy('webgl2.screenTarget.destroy', () => glDevice!.getScreenRenderTarget().destroy());
    glErrors.push(...drainGlErrors(gl));

    // Pop the validation error scope before destroying the raw device.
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
    deviceLostAfterCleanup = deviceLost;
    raw.destroy?.();
    canvasContext?.unconfigure?.();

    const webgpuBatchDisposed = webgpuRuntime.batch.getStats().disposed;
    const webgl2BatchDisposed = webgl2Runtime.batch.getStats().disposed;
    const webgpuBatchTotals = webgpuRuntime.batch.getStats();
    const webgl2BatchTotals = webgl2Runtime.batch.getStats();
    cleanupInfo = {
      destroyErrors: cleanupErrors,
      destroyedCount,
      webgpuBatchDisposed,
      webgl2BatchDisposed,
      webgpuBatchTotals,
      webgl2BatchTotals,
      rawDeviceDestroyed: typeof raw.destroy === 'function',
      canvasUnconfigured: typeof canvasContext?.unconfigure === 'function',
    };
    resultExtras['batchTotals'] = { webgpu: webgpuBatchTotals, webgl2: webgl2BatchTotals };
    pushCheck(
      'cleanup.resources',
      'cleanup',
      cleanupErrors.length === 0 &&
        destroyedCount > 0 &&
        webgpuBatchDisposed &&
        webgl2BatchDisposed &&
        glErrors.length === 0 &&
        webgpuRuntime.batch.getStats().pending === 0 &&
        webgl2Runtime.batch.getStats().pending === 0,
      'explicit release: both SpriteBatches, textures, offscreen targets, screen targets, raw device destroy + canvas unconfigure; no GL errors',
      { destroyErrors: [], destroyedCount: '> 0', webgpuBatchDisposed: true, webgl2BatchDisposed: true, glErrors: [] },
      cleanupInfo,
    );

    // ── Diagnostics ───────────────────────────────────────────────────────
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
      errorScopeResult.pushed && errorScopeResult.popped && errorScopeResult.error === null && errorScopeResult.popError === null,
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
      'gl.getError() drained empty after WebGL2 setup, frame and cleanup',
      { total: 0, errors: [] },
      { total: glErrors.length, errors: glErrors.slice(0, 32) },
    );

    const mipmapPipelineOk =
      rawMipmap.pipeline.shaderModule &&
      rawMipmap.pipeline.bindGroupLayout &&
      rawMipmap.pipeline.pipelineLayout &&
      rawMipmap.pipeline.sampler &&
      rawMipmap.pipeline.renderPipeline &&
      rawMipmap.pipeline.texture &&
      rawMipmap.pipeline.bindGroups === 2 &&
      rawMipmap.pipeline.renderPasses === 2 &&
      rawMipmap.pipeline.commandBuffersSubmitted === 2;
    const mipmapRawOk =
      rawMipmap.error === null &&
      rawMipmap.validation.pushed &&
      rawMipmap.validation.popped &&
      rawMipmap.validation.error === null &&
      rawMipmap.validation.popError === null &&
      mipmapPipelineOk &&
      rawMipmap.readback.mapped &&
      rawMipmap.readback.bytes === RAW_MIPMAP_STAGING_BYTES &&
      rawMipmap.passes.length === 2;

    pushCheck(
      'shader.mipmap-blit-injected-asset',
      'shader',
      rawMipmap.wgsl.injected &&
        rawMipmap.wgsl.bytes > 0 &&
        rawMipmap.wgsl.hash.length > 0 &&
        rawMipmap.wgsl.hasVertexEntryPoint &&
        rawMipmap.wgsl.hasFragmentEntryPoint,
      'mipmap-blit WGSL injected at bundle time via __VENTO_MIPMAP_BLIT_WGSL__ from assets/shaders/mipmap-blit.wgsl; bytes and FNV-1a hash recorded; driver cross-checks asset hash',
      {
        define: '__VENTO_MIPMAP_BLIT_WGSL__',
        source: 'assets/shaders/mipmap-blit.wgsl',
        injected: true,
        bytes: '> 0',
        hash: 'non-empty',
        entryPointsPresent: ['vs_main', 'fs_main'],
      },
      rawMipmap.wgsl,
    );
    pushCheck(
      'mipmap-blit.raw-real-webgpu',
      'mipmap',
      mipmapRawOk,
      'raw WebGPUDevice on real GPU creates mipmap blit shader/layout/sampler/pipeline, 4x4 RGBA8 3-mip texture, 2 render passes in one submit + copy readback, inner validation scope clean',
      {
        error: null,
        validation: { pushed: true, popped: true, error: null, popError: null },
        pipeline: {
          shaderModule: true,
          bindGroupLayout: true,
          pipelineLayout: true,
          sampler: true,
          renderPipeline: true,
          texture: true,
          bindGroups: 2,
          renderPasses: 2,
          commandBuffersSubmitted: 2,
        },
        readback: { mapped: true, bytes: RAW_MIPMAP_STAGING_BYTES, bytesPerRow: RAW_MIPMAP_BYTES_PER_ROW },
      },
      {
        error: rawMipmap.error,
        validation: rawMipmap.validation,
        pipeline: rawMipmap.pipeline,
        passes: rawMipmap.passes,
        readback: rawMipmap.readback,
      },
    );
    pushCheck(
      'mipmap-blit.mip-pixels',
      'mipmap',
      rawMipmap.error === null &&
        rawMipmap.noMirror &&
        rawMipmap.mip1.matches &&
        rawMipmap.mip2.matches,
      'mip1 2x2 pixels equal the four top-down quadrant colors (not mirrored); mip2 1x1 equals the exact quadrant average; tolerance 1 on 8-bit channels',
      {
        mip1Order: [...RAW_MIPMAP_MIP1_ORDER],
        mip1Expected: RAW_MIPMAP_MIP1_EXPECTED,
        mip2Expected: RAW_MIPMAP_AVERAGE,
        tolerance: RAW_MIPMAP_TOLERANCE,
        noMirror: true,
        sourceLayout: 'top-down-physical-raw',
      },
      {
        mip1: rawMipmap.mip1,
        mip2: rawMipmap.mip2,
        noMirror: rawMipmap.noMirror,
        error: rawMipmap.error,
      },
    );

    resultExtras['cleanup'] = cleanupInfo;
    resultExtras['diagnostics'] = {
      uncapturedErrors,
      errorScope: errorScopeResult,
      deviceLostBeforeCleanup: deviceLost,
      deviceLostBeforeRawDestroy: deviceLostAfterCleanup,
      glErrors,
      screenReadbackProbe: screenProbe,
      cleanup: cleanupInfo,
    };
    resultExtras['canvas'] = { width: canvas.width, height: canvas.height };
    resultExtras['screenshot'] = screenshotInfo;
  } catch (error) {
    const message = errorMessage(error);
    if (fatalError === null) fatalError = message;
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
    pixels: {
      ...pixelResults,
      hashes: (goldenInfo['hashes'] as unknown) ?? null,
    },
    golden: goldenInfo,
    screenshot: screenshotInfo,
  };
  return result;
}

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
  finalize(): Promise<Record<string, unknown>>;
  getResult(): Record<string, unknown> | null;
}

const api: DemoApi = {
  getState(): Record<string, unknown> {
    return {
      ready: finalResult !== null,
      phase,
      error: fatalError,
      resultAvailable: finalResult !== null,
      ok: finalResult === null ? null : finalResult['ok'] === true,
    };
  },
  run(): Promise<Record<string, unknown>> {
    if (finalPromise === null) return bootstrap().then(() => finalResult ?? { ok: false, error: 'no result' });
    return finalPromise;
  },
  finalize(): Promise<Record<string, unknown>> {
    if (finalPromise === null) return Promise.resolve(finalResult ?? { ok: false, error: 'no result' });
    return finalPromise;
  },
  getResult(): Record<string, unknown> | null {
    return finalResult;
  },
};

(globalThis as unknown as BrowserGlobalScope).__VENTO_WEB_GPU_DEMO__ = api;

void bootstrap().catch((error: unknown) => {
  const message = errorMessage(error);
  fatalError = message;
  phase = 'failed';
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
    pixels: {},
    golden: {},
    screenshot: {},
    diagnostics: { uncapturedErrors: [], errorScope: null, deviceLostBeforeCleanup: null, glErrors: [], cleanup: null },
  };
  setResult(failure);
  console.error(`[web-gpu-demo] fatal: ${message}`);
});
