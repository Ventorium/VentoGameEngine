/**
 * VentoGame Web 2D Demo — browser entry (bundled by tools/spikes/web-2d-demo/run.ts).
 *
 * Integration path (P1 slice):
 *   BrowserPlatform (real browser globals: window / document / navigator / localStorage / fetch)
 *     → getScreenCanvas() (#game-canvas, cached) + createGraphicsContext('webgl2') raw adapter
 *     → WebGL2GraphicsDevice (+ generated sprite-batch GLSL via build-time define)
 *     → OrthographicCamera2D + SpriteBatch + RenderGraph pass
 *     → Engine + EngineRenderer (render callback per tick / step)
 *     → InputState + bindPlatformInput (real DOM pointer / keyboard events from BrowserPlatform)
 *     → device.readPixels + captureScreenshot PNG
 *
 * This file is the browser glue layer (example, not part of packages/**): it is allowed to touch
 * browser globals through structural types on `globalThis`, but never hand-writes GLSL. The
 * generated shader bundle is injected at bundle time via `__VENTO_SPRITE_SHADER__`.
 */

import { Engine, type EngineRenderer } from '@ventogame/engine';
import { InputState, bindPlatformInput } from '@ventogame/input';
import { BrowserPlatform, type CanvasLike } from '@ventogame/platform';
import {
  captureScreenshot,
  RenderGraph,
  WebGL2GraphicsDevice,
  type ReadPixelsResult,
  type RenderGraphReport,
  type ResourceHandle,
  type RenderPass,
  type RenderTarget,
  type TextureHandle,
  type WebGL2Context,
} from '@ventogame/graphics';
import {
  OrthographicCamera2D,
  SpriteBatch,
  spriteBatchShaderFromGenerated,
  type SpriteBatchShader,
  type SpriteBatchStats,
  type SpriteBatchTotals,
} from '@ventogame/renderer-2d';

// ── Build-time injected generated shader (no hand-written GLSL in this file) ──

interface SpriteShaderBundleLike {
  readonly meta: unknown;
  readonly files: Readonly<Record<string, string>>;
}

declare const __VENTO_SPRITE_SHADER__: SpriteShaderBundleLike;

// ── Structural browser types (tsconfig lib is ES2022 without DOM) ─────────────

interface CanvasStyleLike {
  width?: string;
  height?: string;
  display?: string;
}

interface CanvasRectLike {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

interface CanvasElementLike extends CanvasLike {
  style?: CanvasStyleLike;
  getBoundingClientRect?(): CanvasRectLike;
  addEventListener?(type: string, listener: (event: unknown) => void): void;
  removeEventListener?(type: string, listener: (event: unknown) => void): void;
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

interface ImageBitmapLike {
  close?(): void;
  readonly width?: number;
  readonly height?: number;
}

interface GlobalBrowserScope {
  readonly OffscreenCanvas?: new (width: number, height: number) => OffscreenCanvasLike;
  readonly Blob?: new (parts: readonly unknown[], options?: { readonly type?: string }) => unknown;
  readonly createImageBitmap?: (source: unknown) => Promise<ImageBitmapLike>;
  readonly document?: { createElement?(tagName: string): unknown };
  __VENTO_WEB_2D_DEMO__?: unknown;
  __VENTO_WEB_2D_DEMO_RESULT__?: unknown;
}

// ── Result / state types ─────────────────────────────────────────────────────

type Rgba = readonly [number, number, number, number];
type FloatRgba = readonly [number, number, number, number];

interface DemoCheckResult {
  readonly name: string;
  readonly pass: boolean;
  readonly expected: unknown;
  readonly actual: unknown;
  readonly detail?: string;
}

interface DemoBrowserPlatformInfo {
  readonly type: string;
  readonly canvasCached: boolean;
  readonly canvasWidth: number;
  readonly canvasHeight: number;
  readonly cssWidth: number | null;
  readonly cssHeight: number | null;
  readonly contextKind: string;
  readonly inputCapabilities: Readonly<Record<string, boolean>>;
}

interface DemoInputSnapshot {
  readonly keyDown: boolean;
  readonly wasPressed: boolean;
  readonly wasReleased: boolean;
  readonly keys: Readonly<Record<string, { readonly down: boolean; readonly pressed: boolean; readonly released: boolean }>>;
  readonly pressedKeys: readonly string[];
  readonly pointerDown: boolean;
  readonly wasPointerPressed: boolean;
  readonly wasPointerReleased: boolean;
  readonly pointerPos: { readonly x: number; readonly y: number };
  readonly pointer: unknown;
  readonly eventCount: number;
}

interface DemoScreenshotInfo {
  readonly bytes: number;
  readonly width: number | null;
  readonly height: number | null;
  readonly pngSignatureOk: boolean;
  readonly bitDepth: number | null;
  readonly colorType: number | null;
  readonly decodedPixelsMatch: boolean | null;
  readonly decodedMismatchPixels: number | null;
}

interface DemoEngineInfo {
  readonly state: string;
  readonly loopFrames: number;
  readonly engineTicks: number;
  readonly framesRendered: number;
  readonly passExecutions: number;
  readonly lastExecuted: readonly string[];
}

interface DemoPageResult {
  readonly ok: boolean;
  readonly checks: readonly DemoCheckResult[];
  readonly glRenderer: string | null;
  readonly glVersion: string | null;
  readonly error?: string;
  readonly pixelResults?: Readonly<Record<string, unknown>>;
  readonly browserPlatform?: DemoBrowserPlatformInfo;
  readonly engine?: DemoEngineInfo;
  readonly renderStats?: SpriteBatchStats | null;
  readonly batchTotals?: SpriteBatchTotals;
  readonly input?: {
    readonly delivery: string;
    readonly final: DemoInputSnapshot;
  };
  readonly screenshot?: DemoScreenshotInfo;
  readonly shader?: {
    readonly vertexBytes: number;
    readonly fragmentBytes: number;
    readonly vertexEntryPoint: string | null;
    readonly fragmentEntryPoint: string | null;
    readonly vertexUniformBlocks: number;
    readonly fragmentTextures: number;
  };
}

interface DemoStateSnapshot {
  readonly ready: boolean;
  readonly error: string | null;
  readonly glRenderer: string | null;
  readonly glVersion: string | null;
  readonly engineState: string;
  readonly frames: number;
  readonly framesRendered: number;
  readonly engineTicks: number;
  readonly passExecutions: number;
  readonly lastGraphExecuted: readonly string[];
  readonly lastRenderStats: SpriteBatchStats | null;
  readonly batchTotals: SpriteBatchTotals | null;
  readonly camera: { readonly x: number; readonly y: number; readonly zoom: number; readonly rotation: number };
  readonly input: DemoInputSnapshot;
  readonly browserPlatform: DemoBrowserPlatformInfo;
  readonly screenshotBytes: number | null;
}

interface DemoTestApi {
  getState(): DemoStateSnapshot;
  getCanvasRect(): CanvasRectLike | null;
  pause(): void;
  resume(): void;
  step(count?: number): void;
  baselineCamera(): void;
  verifyKeyDown(code: string): void;
  verifyKeyHeldAfterStep(code: string): void;
  verifyKeyUp(code: string): void;
  verifyKeyUpCleared(code: string): void;
  verifyCameraAfterStep(dx: number, dy: number): void;
  baselinePointer(): void;
  verifyPointerDown(clientX: number, clientY: number): void;
  verifyPointerAfterDownStep(): void;
  verifyPointerMove(clientX: number, clientY: number): void;
  verifyPointerUp(clientX: number, clientY: number): void;
  verifyPointerAfterUpStep(): void;
  setInputDelivery(delivery: string): void;
  finalize(): Promise<DemoPageResult>;
}

// ── Scene constants ──────────────────────────────────────────────────────────

const WIDTH = 320;
const HEIGHT = 180;
const CAMERA_STEP = 8;
const CLEAR_COLOR: readonly [number, number, number, number] = [0.2, 0.4, 0.6, 1];
const BACKGROUND: Rgba = [51, 102, 153, 255];
const TOLERANCE = 1;

const BLUE: Rgba = [0, 0, 255, 255];
const RED: Rgba = [255, 0, 0, 255];
const GREEN: Rgba = [0, 255, 0, 255];
const WHITE: Rgba = [255, 255, 255, 255];
const YELLOW: Rgba = [255, 255, 0, 255];
const CYAN: Rgba = [0, 255, 255, 255];

const TEXTURE_SIZE = 4;

const SPRITE1_RECT = { x: 24, y: 24, width: 64, height: 64 } as const;
const SPRITE2_RECT = { x: 104, y: 24, width: 64, height: 64 } as const;
const SPRITE3_RECT = { x: 200, y: 24, width: 64, height: 64 } as const;
const SPRITE4_RECT = { x: 24, y: 112, width: 64, height: 64 } as const;

const SPRITE2_TINT: FloatRgba = [1, 0.5, 1, 1];
const SPRITE4_TINT_DEFAULT: FloatRgba = [1, 1, 1, 1];
const SPRITE4_TINT_POINTER: FloatRgba = [1, 0.5, 0.5, 1];

// Expected screen sample points (contract: world y down == screen y down, top-left origin).
const SAMPLE_POINTS = {
  background: { x: 8, y: 8 },
  sprite1TL: { x: 40, y: 40 },
  sprite1TR: { x: 72, y: 40 },
  sprite1BL: { x: 40, y: 72 },
  sprite1BR: { x: 72, y: 72 },
  sprite2TL: { x: 120, y: 40 },
  sprite2TR: { x: 152, y: 40 },
  sprite2BL: { x: 120, y: 72 },
  sprite2BR: { x: 152, y: 72 },
  sprite3TL: { x: 216, y: 40 },
  sprite3TR: { x: 248, y: 40 },
  sprite3BL: { x: 216, y: 72 },
  sprite3BR: { x: 248, y: 72 },
} as const;

// ── Small helpers ────────────────────────────────────────────────────────────

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function colorClose(actual: Rgba | null, expected: Rgba, tolerance = TOLERANCE): boolean {
  if (actual === null) return false;
  for (let i = 0; i < 4; i += 1) {
    if (Math.abs((actual[i] ?? -1) - (expected[i] ?? 0)) > tolerance) return false;
  }
  return true;
}

function samplePixel(result: ReadPixelsResult, x: number, y: number): Rgba | null {
  if (!Number.isInteger(x) || !Number.isInteger(y)) return null;
  if (x < 0 || y < 0 || x >= result.width || y >= result.height) return null;
  const offset = (y * result.width + x) * 4;
  if (offset + 4 > result.data.length) return null;
  return [result.data[offset] ?? -1, result.data[offset + 1] ?? -1, result.data[offset + 2] ?? -1, result.data[offset + 3] ?? -1];
}

function multiplyTint(color: Rgba, tint: FloatRgba): Rgba {
  return [
    Math.round(color[0] * tint[0]),
    Math.round(color[1] * tint[1]),
    Math.round(color[2] * tint[2]),
    Math.round(color[3] * tint[3]),
  ];
}

function pixelAtBytes(data: Uint8Array, width: number, x: number, y: number): Rgba | null {
  const offset = (y * width + x) * 4;
  if (offset < 0 || offset + 4 > data.length) return null;
  return [data[offset] ?? -1, data[offset + 1] ?? -1, data[offset + 2] ?? -1, data[offset + 3] ?? -1];
}

function readGlString(gl: WebGL2Context, pname: number): string | null {
  try {
    const value = gl.getParameter(pname);
    return typeof value === 'string' ? value : null;
  } catch {
    return null;
  }
}

/**
 * Diagnostic: demonstrate the WebGL/WebGL2 rule that one WebGLBuffer can only ever be bound to
 * one target. WebGL2GraphicsDevice.createBuffer()/writeBuffer() always bind to ARRAY_BUFFER,
 * which makes index buffers impossible to bind to ELEMENT_ARRAY_BUFFER in drawIndexed().
 */
function probeWebGLBufferTargetRule(gl: WebGL2Context): Record<string, unknown> {
  const before = drainGlErrors(gl);
  const buffer = gl.createBuffer();
  if (buffer === null) {
    return { created: false, beforeErrors: before };
  }
  gl.bindBuffer(0x8892, buffer); // ARRAY_BUFFER
  const firstBindError = gl.getError();
  gl.bindBuffer(0x8893, buffer); // ELEMENT_ARRAY_BUFFER on the same WebGLBuffer
  const secondBindError = gl.getError();
  gl.bindBuffer(0x8892, null);
  gl.deleteBuffer(buffer);
  const after = drainGlErrors(gl);
  return {
    created: true,
    sequence: ['bindBuffer(ARRAY_BUFFER, buffer)', 'bindBuffer(ELEMENT_ARRAY_BUFFER, buffer)'],
    firstBindError,
    secondBindError,
    secondBindErrorHex: `0x${secondBindError.toString(16)}`,
    beforeErrors: before,
    afterErrors: after,
  };
}

function probeRenderer(gl: WebGL2Context): { readonly renderer: string | null; readonly version: string | null } {
  let renderer = readGlString(gl, 0x1f01);
  try {
    if (gl.getExtension('WEBGL_debug_renderer_info') !== null) {
      const unmasked = readGlString(gl, 0x9246);
      if (unmasked !== null) renderer = unmasked;
    }
  } catch {
    // renderer probe is diagnostic only
  }
  return { renderer, version: readGlString(gl, 0x1f02) };
}

interface PngHeader {
  readonly signatureOk: boolean;
  readonly width: number | null;
  readonly height: number | null;
  readonly bitDepth: number | null;
  readonly colorType: number | null;
}

function parsePngHeader(bytes: Uint8Array): PngHeader {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
  let signatureOk = bytes.length >= 8;
  for (let i = 0; i < signature.length; i += 1) {
    if (bytes[i] !== signature[i]) signatureOk = false;
  }
  const hasIhdr =
    bytes.length >= 26 &&
    bytes[12] === 0x49 &&
    bytes[13] === 0x48 &&
    bytes[14] === 0x44 &&
    bytes[15] === 0x52;
  if (!hasIhdr) {
    return { signatureOk, width: null, height: null, bitDepth: null, colorType: null };
  }
  const u32 = (offset: number): number =>
    (((bytes[offset] ?? 0) << 24) |
      ((bytes[offset + 1] ?? 0) << 16) |
      ((bytes[offset + 2] ?? 0) << 8) |
      (bytes[offset + 3] ?? 0)) >>>
    0;
  return {
    signatureOk,
    width: u32(16),
    height: u32(20),
    bitDepth: bytes[24] ?? null,
    colorType: bytes[25] ?? null,
  };
}

function topDownTextureData(pixelAt: (x: number, y: number) => Rgba): Uint8Array {
  const data = new Uint8Array(TEXTURE_SIZE * TEXTURE_SIZE * 4);
  for (let y = 0; y < TEXTURE_SIZE; y += 1) {
    for (let x = 0; x < TEXTURE_SIZE; x += 1) {
      const color = pixelAt(x, y);
      const offset = (y * TEXTURE_SIZE + x) * 4;
      data[offset] = color[0];
      data[offset + 1] = color[1];
      data[offset + 2] = color[2];
      data[offset + 3] = color[3];
    }
  }
  return data;
}

/**
 * WebGL2 纹理数据第 0 行对应 v=0（底行）；ADR-0022 Sprite 四边形 TL 使用 v=1（顶边）。
 * Demo 以「top-down 图像第 0 行 = 画面顶部」定义纹理数据，上传时翻转行序，
 * 使 Sprite 顶部采样 top-down 第 0 行。这样屏幕四象限可直接从 top-down 图案推导。
 */
function reverseRows(data: Uint8Array, width: number, height: number): Uint8Array {
  const out = new Uint8Array(data.length);
  const rowBytes = width * 4;
  for (let y = 0; y < height; y += 1) {
    const src = height - 1 - y;
    out.set(data.subarray(src * rowBytes, (src + 1) * rowBytes), y * rowBytes);
  }
  return out;
}

function texturePatternA(x: number, y: number): Rgba {
  const top = y < TEXTURE_SIZE / 2;
  const left = x < TEXTURE_SIZE / 2;
  if (top) return left ? BLUE : RED;
  return left ? GREEN : WHITE;
}

function texturePatternB(x: number, y: number): Rgba {
  const top = y < TEXTURE_SIZE / 2;
  const left = x < TEXTURE_SIZE / 2;
  return top === left ? YELLOW : CYAN;
}

// ── Bootstrap state shared with the test API ─────────────────────────────────

interface Runtime {
  readonly platform: BrowserPlatform;
  readonly canvas: CanvasElementLike;
  readonly glContextKind: string;
  readonly gl: WebGL2Context;
  readonly device: WebGL2GraphicsDevice;
  readonly screenTarget: RenderTarget;
  readonly textureA: TextureHandle;
  readonly textureB: TextureHandle;
  readonly camera: OrthographicCamera2D;
  readonly batch: SpriteBatch;
  readonly graph: RenderGraph;
  readonly engine: Engine;
  readonly inputState: InputState;
  readonly unbindInput: () => void;
  readonly glRenderer: string | null;
  readonly glVersion: string | null;
  readonly shaderInfo: NonNullable<DemoPageResult['shader']>;
  engineRenderCalls: number;
  passExecutions: number;
  framesRendered: number;
  lastRenderStats: SpriteBatchStats | null;
  lastGraphReport: RenderGraphReport | null;
  testClockMs: number;
  screenshotBytes: number | null;
  delivery: string;
  cleanupDone: boolean;
  finalResult: DemoPageResult | null;
}

interface CameraBaseline {
  readonly cameraX: number;
  readonly cameraY: number;
  readonly width: number;
  readonly height: number;
  readonly pixels: Uint8Array;
}

interface PointerBaseline {
  readonly width: number;
  readonly height: number;
  readonly pixels: Uint8Array;
  readonly rect: CanvasRectLike | null;
}

let runtime: Runtime | null = null;
let fatalError: string | null = null;
const checks: DemoCheckResult[] = [];
const pixelResults: Record<string, unknown> = {};
let cameraBaseline: CameraBaseline | null = null;
let pointerBaseline: PointerBaseline | null = null;
let lastKeyCode: string | null = null;
const observedGlErrors: string[] = [];
let pointerTintDownChangedPixels = 0;

/** Drain the WebGL error queue; returns non-zero codes as hex strings. */
function drainGlErrors(gl: WebGL2Context, limit = 64): string[] {
  const errors: string[] = [];
  for (let i = 0; i < limit; i += 1) {
    const code = gl.getError();
    if (code === 0) break;
    errors.push(`0x${code.toString(16)}`);
  }
  return errors;
}

interface PixelScan {
  readonly nonBackgroundPixels: number;
  readonly bbox: { readonly minX: number; readonly minY: number; readonly maxX: number; readonly maxY: number } | null;
  readonly topColors: ReadonlyArray<{ readonly color: string; readonly count: number }>;
}

/** Count / locate pixels that differ from the demo clear color (diagnostic scan). */
function scanNonBackgroundRegion(data: Uint8Array): PixelScan {
  let nonBackgroundPixels = 0;
  let minX = WIDTH;
  let minY = HEIGHT;
  let maxX = -1;
  let maxY = -1;
  const colorCounts = new Map<string, number>();
  for (let y = 0; y < HEIGHT; y += 1) {
    for (let x = 0; x < WIDTH; x += 1) {
      const color = pixelAtBytes(data, WIDTH, x, y);
      if (color === null) continue;
      if (
        color[0] === BACKGROUND[0] &&
        color[1] === BACKGROUND[1] &&
        color[2] === BACKGROUND[2] &&
        color[3] === BACKGROUND[3]
      ) {
        continue;
      }
      nonBackgroundPixels += 1;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      const key = `${color[0]},${color[1]},${color[2]},${color[3]}`;
      colorCounts.set(key, (colorCounts.get(key) ?? 0) + 1);
    }
  }
  const topColors = [...colorCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12)
    .map(([color, count]) => ({ color, count }));
  return {
    nonBackgroundPixels,
    bbox: nonBackgroundPixels > 0 ? { minX, minY, maxX, maxY } : null,
    topColors,
  };
}

function pushCheck(
  name: string,
  pass: boolean,
  expected: unknown,
  actual: unknown,
  detail?: string,
): void {
  const entry: DemoCheckResult = {
    name,
    pass,
    expected,
    actual,
    ...(detail === undefined ? {} : { detail }),
  };
  const existing = checks.findIndex((check) => check.name === name);
  if (existing >= 0) checks[existing] = entry;
  else checks.push(entry);
}

function requireRuntime(): Runtime {
  if (runtime === null) {
    throw new Error(fatalError ?? 'demo runtime is not initialized');
  }
  return runtime;
}

function readFullPixels(rt: Runtime): Uint8Array {
  const read = rt.device.readPixels(rt.screenTarget.id);
  return new Uint8Array(read.data);
}

function getCanvasRect(rt: Runtime): CanvasRectLike | null {
  const canvas = rt.canvas;
  if (typeof canvas.getBoundingClientRect !== 'function') return null;
  let rect: unknown;
  try {
    rect = canvas.getBoundingClientRect();
  } catch {
    return null;
  }
  if (!isRecord(rect)) return null;
  const left = rect['left'];
  const top = rect['top'];
  const width = rect['width'];
  const height = rect['height'];
  if (
    typeof left !== 'number' ||
    typeof top !== 'number' ||
    typeof width !== 'number' ||
    typeof height !== 'number' ||
    !Number.isFinite(left) ||
    !Number.isFinite(top) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return null;
  }
  return { left, top, width, height };
}

function keySnapshot(rt: Runtime, code: string): { readonly down: boolean; readonly pressed: boolean; readonly released: boolean } {
  return {
    down: rt.inputState.isKeyDown(code),
    pressed: rt.inputState.wasKeyPressed(code),
    released: rt.inputState.wasKeyReleased(code),
  };
}

function getInputSnapshot(rt: Runtime): DemoInputSnapshot {
  const pointer = rt.inputState.pointerPosition();
  return {
    keyDown: rt.inputState.isKeyDown('ArrowRight'),
    wasPressed: rt.inputState.wasKeyPressed('ArrowRight'),
    wasReleased: rt.inputState.wasKeyReleased('ArrowRight'),
    keys: {
      ArrowRight: keySnapshot(rt, 'ArrowRight'),
      ArrowLeft: keySnapshot(rt, 'ArrowLeft'),
      ArrowUp: keySnapshot(rt, 'ArrowUp'),
      ArrowDown: keySnapshot(rt, 'ArrowDown'),
    },
    pressedKeys: rt.inputState.getPressedKeys(),
    pointerDown: rt.inputState.isPointerDown(0),
    wasPointerPressed: rt.inputState.wasPointerPressed(0),
    wasPointerReleased: rt.inputState.wasPointerReleased(0),
    pointerPos: { x: pointer.x, y: pointer.y },
    pointer: rt.inputState.getPointer(0),
    eventCount: rt.inputState.getEvents().length,
  };
}

function getBrowserPlatformInfo(rt: Runtime): DemoBrowserPlatformInfo {
  const rect = getCanvasRect(rt);
  const capabilities = rt.platform.input.capabilities;
  return {
    type: rt.platform.type,
    canvasCached: rt.platform.graphics.getScreenCanvas() === rt.canvas,
    canvasWidth: rt.canvas.width,
    canvasHeight: rt.canvas.height,
    cssWidth: rect?.width ?? null,
    cssHeight: rect?.height ?? null,
    contextKind: rt.glContextKind,
    inputCapabilities: {
      pointer: capabilities.pointer,
      touch: capabilities.touch,
      keyboard: capabilities.keyboard,
      wheel: capabilities.wheel,
      multiTouch: capabilities.multiTouch,
    },
  };
}

function getState(): DemoStateSnapshot {
  if (runtime === null) {
    return {
      ready: fatalError !== null,
      error: fatalError,
      glRenderer: null,
      glVersion: null,
      engineState: 'uninitialized',
      frames: 0,
      framesRendered: 0,
      engineTicks: 0,
      passExecutions: 0,
      lastGraphExecuted: [],
      lastRenderStats: null,
      batchTotals: null,
      camera: { x: 0, y: 0, zoom: 1, rotation: 0 },
      input: {
        keyDown: false,
        wasPressed: false,
        wasReleased: false,
        keys: {},
        pressedKeys: [],
        pointerDown: false,
        wasPointerPressed: false,
        wasPointerReleased: false,
        pointerPos: { x: 0, y: 0 },
        pointer: null,
        eventCount: 0,
      },
      browserPlatform: {
        type: 'uninitialized',
        canvasCached: false,
        canvasWidth: 0,
        canvasHeight: 0,
        cssWidth: null,
        cssHeight: null,
        contextKind: 'none',
        inputCapabilities: {},
      },
      screenshotBytes: null,
    };
  }
  const rt = runtime;
  return {
    ready: true,
    error: fatalError,
    glRenderer: rt.glRenderer,
    glVersion: rt.glVersion,
    engineState: rt.engine.state,
    frames: rt.engine.loop.frameCount,
    framesRendered: rt.framesRendered,
    engineTicks: rt.engineRenderCalls,
    passExecutions: rt.passExecutions,
    lastGraphExecuted: rt.lastGraphReport?.executed ?? [],
    lastRenderStats: rt.lastRenderStats,
    batchTotals: rt.batch.getStats(),
    camera: {
      x: rt.camera.position.x,
      y: rt.camera.position.y,
      zoom: rt.camera.zoom,
      rotation: rt.camera.rotation,
    },
    input: getInputSnapshot(rt),
    browserPlatform: getBrowserPlatformInfo(rt),
    screenshotBytes: rt.screenshotBytes,
  };
}

function buildSprites(rt: Runtime): void {
  const pointerDown = rt.inputState.isPointerDown(0);
  rt.batch
    .add({ texture: rt.textureA, ...SPRITE1_RECT })
    .add({ texture: rt.textureA, ...SPRITE2_RECT, tint: SPRITE2_TINT })
    .add({ texture: rt.textureB, ...SPRITE3_RECT })
    .add({
      texture: rt.textureA,
      ...SPRITE4_RECT,
      tint: pointerDown ? SPRITE4_TINT_POINTER : SPRITE4_TINT_DEFAULT,
    });
}

function applyHeldCameraInput(rt: Runtime): void {
  const dx =
    (rt.inputState.isKeyDown('ArrowRight') ? 1 : 0) - (rt.inputState.isKeyDown('ArrowLeft') ? 1 : 0);
  const dy =
    (rt.inputState.isKeyDown('ArrowDown') ? 1 : 0) - (rt.inputState.isKeyDown('ArrowUp') ? 1 : 0);
  if (dx === 0 && dy === 0) return;
  const current = rt.camera.position;
  rt.camera.setPosition(current.x + dx * CAMERA_STEP, current.y + dy * CAMERA_STEP);
}

// ── Pixel check helpers ──────────────────────────────────────────────────────

function sampleNamedPoints(
  result: ReadPixelsResult,
  points: Readonly<Record<string, { readonly x: number; readonly y: number }>>,
): Record<string, Rgba | null> {
  const out: Record<string, Rgba | null> = {};
  for (const [name, point] of Object.entries(points)) {
    out[name] = samplePixel(result, point.x, point.y);
  }
  return out;
}

function colorsMatchNamed(
  actual: Readonly<Record<string, Rgba | null>>,
  expected: Readonly<Record<string, Rgba>>,
): boolean {
  for (const [name, expectedColor] of Object.entries(expected)) {
    if (!colorClose(actual[name] ?? null, expectedColor)) return false;
  }
  return true;
}

interface OrientationProbeParams {
  readonly device: WebGL2GraphicsDevice;
  readonly gl: WebGL2Context;
  readonly screenTarget: RenderTarget;
  readonly texture: TextureHandle;
  readonly camera: OrthographicCamera2D;
  readonly shader: SpriteBatchShader;
}

/**
 * Diagnostic-only non-indexed draw using the SAME generated sprite-batch shader and public
 * WebGL2GraphicsDevice API as the real scene. It isolates OrthographicCamera2D / clip-Y
 * orientation from SpriteBatch's indexed draw path (drawIndexed is blocked by a device bug:
 * createBuffer/writeBuffer bind every buffer to ARRAY_BUFFER, so bindBuffer(ELEMENT_ARRAY_BUFFER)
 * in drawIndexed fails with INVALID_OPERATION and nothing is rasterized).
 */
function runOrientationProbe(params: OrientationProbeParams): void {
  const created: ResourceHandle[] = [];
  const track = <T extends ResourceHandle>(handle: T): T => {
    created.push(handle);
    return handle;
  };
  try {
    const x0 = SPRITE1_RECT.x;
    const y0 = SPRITE1_RECT.y;
    const x1 = x0 + SPRITE1_RECT.width;
    const y1 = y0 + SPRITE1_RECT.height;
    // Sprite vertex layout: x, y, u, v, r, g, b, a (two triangles, no index buffer).
    const vertices = new Float32Array([
      x0, y0, 0, 1, 1, 1, 1, 1,
      x1, y0, 1, 1, 1, 1, 1, 1,
      x1, y1, 1, 0, 1, 1, 1, 1,
      x0, y0, 0, 1, 1, 1, 1, 1,
      x1, y1, 1, 0, 1, 1, 1, 1,
      x0, y1, 0, 0, 1, 1, 1, 1,
    ]);
    const vertexBuffer = track(
      params.device.createBuffer({ label: 'probe:vertices', size: vertices.byteLength, usage: ['vertex'] }),
    );
    params.device.writeBuffer(vertexBuffer, vertices);
    const uniformBuffer = track(
      params.device.createBuffer({ label: 'probe:uniform', size: 64, usage: ['uniform'] }),
    );
    params.device.writeBuffer(uniformBuffer, params.camera.getViewProjectionMatrix());
    const vertexShader = track(
      params.device.createShader({
        label: 'probe:vertex',
        language: 'glsl-es-300',
        stage: 'vertex',
        code: params.shader.vertexCode,
        ...(params.shader.vertexEntryPoint === undefined ? {} : { entryPoint: params.shader.vertexEntryPoint }),
        bindings: params.shader.vertexBindings,
      }),
    );
    const fragmentShader = track(
      params.device.createShader({
        label: 'probe:fragment',
        language: 'glsl-es-300',
        stage: 'fragment',
        code: params.shader.fragmentCode,
        ...(params.shader.fragmentEntryPoint === undefined
          ? {}
          : { entryPoint: params.shader.fragmentEntryPoint }),
        bindings: params.shader.fragmentBindings,
      }),
    );
    const layout = track(
      params.device.createBindGroupLayout({
        label: 'probe:layout',
        entries: [
          { binding: 0, visibility: ['vertex'], kind: 'uniform-buffer' },
          { binding: 1, visibility: ['fragment'], kind: 'texture' },
          { binding: 2, visibility: ['fragment'], kind: 'sampler' },
        ],
      }),
    );
    const sampler = track(
      params.device.createSampler({ label: 'probe:sampler', filter: 'nearest', wrap: 'clamp-to-edge' }),
    );
    const pipeline = track(
      params.device.createRenderPipeline({
        label: 'probe:pipeline',
        vertexShader,
        fragmentShader,
        bindGroupLayouts: [layout],
        vertexBuffers: [
          {
            slot: 0,
            arrayStride: 32,
            stepMode: 'vertex',
            attributes: [
              { shaderLocation: 0, offset: 0, format: 'float32x2' },
              { shaderLocation: 1, offset: 8, format: 'float32x2' },
              { shaderLocation: 2, offset: 16, format: 'float32x4' },
            ],
          },
        ],
        primitive: 'triangle-list',
        colorFormat: 'RGBA8',
        depthFormat: null,
        blend: 'alpha',
        cullMode: 'none',
      }),
    );
    const bindGroup = track(
      params.device.createBindGroup({
        label: 'probe:bind-group',
        layout,
        entries: [
          { binding: 0, buffer: uniformBuffer, offsetBytes: 0, sizeBytes: 64 },
          { binding: 1, texture: params.texture },
          { binding: 2, sampler },
        ],
      }),
    );
    const graph = new RenderGraph().addPass({
      name: 'camera-orientation-probe',
      target: params.screenTarget,
      inputs: [],
      clearColor: [CLEAR_COLOR[0], CLEAR_COLOR[1], CLEAR_COLOR[2], CLEAR_COLOR[3]],
      execute(context) {
        context.passEncoder.setPipeline(pipeline);
        context.passEncoder.setBindGroup(0, bindGroup);
        context.passEncoder.setVertexBuffer(0, vertexBuffer);
        context.passEncoder.draw(6);
      },
    });
    const report = graph.execute(params.device);
    const probeErrors = drainGlErrors(params.gl);
    const read = params.device.readPixels(params.screenTarget.id);
    const samples = sampleNamedPoints(read, SAMPLE_POINTS);
    const scan = scanNonBackgroundRegion(read.data);
    const flippedSamples = {
      x40y140: samplePixel(read, 40, 140),
      x72y140: samplePixel(read, 72, 140),
      x40y108: samplePixel(read, 40, 108),
      x72y108: samplePixel(read, 72, 108),
    };
    const expectedProbe: Readonly<Record<string, Rgba>> = {
      sprite1TL: BLUE,
      sprite1TR: RED,
      sprite1BL: GREEN,
      sprite1BR: WHITE,
    };
    const actualProbe: Record<string, Rgba | null> = {};
    for (const key of Object.keys(expectedProbe)) actualProbe[key] = samples[key] ?? null;
    const probePass = probeErrors.length === 0 && colorsMatchNamed(actualProbe, expectedProbe);
    pixelResults['diagnostic.camera-orientation-probe'] = {
      graphExecuted: report.executed,
      glErrors: probeErrors,
      samples,
      flippedYSamples: flippedSamples,
      nonBackgroundPixels: scan.nonBackgroundPixels,
      bbox: scan.bbox,
      topColors: scan.topColors,
      worldViewProjectionMatrix: Array.from(params.camera.getViewProjectionMatrix()),
    };
    pushCheck(
      'camera.orientation-probe',
      probePass,
      { ...expectedProbe, glErrors: [] },
      { ...actualProbe, glErrors: probeErrors, bbox: scan.bbox },
      'Non-indexed diagnostic draw (same generated shader + WebGL2GraphicsDevice API) isolates OrthographicCamera2D clip-Y from SpriteBatch drawIndexed failure',
    );
  } finally {
    for (let i = created.length - 1; i >= 0; i -= 1) {
      const handle = created[i];
      if (handle === undefined) continue;
      try {
        params.device.destroy(handle);
      } catch {
        // best-effort probe cleanup
      }
    }
  }
}

function recordInitialChecks(rt: Runtime): void {
  // 1) BrowserPlatform integration
  const browser = getBrowserPlatformInfo(rt);
  const rect = getCanvasRect(rt);
  const scaleX = rect === null ? null : rt.canvas.width / rect.width;
  const scaleY = rect === null ? null : rt.canvas.height / rect.height;
  const browserPass =
    browser.type === 'browser' &&
    browser.canvasCached &&
    browser.canvasWidth === WIDTH &&
    browser.canvasHeight === HEIGHT &&
    browser.contextKind === 'webgl2' &&
    browser.cssWidth !== null &&
    browser.cssHeight !== null &&
    browser.cssWidth !== WIDTH &&
    browser.cssHeight !== HEIGHT &&
    browser.inputCapabilities['keyboard'] === true &&
    browser.inputCapabilities['pointer'] === true;
  pushCheck(
    'browser.platform',
    browserPass,
    {
      type: 'browser',
      canvasCached: true,
      canvasWidth: WIDTH,
      canvasHeight: HEIGHT,
      cssWidth: 640,
      cssHeight: 360,
      contextKind: 'webgl2',
      inputCapabilities: { keyboard: true, pointer: true },
    },
    { ...browser, cssScaleX: scaleX, cssScaleY: scaleY },
    'BrowserPlatform real globals; #game-canvas cached; CSS 640×360 scales backing 320×180',
  );

  // 2) Engine + RenderGraph + SpriteBatch runs
  const engineInfo: DemoEngineInfo = {
    state: rt.engine.state,
    loopFrames: rt.engine.loop.frameCount,
    engineTicks: rt.engineRenderCalls,
    framesRendered: rt.framesRendered,
    passExecutions: rt.passExecutions,
    lastExecuted: rt.lastGraphReport?.executed ?? [],
  };
  const stats = rt.lastRenderStats;
  const enginePass =
    engineInfo.state === 'paused' &&
    engineInfo.engineTicks === 2 &&
    engineInfo.loopFrames === 2 &&
    engineInfo.framesRendered === 2 &&
    engineInfo.passExecutions === 2 &&
    engineInfo.lastExecuted.length === 1 &&
    engineInfo.lastExecuted[0] === 'scene';
  pushCheck(
    'engine.initial-frames',
    enginePass,
    { state: 'paused', engineTicks: 2, loopFrames: 2, framesRendered: 2, passExecutions: 2, lastExecuted: ['scene'] },
    engineInfo,
    'Engine.start() → pause() → step(2) drives EngineRenderer → RenderGraph.execute(device) → pass "scene"',
  );

  const batchPass =
    stats !== null &&
    stats.sprites === 4 &&
    stats.batches === 3 &&
    stats.drawCalls === 3 &&
    stats.vertices === 16 &&
    stats.indices === 24;
  pushCheck(
    'sprite.batch-runs',
    batchPass,
    { sprites: 4, batches: 3, drawCalls: 3, vertices: 16, indices: 24 },
    stats,
    'Order A, A(tint), B, A → adjacent A merges to 1 run; non-adjacent A is a new run (3 runs / 3 drawIndexed)',
  );

  // 3) Screen samples (contract: world y down == screen y down, top-left origin)
  const read = rt.device.readPixels(rt.screenTarget.id);
  const samples = sampleNamedPoints(read, SAMPLE_POINTS);
  pixelResults['initial.samples'] = {
    width: read.width,
    height: read.height,
    samples,
    camera: { x: rt.camera.position.x, y: rt.camera.position.y, zoom: rt.camera.zoom },
  };

  // Diagnostic scan: where did non-background pixels actually land? (does not hide contract failures)
  const initialScan = scanNonBackgroundRegion(read.data);
  pixelResults['diagnostic.initial-scan'] = {
    nonBackgroundPixels: initialScan.nonBackgroundPixels,
    bbox: initialScan.bbox,
    topColors: initialScan.topColors,
    glErrors: [...observedGlErrors],
  };

  const backgroundOk = colorClose(samples['background'] ?? null, BACKGROUND);
  pushCheck(
    'screen.background-clear',
    backgroundOk,
    BACKGROUND,
    samples['background'] ?? null,
    'clearColor [0.2, 0.4, 0.6, 1] → [51, 102, 153, 255] at (8, 8)',
  );

  const expectedSprite1: Readonly<Record<string, Rgba>> = {
    sprite1TL: BLUE,
    sprite1TR: RED,
    sprite1BL: GREEN,
    sprite1BR: WHITE,
  };
  const actualSprite1: Record<string, Rgba | null> = {};
  for (const key of Object.keys(expectedSprite1)) actualSprite1[key] = samples[key] ?? null;
  const sprite1Pass = colorsMatchNamed(actualSprite1, expectedSprite1);
  pushCheck(
    'sprite.quadrants-texture-a',
    sprite1Pass,
    expectedSprite1,
    actualSprite1,
    'Texture A top-down TL blue / TR red / BL green / BR white; Sprite TL uses uv (u0,v1) → screen TL blue',
  );

  const expectedSprite2: Readonly<Record<string, Rgba>> = {
    sprite2TL: multiplyTint(BLUE, SPRITE2_TINT),
    sprite2TR: multiplyTint(RED, SPRITE2_TINT),
    sprite2BL: multiplyTint(GREEN, SPRITE2_TINT),
    sprite2BR: multiplyTint(WHITE, SPRITE2_TINT),
  };
  const actualSprite2: Record<string, Rgba | null> = {};
  for (const key of Object.keys(expectedSprite2)) actualSprite2[key] = samples[key] ?? null;
  const sprite2Pass = colorsMatchNamed(actualSprite2, expectedSprite2);
  pushCheck(
    'sprite.tint-multiplication',
    sprite2Pass,
    expectedSprite2,
    actualSprite2,
    'Sprite 2 tint [1, 0.5, 1, 1] × texture A quadrants (fragment textureSample * color)',
  );

  const expectedSprite3: Readonly<Record<string, Rgba>> = {
    sprite3TL: YELLOW,
    sprite3TR: CYAN,
    sprite3BL: CYAN,
    sprite3BR: YELLOW,
  };
  const actualSprite3: Record<string, Rgba | null> = {};
  for (const key of Object.keys(expectedSprite3)) actualSprite3[key] = samples[key] ?? null;
  const sprite3Pass = colorsMatchNamed(actualSprite3, expectedSprite3);
  pushCheck(
    'sprite.texture-switch-b',
    sprite3Pass,
    expectedSprite3,
    actualSprite3,
    'Texture B checkerboard (different TextureHandle → separate batch run)',
  );

  // 4) Descriptive orientation diagnostic: compare contract worldToScreen positions with where
  // non-background pixels actually landed along Y (helps diagnose any clip-Y mismatch without
  // hiding it; the contract checks above stay authoritative).
  const topRow = rt.camera.worldToScreen(0, 0);
  const bottomRow = rt.camera.worldToScreen(0, HEIGHT);
  const sprite1Screen = rt.camera.worldToScreen(SPRITE1_RECT.x, SPRITE1_RECT.y);
  pixelResults['diagnostic.camera-contract'] = {
    worldOriginScreen: topRow,
    worldBottomScreen: bottomRow,
    sprite1WorldTlScreen: sprite1Screen,
  };
}

function recordCameraChecks(rt: Runtime, dx: number, dy: number): void {
  const baseline = cameraBaseline;
  if (baseline === null) {
    pushCheck('camera.keyboard-position', false, 'baselineCamera() called first', null, 'missing camera baseline');
    return;
  }
  const after = rt.device.readPixels(rt.screenTarget.id);
  const camera = rt.camera.position;

  const expectedCamera = { x: baseline.cameraX + dx, y: baseline.cameraY + dy };
  const positionPass = camera.x === expectedCamera.x && camera.y === expectedCamera.y;
  pushCheck(
    'camera.keyboard-position',
    positionPass,
    expectedCamera,
    { x: camera.x, y: camera.y },
    `held arrow key moves camera by (${dx}, ${dy}) world px per frame`,
  );

  // Orientation-agnostic shift check: camera dx>0 shifts the whole picture left by dx.
  const afterData = after.data;
  const beforeData = baseline.pixels;
  const beforeScan = scanNonBackgroundRegion(beforeData);
  let mismatches = 0;
  let checked = 0;
  const shift = Math.abs(dx) <= Math.abs(dy) ? dy : dx;
  if (dx !== 0 && dy === 0) {
    const step = dx;
    for (let y = 0; y < HEIGHT; y += 1) {
      for (let x = 0; x < WIDTH - Math.abs(step); x += 1) {
        const ax = step > 0 ? x : x + Math.abs(step);
        const bx = step > 0 ? x + step : x;
        const a = pixelAtBytes(afterData, WIDTH, ax, y);
        const b = pixelAtBytes(beforeData, WIDTH, bx, y);
        checked += 1;
        if (a === null || b === null || a[0] !== b[0] || a[1] !== b[1] || a[2] !== b[2] || a[3] !== b[3]) {
          mismatches += 1;
        }
      }
    }
    let edgeMismatches = 0;
    for (let y = 0; y < HEIGHT; y += 1) {
      for (let x = 0; x < Math.abs(step); x += 1) {
        const px = step > 0 ? WIDTH - 1 - x : x;
        const color = pixelAtBytes(afterData, WIDTH, px, y);
        if (!colorClose(color, BACKGROUND, 0)) edgeMismatches += 1;
      }
    }
    const shiftPass = checked > 0 && mismatches === 0 && edgeMismatches === 0 && beforeScan.nonBackgroundPixels > 0;
    const expectedShift = {
      shiftX: -step,
      checkedPixels: checked,
      mismatches: 0,
      edgeBackgroundMismatches: 0,
      nonBackgroundPixelsBefore: '> 0',
    };
    const actualShift = {
      shiftX: -step,
      checkedPixels: checked,
      mismatches,
      edgeBackgroundMismatches: edgeMismatches,
      nonBackgroundPixelsBefore: beforeScan.nonBackgroundPixels,
    };
    pixelResults['camera.pixel-shift'] = {
      width: WIDTH,
      height: HEIGHT,
      ...actualShift,
      sampleAfter: {
        x80y40: samplePixel(after, 80, 40),
        x20y40: samplePixel(after, 20, 40),
      },
    };
    pushCheck(
      'camera.pixel-shift',
      shiftPass,
      expectedShift,
      actualShift,
      `full-frame readPixels: after(x,y) must equal before(x+${step},y) for ${checked} pixels; vacated ${Math.abs(step)}-px edge = clear color; requires rendered (non-background) pixels before the shift`,
    );
  } else {
    pushCheck('camera.pixel-shift', false, 'single-axis keyboard shift', { dx, dy, shift }, 'demo check supports single-axis shift');
  }
}

function recordPointerDownChecks(rt: Runtime, clientX: number, clientY: number): void {
  const rect = getCanvasRect(rt);
  const position = rt.inputState.pointerPosition();
  const pointerDown = rt.inputState.isPointerDown(0);
  const pressed = rt.inputState.wasPointerPressed(0);
  pushCheck(
    'input.pointer.down-edge',
    pointerDown && pressed,
    { pointerDown: true, wasPointerPressed: true },
    { pointerDown, wasPointerPressed: pressed, pointerPos: position },
    'pointerdown through BrowserPlatform input listener → InputState pressed edge',
  );

  let expected = { x: clientX, y: clientY };
  let scale = { x: 1, y: 1 };
  if (rect !== null) {
    scale = { x: rt.canvas.width / rect.width, y: rt.canvas.height / rect.height };
    expected = {
      x: (clientX - rect.left) * (rt.canvas.width / rect.width),
      y: (clientY - rect.top) * (rt.canvas.height / rect.height),
    };
  }
  const tol = 0.75;
  const mappedOk = Math.abs(position.x - expected.x) <= tol && Math.abs(position.y - expected.y) <= tol;
  const cssOffset =
    rect === null ? { x: clientX, y: clientY } : { x: clientX - rect.left, y: clientY - rect.top };
  const scaled =
    rect !== null &&
    (Math.abs(scale.x - rt.canvas.width / rect.width) < 1e-9) &&
    (Math.abs(cssOffset.x - expected.x) > 1 || Math.abs(cssOffset.y - expected.y) > 1);
  pushCheck(
    'input.pointer.coordinate-scale',
    mappedOk && scaled,
    {
      expectedLogical: { x: expected.x, y: expected.y },
      cssOffset,
      canvasBacking: { width: rt.canvas.width, height: rt.canvas.height },
      cssRect: rect === null ? null : { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
      scale,
      provesCssToBackingConversion: true,
    },
    {
      pointerPos: position,
      cssOffset,
      scale,
      tolerance: tol,
      error: {
        x: Math.abs(position.x - expected.x),
        y: Math.abs(position.y - expected.y),
      },
    },
    'pointer clientX/Y converted via canvas.getBoundingClientRect() + backing/CSS scale (640×360 → 320×180)',
  );
}

function recordPointerMoveChecks(rt: Runtime, clientX: number, clientY: number): void {
  const rect = getCanvasRect(rt);
  const position = rt.inputState.pointerPosition();
  let expected = { x: clientX, y: clientY };
  if (rect !== null) {
    expected = {
      x: (clientX - rect.left) * (rt.canvas.width / rect.width),
      y: (clientY - rect.top) * (rt.canvas.height / rect.height),
    };
  }
  const tol = 0.75;
  const mapped =
    Math.abs(position.x - expected.x) <= tol && Math.abs(position.y - expected.y) <= tol;
  const pointerDown = rt.inputState.isPointerDown(0);
  const pressed = rt.inputState.wasPointerPressed(0);
  pushCheck(
    'input.pointer.move',
    mapped && pointerDown && !pressed,
    { pointerPos: { x: expected.x, y: expected.y }, pointerDown: true, wasPointerPressed: false },
    { pointerPos: position, pointerDown, wasPointerPressed: pressed },
    'pointermove while button held updates coordinate (scaled) and keeps pointerDown',
  );
}

function recordPointerUpChecks(rt: Runtime, clientX: number, clientY: number): void {
  const rect = getCanvasRect(rt);
  const position = rt.inputState.pointerPosition();
  let expected = { x: clientX, y: clientY };
  if (rect !== null) {
    expected = {
      x: (clientX - rect.left) * (rt.canvas.width / rect.width),
      y: (clientY - rect.top) * (rt.canvas.height / rect.height),
    };
  }
  const tol = 0.75;
  const mapped =
    Math.abs(position.x - expected.x) <= tol && Math.abs(position.y - expected.y) <= tol;
  const pointerDown = rt.inputState.isPointerDown(0);
  const released = rt.inputState.wasPointerReleased(0);
  pushCheck(
    'input.pointer.up-edge',
    mapped && !pointerDown && released,
    { pointerPos: { x: expected.x, y: expected.y }, pointerDown: false, wasPointerReleased: true },
    { pointerPos: position, pointerDown, wasPointerReleased: released },
    'pointerup clears pointerDown and sets released edge',
  );
}

function diffPixels(
  before: Uint8Array,
  after: Uint8Array,
  width: number,
  height: number,
): { readonly changed: number; readonly samples: ReadonlyArray<{ readonly x: number; readonly y: number; readonly before: Rgba | null; readonly after: Rgba | null }> } {
  let changed = 0;
  const samples: Array<{ x: number; y: number; before: Rgba | null; after: Rgba | null }> = [];
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const a = pixelAtBytes(before, width, x, y);
      const b = pixelAtBytes(after, width, x, y);
      if (a === null || b === null) continue;
      if (a[0] !== b[0] || a[1] !== b[1] || a[2] !== b[2] || a[3] !== b[3]) {
        changed += 1;
        if (samples.length < 4) samples.push({ x, y, before: a, after: b });
      }
    }
  }
  return { changed, samples };
}

function recordPointerDownStepChecks(rt: Runtime): void {
  const snapshot = getInputSnapshot(rt);
  const pointerDown = snapshot.pointerDown;
  const pressed = snapshot.wasPointerPressed;
  pushCheck(
    'input.pointer.down-after-step',
    pointerDown && !pressed,
    { pointerDown: true, wasPointerPressed: false },
    { pointerDown, wasPointerPressed: pressed },
    'endFrame() clears pressed edge but keeps held pointerDown',
  );

  const baseline = pointerBaseline;
  if (baseline === null) {
    pushCheck('sprite.pointer-tint-down', false, 'pointer baseline', null, 'baselinePointer() missing');
    return;
  }
  const after = readFullPixels(rt);
  const diff = diffPixels(baseline.pixels, after, WIDTH, HEIGHT);
  let tintViolations = 0;
  let checkedChanged = 0;
  for (let y = 0; y < HEIGHT; y += 1) {
    for (let x = 0; x < WIDTH; x += 1) {
      const oldColor = pixelAtBytes(baseline.pixels, WIDTH, x, y);
      const newColor = pixelAtBytes(after, WIDTH, x, y);
      if (oldColor === null || newColor === null) continue;
      if (oldColor[0] === newColor[0] && oldColor[1] === newColor[1] && oldColor[2] === newColor[2]) continue;
      checkedChanged += 1;
      // pointer tint [1, 0.5, 0.5, 1] multiplies R by 1, G by 0.5, B by 0.5.
      const expectedR = Math.round(oldColor[0] * 1);
      const expectedG = Math.round(oldColor[1] * 0.5);
      const expectedB = Math.round(oldColor[2] * 0.5);
      const ok =
        Math.abs(newColor[0] - expectedR) <= TOLERANCE &&
        Math.abs(newColor[1] - expectedG) <= TOLERANCE &&
        Math.abs(newColor[2] - expectedB) <= TOLERANCE &&
        newColor[3] === 255;
      if (!ok) tintViolations += 1;
    }
  }
  const pass = diff.changed > 0 && checkedChanged > 0 && tintViolations === 0;
  pointerTintDownChangedPixels = diff.changed;
  const result = {
    changedPixels: diff.changed,
    checkedChangedPixels: checkedChanged,
    tintViolations,
    samples: diff.samples,
  };
  pixelResults['sprite.pointer-tint-down'] = result;
  pushCheck(
    'sprite.pointer-tint-down',
    pass,
    { changedPixels: '> 0', tintViolations: 0, tint: SPRITE4_TINT_POINTER },
    result,
    'pointer down sets Sprite 4 tint [1,0.5,0.5,1]; every changed pixel obeys old*[1,0.5,0.5,1] (±1)',
  );
}

function recordPointerUpStepChecks(rt: Runtime): void {
  const snapshot = getInputSnapshot(rt);
  const pointerDown = snapshot.pointerDown;
  const released = snapshot.wasPointerReleased;
  pushCheck(
    'input.pointer.up-after-step',
    !pointerDown && !released,
    { pointerDown: false, wasPointerReleased: false },
    { pointerDown, wasPointerReleased: released },
    'endFrame() clears released edge after pointerup step',
  );

  const baseline = pointerBaseline;
  if (baseline === null) {
    pushCheck('sprite.pointer-tint-up', false, 'pointer baseline', null, 'baselinePointer() missing');
    return;
  }
  const after = readFullPixels(rt);
  const diff = diffPixels(baseline.pixels, after, WIDTH, HEIGHT);
  const pass = diff.changed === 0 && pointerTintDownChangedPixels > 0;
  const result = {
    changedPixels: diff.changed,
    pointerDownChangedPixels: pointerTintDownChangedPixels,
    samples: diff.samples,
  };
  pixelResults['sprite.pointer-tint-up'] = result;
  pushCheck(
    'sprite.pointer-tint-up',
    pass,
    { changedPixels: 0, pointerDownChangedPixels: '> 0' },
    result,
    'pointer up restores Sprite 4 tint [1,1,1,1] → full frame identical to baseline (requires a non-vacuous pointer-down change)',
  );
}

// ── Screenshot / cleanup / finalize ──────────────────────────────────────────

async function decodePngPixels(
  png: Uint8Array,
  width: number,
  height: number,
): Promise<Uint8Array | null> {
  const scope = globalThis as unknown as GlobalBrowserScope;
  const createImageBitmapFn = scope.createImageBitmap;
  const BlobCtor = scope.Blob;
  if (typeof createImageBitmapFn !== 'function' || typeof BlobCtor !== 'function') return null;
  const blob = new BlobCtor([png], { type: 'image/png' });
  const bitmap = await createImageBitmapFn(blob);
  try {
    let ctx: Canvas2DContextLike | null = null;
    if (typeof scope.OffscreenCanvas === 'function') {
      const offscreen = new scope.OffscreenCanvas(width, height);
      ctx = offscreen.getContext('2d');
    } else {
      const doc = scope.document;
      const element = doc?.createElement?.('canvas') as
        | (CanvasElementLike & { getContext?(id: string, options?: unknown): unknown })
        | undefined;
      if (element !== undefined && typeof element.getContext === 'function') {
        element.width = width;
        element.height = height;
        ctx = element.getContext('2d') as Canvas2DContextLike | null;
      }
    }
    if (ctx === null) return null;
    ctx.drawImage(bitmap, 0, 0);
    const imageData = ctx.getImageData(0, 0, width, height);
    return Uint8Array.from(imageData.data);
  } finally {
    bitmap.close?.();
  }
}

function cleanupResources(rt: Runtime): { readonly destroyErrors: readonly string[]; readonly glErrors: readonly string[]; readonly destroyedCount: number; readonly batchDisposed: boolean } {
  const destroyErrors: string[] = [];
  let destroyedCount = 0;
  if (rt.cleanupDone) {
    return { destroyErrors, glErrors: [], destroyedCount: 0, batchDisposed: true };
  }
  rt.cleanupDone = true;
  const attempt = (label: string, fn: () => void, countResource: boolean): void => {
    try {
      fn();
      if (countResource) destroyedCount += 1;
    } catch (error) {
      destroyErrors.push(`${label}: ${errorMessage(error)}`);
    }
  };
  attempt('input.unbind', () => rt.unbindInput(), false);
  attempt('engine.dispose', () => rt.engine.dispose(), false);
  attempt('batch.dispose', () => rt.batch.dispose(), true);
  attempt('textureA.destroy', () => rt.device.destroy(rt.textureA), true);
  attempt('textureB.destroy', () => rt.device.destroy(rt.textureB), true);
  attempt('screenTarget.destroy', () => rt.screenTarget.destroy(), true);
  const glErrors: string[] = [];
  for (let i = 0; i < 16; i += 1) {
    const code = rt.gl.getError();
    if (code === 0) break;
    glErrors.push(`0x${code.toString(16)}`);
  }
  return {
    destroyErrors,
    glErrors,
    destroyedCount,
    batchDisposed: rt.batch.getStats().disposed,
  };
}

async function finalize(): Promise<DemoPageResult> {
  if (runtime === null) {
    const failure: DemoPageResult = {
      ok: false,
      checks: [...checks],
      glRenderer: null,
      glVersion: null,
      error: fatalError ?? 'demo runtime is not initialized',
      ...(Object.keys(pixelResults).length > 0 ? { pixelResults } : {}),
    };
    setResult(failure);
    return failure;
  }
  const rt = runtime;
  if (rt.finalResult !== null) return rt.finalResult;
  let error: string | undefined = fatalError ?? undefined;

  try {
    rt.engine.pause();
    const glErrorCounts: Record<string, number> = {};
    for (const code of observedGlErrors) glErrorCounts[code] = (glErrorCounts[code] ?? 0) + 1;
    pushCheck(
      'render.gl-errors',
      observedGlErrors.length === 0,
      { total: 0, counts: {} },
      { total: observedGlErrors.length, counts: glErrorCounts, sample: observedGlErrors.slice(0, 12) },
      'gl.getError() drained after every EngineRenderer frame (WebGL2GraphicsDevice + SpriteBatch render path)',
    );
    const read = rt.device.readPixels(rt.screenTarget.id);
    const png = captureScreenshot(rt.device, { format: 'png' });
    rt.screenshotBytes = png.byteLength;
    const header = parsePngHeader(png);
    const headerPass =
      header.signatureOk &&
      header.width === WIDTH &&
      header.height === HEIGHT &&
      header.bitDepth === 8 &&
      header.colorType === 6 &&
      png.byteLength > 0;
    pushCheck(
      'screenshot.png-header',
      headerPass,
      {
        bytes: '> 0',
        width: WIDTH,
        height: HEIGHT,
        bitDepth: 8,
        colorType: 6,
        pngSignatureOk: true,
        readPixels: { width: read.width, height: read.height },
      },
      {
        bytes: png.byteLength,
        width: header.width,
        height: header.height,
        bitDepth: header.bitDepth,
        colorType: header.colorType,
        pngSignatureOk: header.signatureOk,
        readPixels: { width: read.width, height: read.height },
      },
      'captureScreenshot(device, { format: "png" }) header/IHDR matches device.readPixels dimensions',
    );

    let decodedPixelsMatch: boolean | null = null;
    let decodedMismatchPixels: number | null = null;
    try {
      const decoded = await decodePngPixels(png, WIDTH, HEIGHT);
      if (decoded === null) {
        pushCheck(
          'screenshot.decode-matches-readpixels',
          false,
          { decoded: true, mismatches: 0 },
          { decoded: false, reason: 'createImageBitmap/OffscreenCanvas 2D unavailable' },
          'PNG decode verification',
        );
      } else {
        let mismatchPixels = 0;
        let maxChannelDelta = 0;
        for (let y = 0; y < HEIGHT; y += 1) {
          for (let x = 0; x < WIDTH; x += 1) {
            const a = pixelAtBytes(read.data, read.width, x, y);
            const b = pixelAtBytes(decoded, WIDTH, x, y);
            if (a === null || b === null) {
              mismatchPixels += 1;
              continue;
            }
            let pixelMismatch = false;
            for (let c = 0; c < 4; c += 1) {
              const delta = Math.abs((a[c] ?? 0) - (b[c] ?? 0));
              if (delta > maxChannelDelta) maxChannelDelta = delta;
              if (delta > TOLERANCE) pixelMismatch = true;
            }
            if (pixelMismatch) mismatchPixels += 1;
          }
        }
        decodedPixelsMatch = mismatchPixels === 0;
        decodedMismatchPixels = mismatchPixels;
        pixelResults['screenshot.decode'] = {
          width: WIDTH,
          height: HEIGHT,
          mismatchPixels,
          maxChannelDelta,
          samples: {
            background: pixelAtBytes(decoded, WIDTH, 8, 8),
            sprite1TL: pixelAtBytes(decoded, WIDTH, 40, 40),
          },
        };
        pushCheck(
          'screenshot.decode-matches-readpixels',
          mismatchPixels === 0,
          { decodedPixels: WIDTH * HEIGHT, mismatchPixels: 0, tolerance: TOLERANCE },
          { decodedPixels: WIDTH * HEIGHT, mismatchPixels, maxChannelDelta },
          'PNG decoded via createImageBitmap + OffscreenCanvas 2D getImageData matches readPixels (±1)',
        );
      }
    } catch (decodeError) {
      pushCheck(
        'screenshot.decode-matches-readpixels',
        false,
        { decoded: true, mismatches: 0 },
        { decoded: false, error: errorMessage(decodeError) },
        'PNG decode verification threw',
      );
    }

    const finalState = getState();
    const inputSnapshot: DemoInputSnapshot = finalState.input;

    const cleanup = cleanupResources(rt);
    const cleanupPass =
      cleanup.destroyErrors.length === 0 &&
      cleanup.glErrors.length === 0 &&
      cleanup.destroyedCount > 0 &&
      cleanup.batchDisposed;
    pushCheck(
      'resources.cleanup',
      cleanupPass,
      { destroyErrors: [], glErrors: [], destroyedCount: '> 0', batchDisposed: true },
      cleanup,
      'explicit release: input unbind, engine.dispose, batch.dispose, textures, screen target; no GL errors',
    );

    const browserPlatform = getBrowserPlatformInfo(rt);
    const engineInfo: DemoEngineInfo = {
      state: rt.engine.state,
      loopFrames: rt.engine.loop.frameCount,
      engineTicks: rt.engineRenderCalls,
      framesRendered: rt.framesRendered,
      passExecutions: rt.passExecutions,
      lastExecuted: rt.lastGraphReport?.executed ?? [],
    };

    const allPass = checks.length > 0 && checks.every((check) => check.pass);
    const result: DemoPageResult = {
      ok: error === undefined && allPass,
      checks: [...checks],
      glRenderer: rt.glRenderer,
      glVersion: rt.glVersion,
      ...(error === undefined ? {} : { error }),
      ...(Object.keys(pixelResults).length > 0 ? { pixelResults } : {}),
      browserPlatform,
      engine: engineInfo,
      renderStats: rt.lastRenderStats,
      batchTotals: rt.batch.getStats(),
      input: { delivery: rt.delivery, final: inputSnapshot },
      screenshot: {
        bytes: png.byteLength,
        width: header.width,
        height: header.height,
        pngSignatureOk: header.signatureOk,
        bitDepth: header.bitDepth,
        colorType: header.colorType,
        decodedPixelsMatch,
        decodedMismatchPixels,
      },
      shader: rt.shaderInfo,
    };
    rt.finalResult = result;
    setResult(result);
    return result;
  } catch (errorObject) {
    error = errorMessage(errorObject);
  }

  const failure: DemoPageResult = {
    ok: false,
    checks: [...checks],
    glRenderer: rt.glRenderer,
    glVersion: rt.glVersion,
    error,
    ...(Object.keys(pixelResults).length > 0 ? { pixelResults } : {}),
  };
  rt.finalResult = failure;
  setResult(failure);
  return failure;
}

function setResult(result: DemoPageResult): void {
  (globalThis as unknown as GlobalBrowserScope).__VENTO_WEB_2D_DEMO_RESULT__ = result;
}

// ── Main bootstrap ───────────────────────────────────────────────────────────

async function bootstrap(): Promise<void> {
  // BrowserPlatform reads window / document / navigator / localStorage / fetch from globalThis.
  const platform = new BrowserPlatform();
  const canvas = platform.graphics.getScreenCanvas() as CanvasElementLike;
  canvas.width = WIDTH;
  canvas.height = HEIGHT;

  const graphicsContext = platform.graphics.createGraphicsContext(canvas, 'webgl2', {
    antialias: false,
    alpha: true,
    preserveDrawingBuffer: true,
  });
  if (graphicsContext === null) {
    throw new Error('BrowserPlatform.createGraphicsContext(canvas, "webgl2") returned null');
  }
  const gl = graphicsContext.raw as WebGL2Context;
  if (gl.isContextLost()) throw new Error('WebGL2 context is lost before device creation');
  const probed = probeRenderer(gl);
  pixelResults['diagnostic.webgl-buffer-single-target'] = probeWebGLBufferTargetRule(gl);
  const device = new WebGL2GraphicsDevice(gl);
  const screenTarget = device.getScreenRenderTarget();

  // Generated shader bundle injected by the driver at bundle time (no hand-written GLSL).
  const bundle: unknown = __VENTO_SPRITE_SHADER__;
  if (!isRecord(bundle)) throw new Error('__VENTO_SPRITE_SHADER__ define is missing or not an object');
  const bundleFiles = (bundle as { readonly files?: unknown }).files;
  if (!isRecord(bundleFiles)) throw new Error('__VENTO_SPRITE_SHADER__.files must be an object');
  const files: Record<string, string> = {};
  for (const [key, value] of Object.entries(bundleFiles)) {
    if (typeof value === 'string') files[key] = value;
  }
  const shader: SpriteBatchShader = spriteBatchShaderFromGenerated(
    (bundle as { readonly meta?: unknown }).meta,
    files,
  );
  const shaderInfo: NonNullable<DemoPageResult['shader']> = {
    vertexBytes: shader.vertexCode.length,
    fragmentBytes: shader.fragmentCode.length,
    vertexEntryPoint: shader.vertexEntryPoint ?? null,
    fragmentEntryPoint: shader.fragmentEntryPoint ?? null,
    vertexUniformBlocks: shader.vertexBindings.uniformBlocks.length,
    fragmentTextures: shader.fragmentBindings.textures.length,
  };
  pushCheck(
    'shader.generated-bundle',
    shaderInfo.vertexBytes > 0 &&
      shaderInfo.fragmentBytes > 0 &&
      shaderInfo.vertexUniformBlocks === 1 &&
      shaderInfo.fragmentTextures === 1,
    { vertexBytes: '> 0', fragmentBytes: '> 0', vertexUniformBlocks: 1, fragmentTextures: 1 },
    shaderInfo,
    'sprite-batch shader constructed via spriteBatchShaderFromGenerated(meta, files) from __VENTO_SPRITE_SHADER__',
  );

  function createTexture(label: string, pattern: (x: number, y: number) => Rgba): TextureHandle {
    const topDown = topDownTextureData(pattern);
    const upload = reverseRows(topDown, TEXTURE_SIZE, TEXTURE_SIZE);
    const handle = device.createTexture({
      label,
      width: TEXTURE_SIZE,
      height: TEXTURE_SIZE,
      format: 'RGBA8',
      usage: ['sampled'],
    });
    device.writeTexture(handle, upload);
    return handle;
  }

  const textureA = createTexture('demo-texture-a-quadrants', texturePatternA);
  const textureB = createTexture('demo-texture-b-checker', texturePatternB);

  const camera = new OrthographicCamera2D({
    position: { x: WIDTH / 2, y: HEIGHT / 2 },
    zoom: 1,
    viewportWidth: WIDTH,
    viewportHeight: HEIGHT,
  });
  const batch = new SpriteBatch(device, { shader, maxSpritesPerDraw: 2048, label: 'demo-sprite-batch' });

  const inputState = new InputState();
  const unbindInput = bindPlatformInput(platform.input, inputState);

  const scenePass: RenderPass = {
    name: 'scene',
    target: screenTarget,
    inputs: [],
    enabled: true,
    clearColor: [CLEAR_COLOR[0], CLEAR_COLOR[1], CLEAR_COLOR[2], CLEAR_COLOR[3]],
    execute(context) {
      const rt = runtime;
      if (rt === null) return;
      rt.passExecutions += 1;
      rt.lastRenderStats = rt.batch.render(context.passEncoder, rt.camera);
    },
  };
  const graph = new RenderGraph().addPass(scenePass);

  const renderer: EngineRenderer = {
    render() {
      const rt = runtime;
      if (rt === null) return;
      rt.engineRenderCalls += 1;
      try {
        applyHeldCameraInput(rt);
        buildSprites(rt);
        rt.lastGraphReport = graph.execute(device);
        rt.framesRendered += 1;
        const frameErrors = drainGlErrors(gl);
        if (frameErrors.length > 0) observedGlErrors.push(...frameErrors);
      } finally {
        // ADR-0023: clear per-frame edges / events after consuming input for this frame.
        rt.inputState.endFrame();
      }
    },
  };

  const engine = new Engine({
    platform,
    renderer,
    loop: { fixedStepMs: 1000 / 60 },
    logSink: { write(): void {} },
  });

  const rt: Runtime = {
    platform,
    canvas,
    glContextKind: graphicsContext.kind,
    gl,
    device,
    screenTarget,
    textureA,
    textureB,
    camera,
    batch,
    graph,
    engine,
    inputState,
    unbindInput,
    glRenderer: probed.renderer,
    glVersion: probed.version,
    shaderInfo,
    engineRenderCalls: 0,
    passExecutions: 0,
    framesRendered: 0,
    lastRenderStats: null,
    lastGraphReport: null,
    testClockMs: platform.clock.now(),
    screenshotBytes: null,
    delivery: 'pending',
    cleanupDone: false,
    finalResult: null,
  };
  runtime = rt;

  // Deterministic boot: start() exercises the real rAF scheduling path, then pause() cancels it;
  // manual engine.step() drives frames so headless tests never race with requestAnimationFrame.
  engine.start();
  engine.pause();
  stepRuntime(rt, 2);

  recordInitialChecks(rt);

  // Diagnostic probe: non-indexed draw with the same generated shader isolates camera clip-Y
  // from the SpriteBatch/device indexed-draw failure; then restore one normal scene frame.
  try {
    runOrientationProbe({ device, gl, screenTarget, texture: textureA, camera, shader });
  } catch (probeError) {
    pushCheck(
      'camera.orientation-probe',
      false,
      { sprite1TL: BLUE, sprite1TR: RED, sprite1BL: GREEN, sprite1BR: WHITE, glErrors: [] },
      { error: errorMessage(probeError) },
      'camera orientation probe threw before producing pixels',
    );
  }
  stepRuntime(rt, 1);
}

function stepRuntime(rt: Runtime, count = 1): void {
  const n = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  for (let i = 0; i < n; i += 1) {
    rt.testClockMs += 16;
    rt.engine.step(rt.testClockMs);
  }
}

function createApi(): DemoTestApi {
  const api: DemoTestApi = {
    getState,
    getCanvasRect(): CanvasRectLike | null {
      return runtime === null ? null : getCanvasRect(runtime);
    },
    pause(): void {
      if (runtime !== null) runtime.engine.pause();
    },
    resume(): void {
      if (runtime !== null) runtime.engine.resume();
    },
    step(count = 1): void {
      if (runtime !== null) stepRuntime(runtime, count);
    },
    baselineCamera(): void {
      const rt = requireRuntime();
      cameraBaseline = {
        cameraX: rt.camera.position.x,
        cameraY: rt.camera.position.y,
        width: WIDTH,
        height: HEIGHT,
        pixels: readFullPixels(rt),
      };
    },
    verifyKeyDown(code: string): void {
      const rt = requireRuntime();
      lastKeyCode = code;
      const down = rt.inputState.isKeyDown(code);
      const pressed = rt.inputState.wasKeyPressed(code);
      const released = rt.inputState.wasKeyReleased(code);
      pushCheck(
        'input.key-down-edge',
        down && pressed && !released,
        { code, keyDown: true, wasPressed: true, wasReleased: false },
        { code, keyDown: down, wasPressed: pressed, wasReleased: released },
        'keydown delivered to BrowserPlatform window listener → InputState pressed edge',
      );
    },
    verifyKeyHeldAfterStep(code: string): void {
      const rt = requireRuntime();
      const down = rt.inputState.isKeyDown(code);
      const pressed = rt.inputState.wasKeyPressed(code);
      const released = rt.inputState.wasKeyReleased(code);
      pushCheck(
        'input.key-held-after-step',
        down && !pressed && !released,
        { code, keyDown: true, wasPressed: false, wasReleased: false },
        { code, keyDown: down, wasPressed: pressed, wasReleased: released },
        'endFrame() clears pressed edge while keeping keyDown across frames',
      );
    },
    verifyKeyUp(code: string): void {
      const rt = requireRuntime();
      const down = rt.inputState.isKeyDown(code);
      const released = rt.inputState.wasKeyReleased(code);
      const pressed = rt.inputState.wasKeyPressed(code);
      pushCheck(
        'input.key-up-edge',
        !down && released && !pressed,
        { code, keyDown: false, wasReleased: true, wasPressed: false },
        { code, keyDown: down, wasReleased: released, wasPressed: pressed },
        'keyup delivered to BrowserPlatform window listener → InputState released edge',
      );
    },
    verifyKeyUpCleared(code: string): void {
      const rt = requireRuntime();
      const down = rt.inputState.isKeyDown(code);
      const released = rt.inputState.wasKeyReleased(code);
      pushCheck(
        'input.key-up-cleared',
        !down && !released,
        { code, keyDown: false, wasReleased: false },
        { code, keyDown: down, wasReleased: released },
        'endFrame() clears released edge after keyup step',
      );
    },
    verifyCameraAfterStep(dx: number, dy: number): void {
      const rt = requireRuntime();
      if (lastKeyCode !== null) {
        const down = rt.inputState.isKeyDown(lastKeyCode);
        const pressed = rt.inputState.wasKeyPressed(lastKeyCode);
        pushCheck(
          'input.key-held-after-step',
          down && !pressed,
          { code: lastKeyCode, keyDown: true, wasPressed: false },
          { code: lastKeyCode, keyDown: down, wasPressed: pressed },
          'held key stays down after frame; pressed edge cleared by endFrame()',
        );
      }
      recordCameraChecks(rt, dx, dy);
    },
    baselinePointer(): void {
      const rt = requireRuntime();
      pointerBaseline = {
        width: WIDTH,
        height: HEIGHT,
        pixels: readFullPixels(rt),
        rect: getCanvasRect(rt),
      };
    },
    verifyPointerDown(clientX: number, clientY: number): void {
      recordPointerDownChecks(requireRuntime(), clientX, clientY);
    },
    verifyPointerAfterDownStep(): void {
      const rt = requireRuntime();
      recordPointerDownStepChecks(rt);
    },
    verifyPointerMove(clientX: number, clientY: number): void {
      recordPointerMoveChecks(requireRuntime(), clientX, clientY);
    },
    verifyPointerUp(clientX: number, clientY: number): void {
      recordPointerUpChecks(requireRuntime(), clientX, clientY);
    },
    verifyPointerAfterUpStep(): void {
      recordPointerUpStepChecks(requireRuntime());
    },
    setInputDelivery(delivery: string): void {
      if (runtime !== null) runtime.delivery = delivery;
    },
    finalize,
  };
  return api;
}

const api = createApi();
(globalThis as unknown as GlobalBrowserScope).__VENTO_WEB_2D_DEMO__ = api;

void bootstrap().catch((errorObject: unknown) => {
  const message = errorMessage(errorObject);
  fatalError = message;
  console.error(`[web-2d-demo] fatal: ${message}`);
  if (errorObject instanceof Error && typeof errorObject.stack === 'string') {
    console.error(errorObject.stack);
  }
  if (runtime === null) {
    const failure: DemoPageResult = {
      ok: false,
      checks: [...checks],
      glRenderer: null,
      glVersion: null,
      error: message,
      ...(Object.keys(pixelResults).length > 0 ? { pixelResults } : {}),
    };
    setResult(failure);
  }
});
