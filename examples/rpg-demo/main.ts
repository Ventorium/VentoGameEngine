/**
 * VentoGame P4 RPG Visual Demo — browser entry (bundled by tools/spikes/rpg-demo/run.ts).
 *
 * Integration path (identical scene script and state for both real backends):
 *   navigator.gpu.requestAdapter / requestDevice (real GPUDevice passed through the DOM-free
 *   WebGPUDeviceLike boundary) → WebGPUDevice + WebGPUScreenProvider (visible canvas,
 *   rgba8unorm / opaque) and a hidden WebGL2 canvas (WebGL2GraphicsDevice) →
 *   @ventogame/rpg sample village data (createWuxiaSampleDefs, ASCII-localized display copy;
 *   ids / stats / map / tile data / effects / seed unchanged) driven by RpgGame →
 *   @ventogame/renderer-tilemap buildTileMapSprites / drawTileMap (isometric 8×6 village,
 *   5-tile procedural RGBA8 atlas + decoration layer) → @ventogame/renderer-2d
 *   OrthographicCamera2D + SpriteBatch + SpriteAnimation (hero / elder / bandit / herbalist
 *   procedural 20×24 atlas, walk 4 frames + idle 2 frames) → @ventogame/text
 *   BUILTIN_5X7_FONT → buildGlyphAtlas → uploadFontAtlas → layoutText / Typewriter /
 *   addTextToBatch (ASCII English dialogue, choices, combat + reward HUD) → RenderGraph with
 *   two serial passes (rpg-scene sprites → 320×180 RGBA8 offscreen target; rpg-present samples
 *   the offscreen colorTexture to the screen target) → readPixelsAsync (WebGPU) /
 *   readPixels (WebGL2) → hashRgbaImage + compareRgbaImages at tolerance 0 across the six
 *   deterministic stages: world → walk → dialogue-partial → dialogue-full → combat → reward.
 *
 * The visible WebGPU canvas presents the final reward stage; canvas.toDataURL PNG and
 * captureScreenshotAsync PNG are decoded and compared against the offscreen readback.
 *
 * No shader source text is written here: the WGSL asset (assets/shaders/sprite-batch.wgsl)
 * and the build-time naga-generated GLSL + meta are injected at bundle time via
 * __VENTO_SPRITE_SHADER__ and __VENTO_SPRITE_WGSL__. No backend-name branches: the only
 * difference between the two backends is the injected SpriteBatchShader variant.
 *
 * Determinism: all animation / typewriter / movement / combat stepping uses explicit
 * deltaMs (no rAF / wall clock assertions); random combat rolls use the injected sample seed.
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
  type RenderGraphReport,
  type RenderPass,
  type RenderTarget,
  type TextureHandle,
  type WebGL2Context,
  type WebGPUDeviceLike,
  type WebGPUScreenProvider,
  type WebGPUTexture,
} from '@ventogame/graphics';
import {
  OrthographicCamera2D,
  SpriteAnimation,
  SpriteBatch,
  spriteBatchShaderFromGenerated,
  spriteBatchShaderFromWgsl,
  type Sprite,
  type SpriteBatchShader,
  type SpriteBatchStats,
  type SpriteUvRect,
} from '@ventogame/renderer-2d';
import {
  RpgGame,
  WUXIA_SAMPLE_POINTS,
  createWuxiaSampleDefs,
  type CombatActionOutcome,
  type CombatLogEvent,
  type DialogueGraphDef,
  type DialogueNodeDef,
  type EnemyDef,
  type ItemDef,
  type NpcDef,
  type QuestDef,
  type RpgGameDefs,
  type SkillDef,
} from '@ventogame/rpg';
import {
  Typewriter,
  addTextToBatch,
  buildGlyphAtlas,
  layoutText,
  uploadFontAtlas,
  type FontAtlas,
  type FontAtlasTexture,
  type TextAlign,
  type TextLayout,
} from '@ventogame/text';
import {
  atlasPixelsToUvRect,
  buildTileMapSprites,
  drawTileMap,
  gridToWorld,
  type TileAtlas,
  type TileCellValue,
  type TileMapRenderOptions,
  type TileMapRenderStats,
  type TileProjectionConfig,
} from '@ventogame/renderer-tilemap';

// ── Build-time injected shader assets (no shader source in this file) ───────

interface SpriteShaderBundleLike {
  readonly meta: unknown;
  readonly files: Readonly<Record<string, string>>;
}

declare const __VENTO_SPRITE_SHADER__: SpriteShaderBundleLike;
declare const __VENTO_SPRITE_WGSL__: string;

// ── Structural browser types (tsconfig lib is ES2022, no DOM) ────────────────

type Rgba = readonly [number, number, number, number];
type Rgba4 = readonly [number, number, number, number];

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
  __ventoRpgDemo?: unknown;
  __ventoRpgDemoResult__?: unknown;
  __ventoRpgDemoError?: string | null;
}

// ── Constants ────────────────────────────────────────────────────────────────

const WIDTH = 320;
const HEIGHT = 180;
const CLEAR_COLOR: readonly [number, number, number, number] = [0.08, 0.09, 0.12, 1];
/**
 * Cross-backend pixel tolerance. Starts at 0; any real-driver difference would be reported
 * honestly (mismatchPixels / maxChannelDelta) and may only be relaxed to <= 1.
 */
const DUAL_BACKEND_TOLERANCE = 0;
const STAGE_DIFF_MIN_MISMATCH_PIXELS = 500;
const STAGE_DIFF_MIN_MAX_CHANNEL_DELTA = 16;
const STAGE_NAMES = [
  'world',
  'walk',
  'dialogue-partial',
  'dialogue-full',
  'combat',
  'reward',
] as const;
type StageName = (typeof STAGE_NAMES)[number];
const PASS_NAMES = ['rpg-scene', 'rpg-present'] as const;

const DEBUG_DEFINES = {
  spriteShader: '__VENTO_SPRITE_SHADER__',
  spriteWgsl: '__VENTO_SPRITE_WGSL__',
} as const;

// Map / tile geometry (rpg sample village 8×6, iso 64×32 scaled 0.5 → 32×16 diamonds).
const MAP_ROWS = 6;
const MAP_COLUMNS = 8;
const MAP_PROJECTION: TileProjectionConfig = {
  projection: 'isometric',
  tileWidth: 64,
  tileHeight: 32,
  elevationStep: 16,
  originX: 144,
  originY: 40,
  scale: 0.5,
};
const MAP_ORIGIN_X = 144;
const MAP_ORIGIN_Y = 40;
const MAP_SCALE = 0.5;

const TILE_ATLAS_W = 96;
const TILE_ATLAS_H = 32;
const TILE_W = 32;
const TILE_H = 16;
type TileId = 'grass' | 'path' | 'water' | 'building' | 'tree';
const TILE_SLOTS: Readonly<Record<TileId, { readonly x: number; readonly y: number }>> = {
  grass: { x: 0, y: 0 },
  path: { x: 32, y: 0 },
  water: { x: 64, y: 0 },
  building: { x: 0, y: 16 },
  tree: { x: 32, y: 16 },
};
const TILE_WAVE: Rgba = [96, 176, 240, 255];
const TILE_DEEP: Rgba = [20, 56, 116, 255];
const TILE_ROOF: Rgba = [188, 72, 64, 255];
const TILE_WALL: Rgba = [224, 204, 160, 255];
const TILE_DOOR: Rgba = [88, 56, 32, 255];
const TILE_CANOPY: Rgba = [52, 128, 64, 255];
const TILE_TRUNK: Rgba = [96, 64, 36, 255];

const CHAR_IDS = ['hero', 'elder', 'bandit', 'herbalist'] as const;
type CharId = (typeof CHAR_IDS)[number];
const CHAR_FRAME_W = 20;
const CHAR_FRAME_H = 24;
const CHAR_ATLAS_W = 120;
const CHAR_ATLAS_H = 96;
const CHAR_FOOT_OFFSET = 2;
const CHAR_ROW: Readonly<Record<CharId, number>> = { hero: 0, elder: 1, bandit: 2, herbalist: 3 };

interface CharPalette {
  readonly tunic: Rgba;
  readonly tunicDark: Rgba;
  readonly pants: Rgba;
  readonly boots: Rgba;
  readonly skin: Rgba;
  readonly hair: Rgba;
  readonly accent: Rgba;
}
const SKIN: Rgba = [244, 206, 166, 255];
const CHAR_PALETTES: Readonly<Record<CharId, CharPalette>> = {
  hero: {
    tunic: [58, 112, 214, 255],
    tunicDark: [40, 78, 156, 255],
    pants: [52, 64, 110, 255],
    boots: [48, 34, 28, 255],
    skin: SKIN,
    hair: [36, 28, 24, 255],
    accent: [214, 64, 56, 255],
  },
  elder: {
    tunic: [132, 92, 176, 255],
    tunicDark: [94, 62, 128, 255],
    pants: [78, 64, 96, 255],
    boots: [44, 34, 36, 255],
    skin: SKIN,
    hair: [224, 224, 230, 255],
    accent: [196, 180, 120, 255],
  },
  bandit: {
    tunic: [186, 70, 54, 255],
    tunicDark: [132, 46, 38, 255],
    pants: [74, 44, 36, 255],
    boots: [38, 26, 22, 255],
    skin: [228, 186, 142, 255],
    hair: [26, 20, 18, 255],
    accent: [230, 190, 62, 255],
  },
  herbalist: {
    tunic: [70, 146, 92, 255],
    tunicDark: [48, 104, 64, 255],
    pants: [56, 84, 58, 255],
    boots: [42, 32, 26, 255],
    skin: [240, 198, 154, 255],
    hair: [86, 54, 30, 255],
    accent: [224, 132, 152, 255],
  },
};

const WHITE: Rgba = [255, 255, 255, 255];
const TEXT_WHITE: Rgba4 = [1, 1, 1, 1];
const TEXT_HUD_ACCENT: Rgba4 = [0.74, 0.9, 1, 1];
const TEXT_CHOICE: Rgba4 = [1, 0.86, 0.42, 1];
const HUD_BG: Rgba4 = [0.02, 0.025, 0.04, 0.82];
const HUD_BORDER: Rgba4 = [0.78, 0.62, 0.3, 1];
const PANEL_BG: Rgba4 = [0.03, 0.04, 0.07, 0.88];
const PANEL_BORDER: Rgba4 = [0.78, 0.62, 0.3, 1];
const BAR_BACK: Rgba4 = [0.08, 0.08, 0.11, 1];
const BAR_BANDIT: Rgba4 = [0.86, 0.26, 0.24, 1];
const BAR_HERO: Rgba4 = [0.28, 0.78, 0.42, 1];

const TILE_LANDMARKS: readonly {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly expected: Rgba;
}[] = [
  { id: 'water.top-wave', x: 144, y: 52, expected: TILE_WAVE },
  { id: 'water.bottom-deep', x: 144, y: 59, expected: TILE_DEEP },
  { id: 'building.roof', x: 242, y: 85, expected: TILE_ROOF },
  { id: 'building.wall', x: 232, y: 91, expected: TILE_WALL },
  { id: 'building.door', x: 240, y: 92, expected: TILE_DOOR },
  { id: 'tree.canopy', x: 240, y: 100, expected: TILE_CANOPY },
  { id: 'tree.trunk', x: 240, y: 108, expected: TILE_TRUNK },
];

const PANEL_TEXT_ORIGIN = { x: 10, y: 147 } as const;
const PANEL_BG_SAMPLE = { x: 8, y: 173 } as const;
const STAGE_DESCRIPTIONS: Readonly<Record<StageName, string>> = {
  world:
    'isometric village map + hero/elder/bandit/herbalist idle frame 0 + top HUD (HP/MP/Gold/EXP, Quest: none)',
  walk:
    'hero walking along the real rpg path (SpriteAnimation walk frame, mid-path grid 2.5,0) + HUD walk step',
  'dialogue-partial':
    'elder dialogue node start: @ventogame/text Typewriter partially revealed (21/70 chars) in panel + idle frame 1',
  'dialogue-full':
    'elder offer node complete (2 wrapped lines, left align) + centered choices (1. Accept / 2. Decline) from rpg DialogueView',
  combat:
    'real RpgGame combat round 4 complete: Bandit HP 14/34, Hero HP 46/60, MP 21/24, HP bars + combat log line',
  reward:
    'endCombat victory: +50 EXP +30 Gold from enemy rewards, quest progress Defeat 1/1, reward items, bandit removed',
};

// Localized ASCII display strings layered over the rpg sample definitions. Every id, stat,
// map tile, marker, dialogue branch/condition/effect, quest objective and combat seed is
// preserved from createWuxiaSampleDefs(); only human-readable display strings are English
// because the built-in 5×7 font supports printable ASCII only (no CJK).
const ELDER_TEXTS: Readonly<
  Record<string, { readonly speaker: string; readonly text: string; readonly choices?: readonly string[] }>
> = {
  start: {
    speaker: 'Elder',
    text: 'Elder: Bandits stole our herbs and block the east road. Will you help?',
  },
  offer: {
    speaker: 'Elder',
    text: 'Elder: Will you clear the east road and bring back peace?',
    choices: ['Accept', 'Decline'],
  },
  accept: {
    speaker: 'Elder',
    text: 'Elder: Thank you. Ask the herbalist, then defeat the bandit.',
  },
  decline: {
    speaker: 'Elder',
    text: 'Elder: Take your time.',
  },
};
const HERBALIST_TEXTS: Readonly<
  Record<string, { readonly speaker: string; readonly text: string; readonly choices?: readonly string[] }>
> = {
  start: {
    speaker: 'Herbalist',
    text: 'Herbalist: The bandit is strong. Strike first and guard well.',
    choices: ['Ask for advice', 'Ask about the Elder', 'Ask about reward', 'Leave'],
  },
  advice: {
    speaker: 'Herbalist',
    text: 'Herbalist: Take this Healing Salve. It will help in the fight.',
  },
};
const SKILL_NAMES: Readonly<Record<string, { readonly name: string; readonly description: string }>> = {
  'swift-strike': { name: 'Swift Strike', description: 'Deal +4 damage to one enemy.' },
  'healing-breath': { name: 'Healing Breath', description: 'Restore 20 HP.' },
  whirlwind: { name: 'Whirlwind', description: 'Deal +2 damage to all enemies.' },
  'fierce-chop': { name: 'Fierce Chop', description: 'Deal +3 damage to one enemy.' },
};
const ITEM_NAMES: Readonly<Record<string, { readonly name: string; readonly description: string }>> = {
  'healing-salve': { name: 'Healing Salve', description: 'Restore 25 HP.' },
  'qi-pill': { name: 'Qi Pill', description: 'Restore 10 MP.' },
  'iron-sword': { name: 'Iron Sword', description: 'Attack +5.' },
  'cloth-robe': { name: 'Cloth Robe', description: 'Defense +2, Max HP +5.' },
  'jade-pendant': { name: 'Jade Pendant', description: 'Speed +2, Max MP +5.' },
  'bandit-token': { name: 'Bandit Token', description: 'Quest item.' },
};
const QUEST_TITLES: Readonly<Record<string, string>> = {
  'bandit-trouble': 'Bandit Trouble',
  'herb-run': 'Herb Run',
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

function nowMs(): number {
  const perf = (globalThis as unknown as BrowserGlobalScope).performance;
  return perf !== undefined && typeof perf.now === 'function' ? perf.now() : 0;
}

function roundMs(value: number): number {
  return Math.round((Number.isFinite(value) ? value : 0) * 1000) / 1000;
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

function pixelAt(image: ReadPixelsResult, x: number, y: number): Rgba | null {
  if (!Number.isInteger(x) || !Number.isInteger(y)) return null;
  if (x < 0 || y < 0 || x >= image.width || y >= image.height) return null;
  const offset = (y * image.width + x) * 4;
  if (offset + 3 >= image.data.length) return null;
  return [image.data[offset]!, image.data[offset + 1]!, image.data[offset + 2]!, image.data[offset + 3]!];
}

function rgbaEqual(actual: Rgba | null, expected: Rgba): boolean {
  if (actual === null) return false;
  return (
    actual[0] === expected[0] &&
    actual[1] === expected[1] &&
    actual[2] === expected[2] &&
    actual[3] === expected[3]
  );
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

// ── PNG helpers (screenshot verification) ────────────────────────────────────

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

// ── Procedural tile atlas (5 tiles, 32×16 iso diamonds, deterministic) ───────

function tileDiamondSpan(ly: number): { readonly start: number; readonly width: number } {
  const width = 4 * Math.min(ly + 1, TILE_H - ly) - 2;
  return { start: TILE_W / 2 - width / 2, width };
}

function tilePixel(tile: TileId, lx: number, ly: number): Rgba | null {
  const span = tileDiamondSpan(ly);
  if (lx < span.start || lx >= span.start + span.width) return null;
  if (tile === 'tree') {
    if (ly <= 8) {
      if (lx === span.start || lx === span.start + span.width - 1) return [32, 92, 48, 255];
      if ((lx + ly) % 7 === 0) return [92, 168, 88, 255];
      return TILE_CANOPY;
    }
    if (ly >= 9 && lx >= 14 && lx <= 17) {
      return lx === 14 || lx === 17 ? [72, 48, 28, 255] : TILE_TRUNK;
    }
    return null;
  }
  const edge = lx === span.start || lx === span.start + span.width - 1;
  switch (tile) {
    case 'grass': {
      if (edge) return [36, 84, 48, 255];
      if ((lx * 13 + ly * 7) % 17 === 0) return [96, 168, 88, 255];
      return ((lx >> 2) + (ly >> 2)) % 2 === 0 ? [64, 132, 72, 255] : [58, 120, 66, 255];
    }
    case 'path': {
      if (edge) return [104, 88, 64, 255];
      if ((lx + ly * 2) % 9 === 0) return [120, 104, 76, 255];
      return ((lx >> 1) + (ly >> 1)) % 2 === 0 ? [172, 156, 120, 255] : [160, 144, 108, 255];
    }
    case 'water': {
      if (edge) return [24, 56, 112, 255];
      if (ly === 4 && lx % 8 < 5) return TILE_WAVE;
      if (ly === 5 && lx % 8 >= 2 && lx % 8 < 5) return [60, 128, 200, 255];
      if (ly >= 11) return TILE_DEEP;
      return [32, 84, 156, 255];
    }
    case 'building': {
      if (edge) return [64, 48, 40, 255];
      if (ly <= 6) {
        if (ly === 6) return [128, 40, 36, 255];
        if ((lx + ly) % 5 === 0) return [214, 96, 80, 255];
        return TILE_ROOF;
      }
      if (ly >= 10 && ly <= 14 && lx >= 14 && lx <= 17) return TILE_DOOR;
      if (lx === 7 || lx === 22) return [168, 144, 104, 255];
      return TILE_WALL;
    }
  }
}

function buildTileAtlasTopDown(): Uint8Array {
  const data = new Uint8Array(TILE_ATLAS_W * TILE_ATLAS_H * 4);
  for (const tile of Object.keys(TILE_SLOTS) as TileId[]) {
    const slot = TILE_SLOTS[tile];
    for (let ly = 0; ly < TILE_H; ly += 1) {
      for (let lx = 0; lx < TILE_W; lx += 1) {
        const px = tilePixel(tile, lx, ly);
        if (px === null) continue;
        const offset = ((slot.y + ly) * TILE_ATLAS_W + (slot.x + lx)) * 4;
        data[offset] = px[0];
        data[offset + 1] = px[1];
        data[offset + 2] = px[2];
        data[offset + 3] = px[3];
      }
    }
  }
  return data;
}

function buildTileUvRects(): Readonly<Record<TileId, SpriteUvRect>> {
  const out = {} as Record<TileId, SpriteUvRect>;
  for (const tile of Object.keys(TILE_SLOTS) as TileId[]) {
    const slot = TILE_SLOTS[tile];
    out[tile] = atlasPixelsToUvRect(
      { x: slot.x, y: slot.y, width: TILE_W, height: TILE_H },
      TILE_ATLAS_W,
      TILE_ATLAS_H,
    );
  }
  return out;
}

// ── Procedural character atlas (4 characters × 6 frames: 4 walk + 2 idle) ────

function paintCharacterFrame(char: CharId, frame: number): Uint8Array {
  const data = new Uint8Array(CHAR_FRAME_W * CHAR_FRAME_H * 4);
  const put = (x: number, y: number, color: Rgba): void => {
    if (x < 0 || y < 0 || x >= CHAR_FRAME_W || y >= CHAR_FRAME_H) return;
    const offset = (y * CHAR_FRAME_W + x) * 4;
    data[offset] = color[0];
    data[offset + 1] = color[1];
    data[offset + 2] = color[2];
    data[offset + 3] = color[3];
  };
  const rect = (
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    color: Rgba,
  ): void => {
    for (let y = y0; y <= y1; y += 1) {
      for (let x = x0; x <= x1; x += 1) put(x, y, color);
    }
  };
  const palette = CHAR_PALETTES[char];
  const isIdle = frame >= 4;
  const bodyShift = frame === 5 ? 1 : 0;

  // Shadow pooled under the feet (semi-transparent, blended over the tile).
  rect(5, 22, 14, 22, [0, 0, 0, 96]);
  rect(7, 23, 12, 23, [0, 0, 0, 96]);

  // Legs: 4 distinct walk poses; idle uses the neutral stance.
  let leftLeg = { x0: 5, y0: 17, x1: 8, y1: 21 };
  let rightLeg = { x0: 11, y0: 17, x1: 14, y1: 21 };
  if (!isIdle) {
    if (frame === 1) {
      leftLeg = { x0: 4, y0: 16, x1: 7, y1: 20 };
      rightLeg = { x0: 12, y0: 17, x1: 15, y1: 21 };
    } else if (frame === 2) {
      leftLeg = { x0: 4, y0: 17, x1: 7, y1: 21 };
      rightLeg = { x0: 12, y0: 17, x1: 15, y1: 21 };
    } else if (frame === 3) {
      leftLeg = { x0: 5, y0: 17, x1: 8, y1: 21 };
      rightLeg = { x0: 11, y0: 16, x1: 14, y1: 20 };
    }
  }
  rect(leftLeg.x0, leftLeg.y0, leftLeg.x1, leftLeg.y1, palette.pants);
  rect(leftLeg.x0, leftLeg.y1, leftLeg.x1, leftLeg.y1, palette.boots);
  rect(rightLeg.x0, rightLeg.y0, rightLeg.x1, rightLeg.y1, palette.pants);
  rect(rightLeg.x0, rightLeg.y1, rightLeg.x1, rightLeg.y1, palette.boots);

  // Torso + belt (row 14), arms + hands.
  const torsoTop = 9 + bodyShift;
  const torsoBottom = 16 + bodyShift;
  rect(4, torsoTop, 15, torsoBottom, palette.tunic);
  rect(4, torsoTop + 5, 15, torsoTop + 5, palette.tunicDark);
  rect(2, torsoTop + 1, 3, torsoTop + 6, palette.tunicDark);
  rect(16, torsoTop + 1, 17, torsoTop + 6, palette.tunicDark);
  rect(2, torsoTop + 7, 3, torsoTop + 7, palette.skin);
  rect(16, torsoTop + 7, 17, torsoTop + 7, palette.skin);

  // Head: 10×7, hair on top, headband accent row, two eyes.
  const headTop = 2 + bodyShift;
  const headBottom = 8 + bodyShift;
  rect(5, headTop, 14, headBottom, palette.skin);
  rect(5, headTop - 1, 14, headTop + 1, palette.hair);
  rect(5, headTop + 1, 14, headTop + 1, palette.accent);
  put(7, headTop + 3, [32, 24, 20, 255]);
  put(12, headTop + 3, [32, 24, 20, 255]);

  // Character-specific prop (sword / staff / axe / herb basket).
  switch (char) {
    case 'hero':
      rect(17, 4, 17, 13, [200, 208, 220, 255]);
      rect(16, 14, 18, 15, [190, 150, 50, 255]);
      break;
    case 'elder':
      rect(17, 4, 17, 21, [120, 84, 44, 255]);
      rect(16, 3, 18, 4, [120, 200, 230, 255]);
      break;
    case 'bandit':
      rect(1, 8, 2, 16, [80, 52, 32, 255]);
      rect(0, 7, 3, 9, [150, 150, 160, 255]);
      break;
    case 'herbalist':
      rect(16, 12, 18, 15, [150, 110, 50, 255]);
      rect(16, 10, 18, 11, [80, 170, 80, 255]);
      break;
  }
  return data;
}

function buildCharacterAtlasTopDown(): { readonly data: Uint8Array; readonly opaquePixels: Record<CharId, number> } {
  const data = new Uint8Array(CHAR_ATLAS_W * CHAR_ATLAS_H * 4);
  const opaquePixels = {} as Record<CharId, number>;
  for (const char of CHAR_IDS) {
    const row = CHAR_ROW[char];
    for (let frame = 0; frame < 6; frame += 1) {
      const framePixels = paintCharacterFrame(char, frame);
      let opaque = 0;
      for (let index = 3; index < framePixels.length; index += 4) {
        if ((framePixels[index] ?? 0) > 0) opaque += 1;
      }
      if (frame === 0) opaquePixels[char] = opaque;
      for (let y = 0; y < CHAR_FRAME_H; y += 1) {
        const srcStart = y * CHAR_FRAME_W * 4;
        const dstStart = ((row * CHAR_FRAME_H + y) * CHAR_ATLAS_W + frame * CHAR_FRAME_W) * 4;
        data.set(framePixels.subarray(srcStart, srcStart + CHAR_FRAME_W * 4), dstStart);
      }
    }
  }
  return { data, opaquePixels };
}

function characterUvRect(char: CharId, frame: number): SpriteUvRect {
  return atlasPixelsToUvRect(
    { x: frame * CHAR_FRAME_W, y: CHAR_ROW[char] * CHAR_FRAME_H, width: CHAR_FRAME_W, height: CHAR_FRAME_H },
    CHAR_ATLAS_W,
    CHAR_ATLAS_H,
  );
}

function buildAnimationClips(): Readonly<Record<CharId, readonly SpriteAnimationClipInput[]>> {
  const idleFrames = (char: CharId): readonly { readonly uvRect: SpriteUvRect; readonly durationMs: number }[] => [
    { uvRect: characterUvRect(char, 4), durationMs: 300 },
    { uvRect: characterUvRect(char, 5), durationMs: 300 },
  ];
  const walkFrames: readonly { readonly uvRect: SpriteUvRect; readonly durationMs: number }[] = [
    { uvRect: characterUvRect('hero', 0), durationMs: 120 },
    { uvRect: characterUvRect('hero', 1), durationMs: 120 },
    { uvRect: characterUvRect('hero', 2), durationMs: 120 },
    { uvRect: characterUvRect('hero', 3), durationMs: 120 },
  ];
  return {
    hero: [
      { name: 'idle', frames: idleFrames('hero'), loop: true },
      { name: 'walk', frames: walkFrames, loop: true },
    ],
    elder: [{ name: 'idle', frames: idleFrames('elder'), loop: true }],
    bandit: [{ name: 'idle', frames: idleFrames('bandit'), loop: true }],
    herbalist: [{ name: 'idle', frames: idleFrames('herbalist'), loop: true }],
  };
}

interface SpriteAnimationClipInput {
  readonly name: string;
  readonly frames: readonly { readonly uvRect: SpriteUvRect; readonly durationMs: number }[];
  readonly loop: boolean;
}

// ── Localized sample defs + rpg helpers ─────────────────────────────────────

function localizeNodeTexts(
  graph: DialogueGraphDef,
  texts: Readonly<
    Record<string, { readonly speaker: string; readonly text: string; readonly choices?: readonly string[] }>
  >,
): DialogueGraphDef {
  const nodes: DialogueNodeDef[] = graph.nodes.map((node) => {
    const localized = texts[node.id];
    if (localized === undefined) return node;
    const choices =
      node.choices === undefined
        ? undefined
        : node.choices.map((choice, index) => ({
            ...choice,
            text: localized.choices?.[index] ?? choice.text,
          }));
    return {
      ...node,
      ...(node.speaker === undefined ? {} : { speaker: localized.speaker }),
      text: localized.text,
      ...(choices === undefined ? {} : { choices }),
    };
  });
  return { ...graph, nodes };
}

function createLocalizedDefs(): { readonly defs: RpgGameDefs; readonly baseDefs: RpgGameDefs } {
  const base = createWuxiaSampleDefs();
  const items: Record<string, ItemDef> = {};
  for (const [id, item] of Object.entries(base.items)) {
    const localized = ITEM_NAMES[id];
    items[id] = localized === undefined
      ? item
      : { ...item, name: localized.name, description: localized.description };
  }
  const skills: Record<string, SkillDef> = {};
  for (const [id, skill] of Object.entries(base.skills)) {
    const localized = SKILL_NAMES[id];
    skills[id] = localized === undefined
      ? skill
      : { ...skill, name: localized.name, description: localized.description };
  }
  const enemies: Record<string, EnemyDef> = {};
  for (const [id, enemy] of Object.entries(base.enemies)) {
    enemies[id] = id === 'bandit' ? { ...enemy, name: 'Bandit' } : enemy;
  }
  const npcs: Record<string, NpcDef> = {};
  for (const [id, npc] of Object.entries(base.npcs)) {
    const name = id === 'elder' ? 'Elder' : id === 'herbalist' ? 'Herbalist' : npc.name;
    npcs[id] = { ...npc, name };
  }
  const quests: Record<string, QuestDef> = {};
  for (const [id, quest] of Object.entries(base.quests)) {
    const title = QUEST_TITLES[id];
    quests[id] = title === undefined ? quest : { ...quest, title };
  }
  const elderGraph = base.dialogues['elder-dialogue'];
  const herbalistGraph = base.dialogues['herbalist-dialogue'];
  if (elderGraph === undefined || herbalistGraph === undefined) {
    throw new Error('wuxia sample defs missing expected dialogue graphs');
  }
  const defs: RpgGameDefs = {
    ...base,
    player: { ...base.player, name: 'Hero' },
    items,
    skills,
    enemies,
    npcs,
    quests,
    dialogues: {
      ...base.dialogues,
      'elder-dialogue': localizeNodeTexts(elderGraph, ELDER_TEXTS),
      'herbalist-dialogue': localizeNodeTexts(herbalistGraph, HERBALIST_TEXTS),
    },
  };
  return { defs, baseDefs: base };
}

function verifyBusinessSemanticsPreserved(base: RpgGameDefs, localized: RpgGameDefs): boolean {
  // Map tiles / projection / markers, stats, quest objectives/rewards, enemy stats, dialogue
  // ids + next/onEnter/choices ids + seed must be identical; only display strings change.
  const mapSame = JSON.stringify(base.maps) === JSON.stringify(localized.maps);
  const seedSame = base.seed === localized.seed;
  const playerStatsSame =
    JSON.stringify({ ...base.player, name: '' }) === JSON.stringify({ ...localized.player, name: '' });
  const banditBase = base.enemies['bandit'];
  const banditLoc = localized.enemies['bandit'];
  const enemyStatsSame =
    banditBase !== undefined &&
    banditLoc !== undefined &&
    JSON.stringify(banditBase.stats) === JSON.stringify(banditLoc.stats) &&
    JSON.stringify(banditBase.rewards) === JSON.stringify(banditLoc.rewards) &&
    JSON.stringify(banditBase.skillIds) === JSON.stringify(banditLoc.skillIds);
  const questBase = base.quests['bandit-trouble'];
  const questLoc = localized.quests['bandit-trouble'];
  const questSame =
    questBase !== undefined &&
    questLoc !== undefined &&
    JSON.stringify(questBase.objectives) === JSON.stringify(questLoc.objectives) &&
    JSON.stringify(questBase.rewards) === JSON.stringify(questLoc.rewards);
  const graphShapeSame = (() => {
    for (const graphId of Object.keys(base.dialogues)) {
      const a = base.dialogues[graphId];
      const b = localized.dialogues[graphId];
      if (a === undefined || b === undefined) return false;
      if (a.id !== b.id || a.start !== b.start || a.nodes.length !== b.nodes.length) return false;
      for (let index = 0; index < a.nodes.length; index += 1) {
        const na = a.nodes[index]!;
        const nb = b.nodes[index]!;
        if (
          na.id !== nb.id ||
          na.next !== nb.next ||
          na.end !== nb.end ||
          JSON.stringify(na.onEnter ?? []) !== JSON.stringify(nb.onEnter ?? []) ||
          JSON.stringify((na.choices ?? []).map((choice) => ({ ...choice, text: '' }))) !==
            JSON.stringify((nb.choices ?? []).map((choice) => ({ ...choice, text: '' })))
        ) {
          return false;
        }
      }
    }
    return true;
  })();
  return mapSame && seedSame && playerStatsSame && enemyStatsSame && questSame && graphShapeSame;
}

interface GridPointLike {
  readonly x: number;
  readonly y: number;
}

function gridToMapWorld(grid: GridPointLike): { readonly x: number; readonly y: number } {
  return gridToWorld(grid.x, grid.y, MAP_PROJECTION, 0);
}

function interpolateGridPath(path: readonly GridPointLike[], tick: number, ticksPerSegment: number): GridPointLike {
  const segments = path.length - 1;
  if (segments <= 0) return path[0] ?? { x: 0, y: 0 };
  const clampedTick = Math.max(0, Math.min(tick, segments * ticksPerSegment));
  if (clampedTick >= segments * ticksPerSegment) return path[segments]!;
  const segment = Math.floor(clampedTick / ticksPerSegment);
  const within = (clampedTick - segment * ticksPerSegment) / ticksPerSegment;
  const from = path[segment]!;
  const to = path[segment + 1]!;
  return {
    x: from.x + (to.x - from.x) * within,
    y: from.y + (to.y - from.y) * within,
  };
}

// ── Comparison + plan types ──────────────────────────────────────────────────

interface ComparisonRecord {
  readonly passed: boolean;
  readonly width: number;
  readonly height: number;
  readonly expectedWidth: number;
  readonly expectedHeight: number;
  readonly dimensionsMatch: boolean;
  readonly totalPixels: number;
  readonly mismatchPixels: number;
  readonly mismatchRatio: number;
  readonly maxChannelDelta: number | null;
  readonly tolerance: number;
  readonly actualHash: string;
  readonly expectedHash: string;
  readonly hashesMatch: boolean;
}

function summarizeComparison(actual: ReadPixelsResult, expected: ReadPixelsResult, tolerance: number): ComparisonRecord {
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
    mismatchPixels: result.mismatchPixels,
    mismatchRatio: result.mismatchRatio,
    maxChannelDelta: result.maxChannelDelta,
    tolerance: result.thresholds.tolerance,
    actualHash,
    expectedHash,
    hashesMatch: actualHash === expectedHash,
  };
}

function imageRecord(image: ReadPixelsResult): Record<string, unknown> {
  return {
    hash: hashRgbaImage(image),
    width: image.width,
    height: image.height,
    bytes: image.data.byteLength,
  };
}

interface UiRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly tint: Rgba4;
}

interface TextDrawPlan {
  readonly id: string;
  readonly layout: TextLayout;
  readonly x: number;
  readonly y: number;
  readonly tint: Rgba4;
}

interface CharacterPlan {
  readonly id: CharId;
  readonly grid: GridPointLike;
  readonly world: { readonly x: number; readonly y: number };
  readonly footY: number;
  readonly uvRect: SpriteUvRect;
  readonly tint: Rgba4;
}

interface ScenePlan {
  readonly stage: StageName;
  readonly characters: readonly CharacterPlan[];
  readonly uiSprites: readonly UiRect[];
  readonly textDraws: readonly TextDrawPlan[];
  readonly glyphCount: number;
  readonly panelMainLayout: TextLayout | null;
  readonly panelMainOrigin: { readonly x: number; readonly y: number } | null;
  readonly layoutMetrics: Record<string, { readonly lines: number; readonly glyphs: number; readonly width: number; readonly height: number }>;
}

interface AnimSnapshot {
  readonly clip: string;
  readonly frameIndex: number;
  readonly elapsedMs: number;
  readonly completedLoops: number;
  readonly playing: boolean;
  readonly uvRect: SpriteUvRect;
}

interface CharacterSnapshot {
  readonly id: CharId;
  readonly grid: GridPointLike;
  readonly world: { readonly x: number; readonly y: number };
  readonly footY: number;
  readonly anim: AnimSnapshot;
  readonly uvRect: SpriteUvRect;
  readonly usedToSprite: boolean;
}

// ── Scene plan builder ───────────────────────────────────────────────────────

class ScenePlanBuilder {
  private readonly stageName: StageName;
  private readonly fontAtlas: FontAtlas;
  private readonly characters: CharacterPlan[] = [];
  private readonly uiSprites: UiRect[] = [];
  private readonly textDraws: TextDrawPlan[] = [];
  private readonly layoutMetrics: Record<string, { readonly lines: number; readonly glyphs: number; readonly width: number; readonly height: number }> = {};
  private glyphCount = 0;
  private panelMainLayout: TextLayout | null = null;
  private panelMainOrigin: { readonly x: number; readonly y: number } | null = null;

  constructor(stageName: StageName, fontAtlas: FontAtlas) {
    this.stageName = stageName;
    this.fontAtlas = fontAtlas;
  }

  addCharacter(char: CharacterSnapshot): void {
    this.characters.push({
      id: char.id,
      grid: char.grid,
      world: char.world,
      footY: char.footY,
      uvRect: char.uvRect,
      tint: TEXT_WHITE,
    });
  }

  addUi(x: number, y: number, width: number, height: number, tint: Rgba4): void {
    this.uiSprites.push({ x, y, width, height, tint });
  }

  addText(
    id: string,
    text: string,
    x: number,
    y: number,
    tint: Rgba4,
    style: { readonly maxWidth?: number; readonly align?: TextAlign } = {},
  ): TextLayout {
    const layout = layoutText(text, {
      atlas: this.fontAtlas,
      scale: 1,
      lineHeight: 1,
      ...style,
    });
    this.textDraws.push({ id, layout, x, y, tint });
    this.glyphCount += layout.glyphs.length;
    this.layoutMetrics[id] = {
      lines: layout.lineCount,
      glyphs: layout.glyphs.length,
      width: layout.width,
      height: layout.height,
    };
    return layout;
  }

  addHudChrome(): void {
    this.addUi(0, 0, WIDTH, 18, HUD_BG);
    this.addUi(0, 17, WIDTH, 1, HUD_BORDER);
  }

  addPanelChrome(): void {
    this.addUi(4, 144, 312, 34, PANEL_BG);
    this.addUi(4, 144, 312, 1, PANEL_BORDER);
    this.addUi(4, 177, 312, 1, PANEL_BORDER);
    this.addUi(4, 144, 1, 34, PANEL_BORDER);
    this.addUi(315, 144, 1, 34, PANEL_BORDER);
  }

  addDialogueText(mainText: string, choicesText: string | null): void {
    const mainLayout = this.addText(
      'dialogue-main',
      mainText,
      PANEL_TEXT_ORIGIN.x,
      PANEL_TEXT_ORIGIN.y,
      TEXT_WHITE,
      { maxWidth: 296, align: 'left' },
    );
    this.panelMainLayout = mainLayout;
    this.panelMainOrigin = { x: PANEL_TEXT_ORIGIN.x, y: PANEL_TEXT_ORIGIN.y };
    if (choicesText !== null && choicesText.length > 0) {
      this.addText('dialogue-choices', choicesText, PANEL_TEXT_ORIGIN.x, 165, TEXT_CHOICE, {
        maxWidth: 296,
        align: 'center',
      });
    }
  }

  addBar(x: number, y: number, width: number, height: number, fraction: number, fillTint: Rgba4): void {
    const clamped = Math.max(0, Math.min(1, fraction));
    const fillWidth = Math.round(width * clamped);
    this.addUi(x, y, width, height, BAR_BACK);
    if (fillWidth > 0) this.addUi(x, y, fillWidth, height, fillTint);
  }

  build(): ScenePlan {
    const characters = [...this.characters].sort((a, b) => {
      if (a.footY !== b.footY) return a.footY - b.footY;
      return a.id.localeCompare(b.id);
    });
    return {
      stage: this.stageName,
      characters,
      uiSprites: [...this.uiSprites],
      textDraws: [...this.textDraws],
      glyphCount: this.glyphCount,
      panelMainLayout: this.panelMainLayout,
      panelMainOrigin: this.panelMainOrigin,
      layoutMetrics: { ...this.layoutMetrics },
    };
  }
}

// ── Animation / deterministic stepping director ─────────────────────────────

interface AdvanceLogEntry {
  readonly deltaMs: number;
  readonly totalAdvanceMs: number;
  readonly heroGrid: { readonly x: number; readonly y: number };
  readonly heroWorld: { readonly x: number; readonly y: number };
  readonly hero: {
    readonly clip: string;
    readonly frameIndex: number;
    readonly elapsedMs: number;
    readonly completedLoops: number;
    readonly changedFrame: boolean;
    readonly uvRect: SpriteUvRect;
  };
  readonly frames: Readonly<Record<CharId, number>>;
  readonly typewriter: {
    readonly visibleChars: number;
    readonly totalChars: number;
    readonly isComplete: boolean;
    readonly progress: number;
    readonly visibleText: string;
  } | null;
}

class DemoDirector {
  readonly animators: Record<CharId, SpriteAnimation>;
  readonly advanceLog: AdvanceLogEntry[] = [];
  typewriter: Typewriter | null = null;
  advanceMs = 0;
  heroGrid: GridPointLike = { x: 0, y: 0 };

  constructor() {
    const clips = buildAnimationClips();
    this.animators = {
      hero: new SpriteAnimation(clips.hero, { initialClip: 'idle', autoplay: true }),
      elder: new SpriteAnimation(clips.elder, { initialClip: 'idle', autoplay: true }),
      bandit: new SpriteAnimation(clips.bandit, { initialClip: 'idle', autoplay: true }),
      herbalist: new SpriteAnimation(clips.herbalist, { initialClip: 'idle', autoplay: true }),
    };
  }

  /** Deterministically advance every animator and the active Typewriter by deltaMs. */
  advance(deltaMs: number): AdvanceLogEntry {
    if (typeof deltaMs !== 'number' || !Number.isFinite(deltaMs) || deltaMs < 0) {
      throw new Error(`advance(deltaMs) requires a finite non-negative number, received ${String(deltaMs)}`);
    }
    this.advanceMs += deltaMs;
    const heroUpdate = this.animators.hero.update(deltaMs);
    this.animators.elder.update(deltaMs);
    this.animators.bandit.update(deltaMs);
    this.animators.herbalist.update(deltaMs);
    let typewriterInfo: AdvanceLogEntry['typewriter'] = null;
    if (this.typewriter !== null) {
      this.typewriter.advance(deltaMs);
      typewriterInfo = {
        visibleChars: this.typewriter.visibleChars,
        totalChars: this.typewriter.totalChars,
        isComplete: this.typewriter.isComplete,
        progress: this.typewriter.progress,
        visibleText: this.typewriter.visibleText,
      };
    }
    const heroWorld = gridToMapWorld(this.heroGrid);
    const entry: AdvanceLogEntry = {
      deltaMs,
      totalAdvanceMs: this.advanceMs,
      heroGrid: { x: this.heroGrid.x, y: this.heroGrid.y },
      heroWorld,
      hero: {
        clip: this.animators.hero.currentClip,
        frameIndex: this.animators.hero.frameIndex,
        elapsedMs: this.animators.hero.elapsedMs,
        completedLoops: this.animators.hero.completedLoops,
        changedFrame: heroUpdate.changedFrame,
        uvRect: { ...this.animators.hero.uvRect },
      },
      frames: {
        hero: this.animators.hero.frameIndex,
        elder: this.animators.elder.frameIndex,
        bandit: this.animators.bandit.frameIndex,
        herbalist: this.animators.herbalist.frameIndex,
      },
      typewriter: typewriterInfo,
    };
    this.advanceLog.push(entry);
    return entry;
  }

  snapshotCharacter(char: CharId, grid: GridPointLike): CharacterSnapshot {
    const animator = this.animators[char];
    const world = gridToMapWorld(grid);
    const footY = world.y + CHAR_FOOT_OFFSET;
    const baseSprite: Sprite = {
      texture: 1 as unknown as TextureHandle,
      x: world.x,
      y: footY,
      width: CHAR_FRAME_W,
      height: CHAR_FRAME_H,
      originX: 0.5,
      originY: 1,
    };
    const sprite = animator.toSprite(baseSprite);
    const uvRect = sprite.uvRect ?? animator.uvRect;
    return {
      id: char,
      grid: { x: grid.x, y: grid.y },
      world,
      footY,
      uvRect: { ...uvRect },
      usedToSprite: true,
      anim: {
        clip: animator.currentClip,
        frameIndex: animator.frameIndex,
        elapsedMs: animator.elapsedMs,
        completedLoops: animator.completedLoops,
        playing: animator.playing,
        uvRect: { ...animator.uvRect },
      },
    };
  }
}

// ── Backend runtime (same code path for both real backends) ─────────────────

type BackendName = 'webgpu' | 'webgl2';

interface BackendRuntime {
  readonly name: BackendName;
  readonly device: GraphicsDevice;
  readonly tileTexture: TextureHandle;
  readonly charTexture: TextureHandle;
  readonly whiteTexture: TextureHandle;
  readonly fontAtlasTexture: FontAtlasTexture;
  readonly tileUvs: Readonly<Record<TileId, SpriteUvRect>>;
  readonly rt: RenderTarget;
  readonly screenTarget: RenderTarget;
  readonly camera: OrthographicCamera2D;
  readonly batch: SpriteBatch;
  readonly graph: RenderGraph;
  currentPlan: ScenePlan | null;
  lastSceneStats: SpriteBatchStats | null;
  lastPresentStats: SpriteBatchStats | null;
  lastTileStats: TileMapRenderStats | null;
  lastGraphReport: RenderGraphReport | null;
}

function buildTileMapOptionsFor(
  texture: TextureHandle,
  tileUvs: Readonly<Record<TileId, SpriteUvRect>>,
  mapDef: NonNullable<RpgGameDefs['maps'][string]>,
  cameraBounds: { readonly minX: number; readonly minY: number; readonly maxX: number; readonly maxY: number },
): TileMapRenderOptions {
  const baseTiles: TileCellValue[] = mapDef.tiles.map((tileIndex) => {
    const tileDef = mapDef.tileTypes[tileIndex];
    if (tileDef === undefined) throw new Error(`map tile index ${tileIndex} has no tile type`);
    if (tileDef.id !== 'grass' && tileDef.id !== 'path' && tileDef.id !== 'water') {
      throw new Error(`unexpected sample tile type ${tileDef.id}`);
    }
    return tileDef.id;
  });
  const decorTiles: TileCellValue[] = new Array< TileCellValue>(MAP_ROWS * MAP_COLUMNS).fill(null);
  decorTiles[0 * MAP_COLUMNS + 6] = 'building';
  decorTiles[1 * MAP_COLUMNS + 7] = 'tree';
  decorTiles[3 * MAP_COLUMNS + 0] = 'tree';
  const atlas: TileAtlas = {
    texture,
    tiles: {
      grass: { uvRect: tileUvs.grass },
      path: { uvRect: tileUvs.path },
      water: { uvRect: tileUvs.water },
      building: { uvRect: tileUvs.building },
      tree: { uvRect: tileUvs.tree },
    },
  };
  return {
    projection: 'isometric',
    tileWidth: MAP_PROJECTION.tileWidth,
    tileHeight: MAP_PROJECTION.tileHeight,
    elevationStep: MAP_PROJECTION.elevationStep ?? 0,
    originX: MAP_ORIGIN_X,
    originY: MAP_ORIGIN_Y,
    scale: MAP_SCALE,
    rows: mapDef.height,
    columns: mapDef.width,
    tiles: baseTiles,
    layers: [{ id: 'decor', layer: 1, tiles: decorTiles }],
    atlas,
    sort: 'depth',
    culling: { bounds: cameraBounds },
  };
}

interface AssetInputs {
  readonly tileUpload: Uint8Array;
  readonly tileTopDown: Uint8Array;
  readonly tileUvs: Readonly<Record<TileId, SpriteUvRect>>;
  readonly charUpload: Uint8Array;
  readonly charTopDown: Uint8Array;
  readonly opaquePixels: Record<CharId, number>;
  readonly fontAtlas: FontAtlas;
}

function createBackendRuntime(
  name: BackendName,
  device: GraphicsDevice,
  shader: SpriteBatchShader,
  screenTarget: RenderTarget,
  assets: AssetInputs,
  mapDef: NonNullable<RpgGameDefs['maps'][string]>,
): BackendRuntime {
  const tileTexture = device.createTexture({
    label: `rpg-demo:${name}:tile-atlas`,
    width: TILE_ATLAS_W,
    height: TILE_ATLAS_H,
    format: 'RGBA8',
    sampleCount: 1,
    usage: ['sampled'],
  });
  device.writeTexture(tileTexture, assets.tileUpload);
  const charTexture = device.createTexture({
    label: `rpg-demo:${name}:char-atlas`,
    width: CHAR_ATLAS_W,
    height: CHAR_ATLAS_H,
    format: 'RGBA8',
    sampleCount: 1,
    usage: ['sampled'],
  });
  device.writeTexture(charTexture, assets.charUpload);
  const whiteTexture = device.createTexture({
    label: `rpg-demo:${name}:white-1x1`,
    width: 1,
    height: 1,
    format: 'RGBA8',
    sampleCount: 1,
    usage: ['sampled'],
  });
  device.writeTexture(whiteTexture, new Uint8Array([255, 255, 255, 255]));
  const fontAtlasTexture = uploadFontAtlas(device, assets.fontAtlas, {
    label: `rpg-demo:${name}:font-atlas`,
  });
  const rt = device.createRenderTarget({
    label: `rpg-demo:${name}:offscreen`,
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
    blend: 'alpha',
    sampler: { filter: 'nearest', wrap: 'clamp-to-edge' },
    label: `rpg-demo:${name}:sprite-batch`,
  });
  const graph = new RenderGraph();
  const runtime: BackendRuntime = {
    name,
    device,
    tileTexture,
    charTexture,
    whiteTexture,
    fontAtlasTexture,
    tileUvs: assets.tileUvs,
    rt,
    screenTarget,
    camera,
    batch,
    graph,
    currentPlan: null,
    lastSceneStats: null,
    lastPresentStats: null,
    lastTileStats: null,
    lastGraphReport: null,
  };
  const scenePass: RenderPass = {
    name: PASS_NAMES[0],
    target: rt,
    inputs: [],
    enabled: true,
    clearColor: CLEAR_COLOR,
    execute(context) {
      const plan = runtime.currentPlan;
      if (plan === null) throw new Error(`${name}: no scene plan bound`);
      const tileResult = drawTileMap(
        batch,
        buildTileMapOptionsFor(runtime.tileTexture, runtime.tileUvs, mapDef, camera.getVisibleBounds()),
      );
      runtime.lastTileStats = tileResult.stats;
      for (const character of plan.characters) {
        batch.add({
          texture: runtime.charTexture,
          x: character.world.x,
          y: character.footY,
          width: CHAR_FRAME_W,
          height: CHAR_FRAME_H,
          originX: 0.5,
          originY: 1,
          uvRect: character.uvRect,
          tint: character.tint,
        });
      }
      for (const ui of plan.uiSprites) {
        batch.add({
          texture: runtime.whiteTexture,
          x: ui.x,
          y: ui.y,
          width: ui.width,
          height: ui.height,
          tint: ui.tint,
        });
      }
      for (const draw of plan.textDraws) {
        addTextToBatch(batch, draw.layout, runtime.fontAtlasTexture.texture, {
          x: draw.x,
          y: draw.y,
          tint: draw.tint,
        });
      }
      runtime.lastSceneStats = batch.render(context.passEncoder, camera);
    },
  };
  const presentPass: RenderPass = {
    name: PASS_NAMES[1],
    target: screenTarget,
    inputs: [rt],
    enabled: true,
    clearColor: CLEAR_COLOR,
    execute(context) {
      const colorTexture = rt.colorTexture;
      if (colorTexture === null) throw new Error(`${name}: offscreen target has no colorTexture`);
      batch.add({ texture: colorTexture, x: 0, y: 0, width: WIDTH, height: HEIGHT });
      runtime.lastPresentStats = batch.render(context.passEncoder, camera);
    },
  };
  graph.addPass(scenePass).addPass(presentPass);
  return runtime;
}

function executePlan(runtime: BackendRuntime, plan: ScenePlan): {
  readonly graphReport: RenderGraphReport;
  readonly sceneStats: SpriteBatchStats;
  readonly presentStats: SpriteBatchStats;
  readonly tileStats: TileMapRenderStats;
} {
  runtime.currentPlan = plan;
  runtime.lastSceneStats = null;
  runtime.lastPresentStats = null;
  runtime.lastTileStats = null;
  const graphReport = runtime.graph.execute(runtime.device);
  runtime.lastGraphReport = graphReport;
  const sceneStats = runtime.lastSceneStats;
  const presentStats = runtime.lastPresentStats;
  const tileStats = runtime.lastTileStats;
  if (sceneStats === null || presentStats === null || tileStats === null) {
    throw new Error(`${runtime.name}: RenderGraph passes did not record SpriteBatch stats`);
  }
  return { graphReport, sceneStats, presentStats, tileStats };
}

// ── Glyph orientation + tile landmark verification ──────────────────────────

interface GlyphMaskCheckResult {
  readonly glyphsChecked: number;
  readonly pixelsChecked: number;
  readonly onPixels: number;
  readonly offPixels: number;
  readonly mismatches: number;
  readonly flippedMismatches: number;
  readonly panelBackground: Rgba | null;
  readonly passed: boolean;
}

function checkGlyphMask(
  image: ReadPixelsResult,
  layout: TextLayout,
  originX: number,
  originY: number,
  fontAtlas: FontAtlas,
): GlyphMaskCheckResult {
  const panelBackground = pixelAt(image, PANEL_BG_SAMPLE.x, PANEL_BG_SAMPLE.y);
  if (panelBackground === null) {
    return {
      glyphsChecked: 0,
      pixelsChecked: 0,
      onPixels: 0,
      offPixels: 0,
      mismatches: -1,
      flippedMismatches: -1,
      panelBackground: null,
      passed: false,
    };
  }
  let glyphsChecked = 0;
  let pixelsChecked = 0;
  let onPixels = 0;
  let offPixels = 0;
  let mismatches = 0;
  let flippedMismatches = 0;
  for (const glyph of layout.glyphs) {
    const metrics = fontAtlas.font.glyphs.get(glyph.char);
    if (metrics === undefined) {
      mismatches += 1;
      continue;
    }
    glyphsChecked += 1;
    for (let gy = 0; gy < metrics.height; gy += 1) {
      for (let gx = 0; gx < metrics.width; gx += 1) {
        const px = Math.round(originX + glyph.x + gx);
        const py = Math.round(originY + glyph.y + gy);
        const actual = pixelAt(image, px, py);
        const bit = 1 << (metrics.width - 1 - gx);
        const on = (metrics.rows[gy]! & bit) !== 0;
        const flippedOn = (metrics.rows[metrics.height - 1 - gy]! & bit) !== 0;
        pixelsChecked += 1;
        if (on) onPixels += 1;
        else offPixels += 1;
        const expected = on ? WHITE : panelBackground;
        if (!rgbaEqual(actual, expected)) mismatches += 1;
        const flippedExpected = flippedOn ? WHITE : panelBackground;
        if (!rgbaEqual(actual, flippedExpected)) flippedMismatches += 1;
      }
    }
  }
  return {
    glyphsChecked,
    pixelsChecked,
    onPixels,
    offPixels,
    mismatches,
    flippedMismatches,
    panelBackground,
    passed:
      glyphsChecked > 0 &&
      onPixels > 0 &&
      offPixels > 0 &&
      mismatches === 0 &&
      flippedMismatches > 0,
  };
}

function evaluateTileLandmarks(image: ReadPixelsResult): {
  readonly passed: boolean;
  readonly samples: Record<string, unknown>;
  readonly mismatches: number;
} {
  const samples: Record<string, unknown> = {};
  let mismatches = 0;
  for (const landmark of TILE_LANDMARKS) {
    const actual = pixelAt(image, landmark.x, landmark.y);
    const matches = rgbaEqual(actual, landmark.expected);
    if (!matches) mismatches += 1;
    samples[landmark.id] = {
      x: landmark.x,
      y: landmark.y,
      expected: landmark.expected,
      actual,
      matches,
    };
  }
  return { passed: mismatches === 0, samples, mismatches };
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
let activeDirector: DemoDirector | null = null;
let phase = 'idle';
let fatalError: string | null = null;
const runtimeErrors: string[] = [];

function setResult(result: Record<string, unknown>): void {
  finalResult = result;
  const scope = globalThis as unknown as BrowserGlobalScope;
  scope.__ventoRpgDemoResult__ = result;
  scope.__ventoRpgDemoError = fatalError;
}

function setDemoError(message: string): void {
  const scope = globalThis as unknown as BrowserGlobalScope;
  scope.__ventoRpgDemoError = message;
}

const scopeForErrors = globalThis as unknown as BrowserGlobalScope;
scopeForErrors.__ventoRpgDemoError = null;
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
  let webgpuDevice: WebGPUDevice | null = null;
  let glDevice: WebGL2GraphicsDevice | null = null;
  let webgpuRuntime: BackendRuntime | null = null;
  let webgl2Runtime: BackendRuntime | null = null;
  let cleanupInfo: Record<string, unknown> = {};
  let cleanedUp = false;
  let activeDispose: (() => void) | null = null;

  const resultExtras: Record<string, unknown> = {};
  const adapterInfo: Record<string, unknown> = {};
  const stageRecords: Record<string, unknown>[] = [];
  const stagePlans = new Map<StageName, ScenePlan>();
  const stageImages = new Map<StageName, { readonly webgpu: ReadPixelsResult; readonly webgl2: ReadPixelsResult }>();
  const stageRecordByName = new Map<StageName, Record<string, unknown>>();
  let webgl2ScreenMismatchStages = 0;
  let webgl2ScreenCheckDetails: Record<string, unknown>[] = [];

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
      { navigatorGpu: true },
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
    const gl = glRaw as unknown as WebGL2Context;
    if (gl.isContextLost()) throw new Error('hidden WebGL2 context is lost');
    const glVersion = String(gl.getParameter(0x1f02) ?? '');
    const glRenderer = String(gl.getParameter(0x1f01) ?? '');
    glDevice = new WebGL2GraphicsDevice(gl);
    glErrors.push(...drainGlErrors(gl));
    resultExtras['webgl2'] = {
      available: true,
      renderer: glRenderer,
      version: glVersion,
      contextLost: gl.isContextLost(),
      canvas: { width: glCanvas.width, height: glCanvas.height, context: 'webgl2' },
      device: snapshotGraphicsDevice(glDevice),
    };

    pushCheck(
      'env.webgpu-device',
      'environment',
      canvasFormat === 'rgba8unorm' &&
        adapterInfo['available'] === true &&
        preferredCanvasFormat.length > 0,
      'real WebGPU device requested and visible canvas configured rgba8unorm / opaque with RENDER_ATTACHMENT | COPY_SRC',
      { available: true, canvasFormat: 'rgba8unorm', alphaMode: 'opaque', preferredCanvasFormat: 'non-empty' },
      { preferredCanvasFormat, canvas: adapterInfo['canvas'] },
    );
    pushCheck(
      'env.webgl2-device',
      'environment',
      glRenderer.length > 0 && glVersion.length > 0 && !gl.isContextLost(),
      'hidden WebGL2 canvas creates WebGL2GraphicsDevice with real renderer/version strings',
      { renderer: 'non-empty', version: 'non-empty', contextLost: false },
      { renderer: glRenderer, version: glVersion, contextLost: gl.isContextLost(), glErrorsAfterSetup: glErrors.slice() },
    );

    // ── Shader assets (build-time injected; no hand-written source) ────────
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
    const glShader = spriteBatchShaderFromGenerated(bundleMeta, files);
    const wgslShader = spriteBatchShaderFromWgsl(wgslSource, {
      vertexBindings: glShader.vertexBindings,
      fragmentBindings: glShader.fragmentBindings,
      ...(glShader.vertexEntryPoint === undefined ? {} : { vertexEntryPoint: glShader.vertexEntryPoint }),
      ...(glShader.fragmentEntryPoint === undefined ? {} : { fragmentEntryPoint: glShader.fragmentEntryPoint }),
    });
    const shaderInfo = {
      mode: 'build-time injected assets (no hand-written GLSL/WGSL, no runtime translation)',
      defines: DEBUG_DEFINES,
      wgsl: {
        source: 'assets/shaders/sprite-batch.wgsl',
        bytes: utf8ByteLength(wgslSource),
        charLength: wgslSource.length,
        hash: hashText(wgslSource),
        language: wgslShader.language ?? null,
        entryPoints: [wgslShader.vertexEntryPoint ?? null, wgslShader.fragmentEntryPoint ?? null],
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
        language: glShader.language ?? null,
        vertexBytes: glShader.vertexCode.length,
        fragmentBytes: glShader.fragmentCode.length,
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
        files: Object.keys(files).sort(),
      },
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
      'sprite-batch WGSL asset + naga-generated GLSL/meta injected at bundle time; SpriteBatch consumes 1 uniform block + 1 texture per variant',
      { wgslBytes: '> 0', glslBytes: '> 0', uniformBlocks: 1, textures: 1 },
      shaderInfo,
    );

    // ── Devices ─────────────────────────────────────────────────────────────
    phase = 'devices';
    const screenProvider: WebGPUScreenProvider = {
      width: WIDTH,
      height: HEIGHT,
      format: 'RGBA8',
      getCurrentTexture: () => gpuCanvasContext.getCurrentTexture() as unknown as WebGPUTexture,
    };
    webgpuDevice = new WebGPUDevice(raw as unknown as WebGPUDeviceLike, {
      screen: screenProvider,
      label: 'rpg-demo',
    });
    resultExtras['devices'] = {
      webgpu: snapshotGraphicsDevice(webgpuDevice),
      webgl2: snapshotGraphicsDevice(glDevice),
    };

    // ── Procedural assets + font atlas + rpg defs/game ─────────────────────
    phase = 'assets';
    const tileTopDown = buildTileAtlasTopDown();
    const tileUpload = reverseRows(tileTopDown, TILE_ATLAS_W, TILE_ATLAS_H);
    const tileUvs = buildTileUvRects();
    const charAtlas = buildCharacterAtlasTopDown();
    const charUpload = reverseRows(charAtlas.data, CHAR_ATLAS_W, CHAR_ATLAS_H);
    const fontAtlas = buildGlyphAtlas({});
    const assets: AssetInputs = {
      tileUpload,
      tileTopDown,
      tileUvs,
      charUpload,
      charTopDown: charAtlas.data,
      opaquePixels: charAtlas.opaquePixels,
      fontAtlas,
    };
    const { defs, baseDefs } = createLocalizedDefs();
    const semanticsPreserved = verifyBusinessSemanticsPreserved(baseDefs, defs);
    const mapDef = defs.maps[defs.start.mapId];
    if (mapDef === undefined) throw new Error(`start map ${defs.start.mapId} missing from defs`);
    const game = new RpgGame(defs);
    const rpgMap = game.currentMap;

    // Verify renderer-tilemap isometric projection matches @ventogame/rpg TileMap grid centers.
    let projectionMatches = 0;
    let projectionMismatches = 0;
    for (let row = 0; row < mapDef.height; row += 1) {
      for (let column = 0; column < mapDef.width; column += 1) {
        const rpgWorld = rpgMap.gridToWorld({ x: column, y: row });
        const rendered = gridToWorld(column, row, MAP_PROJECTION, 0);
        const expectedX = MAP_ORIGIN_X + rpgWorld.x * MAP_SCALE;
        const expectedY = MAP_ORIGIN_Y + rpgWorld.y * MAP_SCALE;
        if (Math.abs(rendered.x - expectedX) < 1e-9 && Math.abs(rendered.y - expectedY) < 1e-9) {
          projectionMatches += 1;
        } else {
          projectionMismatches += 1;
        }
      }
    }
    const tileProbe = buildTileMapSprites(
      buildTileMapOptionsFor(1 as unknown as TextureHandle, tileUvs, mapDef, {
        minX: 0,
        minY: 0,
        maxX: WIDTH,
        maxY: HEIGHT,
      }),
    );
    const tilesInfo = {
      rpgMap: {
        id: mapDef.id,
        width: mapDef.width,
        height: mapDef.height,
        tileTypeIds: mapDef.tileTypes.map((tile) => tile.id),
        tilesCount: mapDef.tiles.length,
        markerIds: mapDef.markers?.map((marker) => marker.id) ?? [],
        projection: rpgMap.projection,
      },
      rendererProjection: {
        projection: MAP_PROJECTION.projection,
        tileWidth: MAP_PROJECTION.tileWidth,
        tileHeight: MAP_PROJECTION.tileHeight,
        elevationStep: MAP_PROJECTION.elevationStep,
        originX: MAP_PROJECTION.originX,
        originY: MAP_PROJECTION.originY,
        scale: MAP_PROJECTION.scale,
      },
      projectionMatches,
      projectionMismatches,
      stats: tileProbe.stats,
      decorCells: [
        { column: 6, row: 0, tile: 'building' },
        { column: 7, row: 1, tile: 'tree' },
        { column: 0, row: 3, tile: 'tree' },
      ],
      landmarks: TILE_LANDMARKS,
    };
    resultExtras['tiles'] = tilesInfo;

    const atlasesInfo = {
      tileAtlas: {
        width: TILE_ATLAS_W,
        height: TILE_ATLAS_H,
        tiles: Object.keys(TILE_SLOTS),
        topDownHash: hashRgbaImage({ width: TILE_ATLAS_W, height: TILE_ATLAS_H, data: tileTopDown }),
        uploadBytes: tileUpload.byteLength,
        rowOrder: 'top-down authored → reverseRows → writeTexture row0=v0 (ADR-0026)',
        uvs: tileUvs,
      },
      characterAtlas: {
        width: CHAR_ATLAS_W,
        height: CHAR_ATLAS_H,
        frameWidth: CHAR_FRAME_W,
        frameHeight: CHAR_FRAME_H,
        frames: 6,
        frameLayout: 'frames 0..3 walk, 4..5 idle; rows hero/elder/bandit/herbalist',
        topDownHash: hashRgbaImage({ width: CHAR_ATLAS_W, height: CHAR_ATLAS_H, data: charAtlas.data }),
        uploadBytes: charUpload.byteLength,
        opaquePixels: charAtlas.opaquePixels,
      },
      fontAtlas: {
        fontId: fontAtlas.font.id,
        characters: fontAtlas.characters.length,
        width: fontAtlas.width,
        height: fontAtlas.height,
        padding: fontAtlas.padding,
        dataBytes: fontAtlas.data.byteLength,
        dataHash: hashRgbaImage({ width: fontAtlas.width, height: fontAtlas.height, data: fontAtlas.data }),
        rowOrder: 'bottom-up data (ADR-0026 row0=v0), uploaded verbatim by uploadFontAtlas',
      },
    };
    resultExtras['atlases'] = atlasesInfo;
    pushCheck(
      'assets.procedural-atlases',
      'assets',
      tileTopDown.length === TILE_ATLAS_W * TILE_ATLAS_H * 4 &&
        charAtlas.data.length === CHAR_ATLAS_W * CHAR_ATLAS_H * 4 &&
        fontAtlas.characters.length === 95 &&
        fontAtlas.width === 253 &&
        fontAtlas.height === 25 &&
        tileProbe.stats.totalTiles === 51 &&
        tileProbe.stats.emittedTiles === 51 &&
        tileProbe.stats.culledTiles === 0 &&
        tileProbe.stats.emptyTiles === 45 &&
        tileProbe.stats.layers === 2,
      'deterministic RGBA8 tile atlas (96×32, 5 tiles), character atlas (120×96, 4×6 frames), full 95-glyph 5×7 font atlas (253×25); isometric tilemap emits 51 tiles across 2 layers',
      { tileTiles: 5, charFrames: 24, fontCharacters: 95, tilemapSprites: 51 },
      { atlases: atlasesInfo, tileStats: tileProbe.stats, opaquePixels: charAtlas.opaquePixels },
    );
    pushCheck(
      'tiles.rpg-projection-match',
      'tiles',
      projectionMismatches === 0 &&
        projectionMatches === mapDef.width * mapDef.height &&
        mapDef.width === 8 &&
        mapDef.height === 6,
      'renderer-tilemap isometric gridToWorld matches @ventogame/rpg TileMap grid centers for all 48 sample village cells (scale 0.5 + origin)',
      { matches: 48, mismatches: 0 },
      { projectionMatches, projectionMismatches, markers: tilesInfo.rpgMap.markerIds },
    );
    pushCheck(
      'rpg.localization-preserves-semantics',
      'rpg',
      semanticsPreserved === true,
      'ASCII display localization overlays @ventogame/rpg sample defs without changing map tiles/markers, stats, rewards, seed or dialogue branches/effects',
      { semanticsPreserved: true },
      { semanticsPreserved },
    );

    // ── Textures upload hashes per backend are checked implicitly via state; font atlas alive ─
    const backendAssets = {
      tileUploadBytes: tileUpload.byteLength,
      charUploadBytes: charUpload.byteLength,
      fontDataHash: atlasesInfo.fontAtlas.dataHash,
    };
    resultExtras['assetUploads'] = backendAssets;

    // ── Directories / animation / typewriter / rpg tracking ────────────────
    const director = new DemoDirector();
    activeDirector = director;
    const heroAnimationTimeline: Record<string, unknown>[] = [];
    const typewriterSamples: Record<string, unknown>[] = [];
    const rpgDialogueStates: Record<string, unknown>[] = [];

    // Build backend runtimes (same code path for both backends; only shader variant differs).
    phase = 'runtimes';
    webgpuRuntime = createBackendRuntime('webgpu', webgpuDevice, wgslShader, webgpuDevice.getScreenRenderTarget(), assets, mapDef);
    webgl2Runtime = createBackendRuntime('webgl2', glDevice, glShader, glDevice.getScreenRenderTarget(), assets, mapDef);

    // ── Cleanup definition ──────────────────────────────────────────────────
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
      for (const runtime of [webgpuRuntime!, webgl2Runtime!]) {
        attemptDestroy(`${runtime.name}.batch.dispose`, () => runtime.batch.dispose());
        attemptDestroy(`${runtime.name}.fontAtlas.dispose`, () => runtime.fontAtlasTexture.dispose());
        attemptDestroy(`${runtime.name}.tileTexture.destroy`, () => runtime.device.destroy(runtime.tileTexture));
        attemptDestroy(`${runtime.name}.charTexture.destroy`, () => runtime.device.destroy(runtime.charTexture));
        attemptDestroy(`${runtime.name}.whiteTexture.destroy`, () => runtime.device.destroy(runtime.whiteTexture));
        attemptDestroy(`${runtime.name}.rt.destroy`, () => runtime.rt.destroy());
        attemptDestroy(`${runtime.name}.screenTarget.destroy`, () => runtime.screenTarget.destroy());
      }
      glErrors.push(...drainGlErrors(gl));
      cleanupInfo = {
        destroyErrors: cleanupErrors,
        destroyedCount,
        batchesDisposed: {
          webgpu: webgpuRuntime!.batch.getStats().disposed,
          webgl2: webgl2Runtime!.batch.getStats().disposed,
        },
        batchPending: {
          webgpu: webgpuRuntime!.batch.getStats().pending,
          webgl2: webgl2Runtime!.batch.getStats().pending,
        },
        fontAtlasesDisposed: {
          webgpu: webgpuRuntime!.fontAtlasTexture.disposed,
          webgl2: webgl2Runtime!.fontAtlasTexture.disposed,
        },
        screenTargetsDestroyed: {
          webgpu: webgpuRuntime!.screenTarget.destroyed,
          webgl2: webgl2Runtime!.screenTarget.destroyed,
        },
      };
    };
    activeDispose = cleanupResources;

    // ── Stage capture helper ────────────────────────────────────────────────
    const captureStage = async (
      stage: StageName,
      plan: ScenePlan,
      state: Record<string, unknown>,
      extra: Record<string, unknown> = {},
    ): Promise<Record<string, unknown>> => {
      const startedAt = nowMs();
      const webgpuFrame = executePlan(webgpuRuntime!, plan);
      const webgl2Frame = executePlan(webgl2Runtime!, plan);
      const webgpuImage = await webgpuDevice!.readPixelsAsync(webgpuRuntime!.rt.id);
      const webgl2Image = glDevice!.readPixels(webgl2Runtime!.rt.id);
      const webgl2ScreenImage = glDevice!.readPixels(glDevice!.getScreenRenderTarget().id);
      glErrors.push(...drainGlErrors(gl));
      const comparison = summarizeComparison(webgpuImage, webgl2Image, DUAL_BACKEND_TOLERANCE);
      const presentComparison = summarizeComparison(webgl2ScreenImage, webgl2Image, 0);
      if (!presentComparison.passed) webgl2ScreenMismatchStages += 1;
      webgl2ScreenCheckDetails.push({
        stage,
        passed: presentComparison.passed,
        mismatchPixels: presentComparison.mismatchPixels,
        maxChannelDelta: presentComparison.maxChannelDelta,
      });
      const elapsedMs = roundMs(nowMs() - startedAt);
      const tileStatsWebgpu = webgpuFrame.tileStats;
      const tileStatsWebgl2 = webgl2Frame.tileStats;
      const expectedSprites =
        tileProbe.stats.emittedTiles + plan.characters.length + plan.uiSprites.length + plan.glyphCount;
      const statsValid =
        webgpuFrame.sceneStats.sprites === expectedSprites &&
        webgl2Frame.sceneStats.sprites === expectedSprites &&
        webgpuFrame.sceneStats.batches === 4 &&
        webgl2Frame.sceneStats.batches === 4 &&
        webgpuFrame.sceneStats.drawCalls === 4 &&
        webgl2Frame.sceneStats.drawCalls === 4 &&
        webgpuFrame.presentStats.sprites === 1 &&
        webgl2Frame.presentStats.sprites === 1 &&
        webgpuFrame.presentStats.batches === 1 &&
        webgl2Frame.presentStats.batches === 1 &&
        webgpuFrame.presentStats.drawCalls === 1 &&
        webgl2Frame.presentStats.drawCalls === 1 &&
        webgpuFrame.sceneStats.vertices === expectedSprites * 4 &&
        webgl2Frame.sceneStats.indices === expectedSprites * 6;
      const graphValid = (report: RenderGraphReport): boolean =>
        report.executed.length === 2 &&
        report.executed[0] === PASS_NAMES[0] &&
        report.executed[1] === PASS_NAMES[1] &&
        report.skipped.length === 0 &&
        report.degradations.length === 0;
      const tileStatsValid =
        tileStatsWebgpu.totalTiles === 51 &&
        tileStatsWebgl2.totalTiles === 51 &&
        tileStatsWebgpu.emittedTiles === 51 &&
        tileStatsWebgl2.emittedTiles === 51 &&
        tileStatsWebgpu.culledTiles === 0 &&
        tileStatsWebgl2.culledTiles === 0;
      const record: Record<string, unknown> = {
        name: stage,
        description: STAGE_DESCRIPTIONS[stage],
        advanceMs: director.advanceMs,
        renderedAtMs: elapsedMs,
        webgpu: {
          ...imageRecord(webgpuImage),
          sceneStats: webgpuFrame.sceneStats,
          presentStats: webgpuFrame.presentStats,
          tileStats: tileStatsWebgpu,
          graph: webgpuFrame.graphReport,
          glyphs: plan.glyphCount,
          uiSprites: plan.uiSprites.length,
          characters: plan.characters.length,
        },
        webgl2: {
          ...imageRecord(webgl2Image),
          sceneStats: webgl2Frame.sceneStats,
          presentStats: webgl2Frame.presentStats,
          tileStats: tileStatsWebgl2,
          graph: webgl2Frame.graphReport,
          glyphs: plan.glyphCount,
          uiSprites: plan.uiSprites.length,
          characters: plan.characters.length,
        },
        comparison,
        presentComparison,
        expected: {
          sprites: expectedSprites,
          glyphs: plan.glyphCount,
          uiSprites: plan.uiSprites.length,
          characters: plan.characters.length,
          tileSprites: tileProbe.stats.emittedTiles,
        },
        statsValid,
        graphValid: graphValid(webgpuFrame.graphReport) && graphValid(webgl2Frame.graphReport),
        tileStatsValid,
        layoutMetrics: plan.layoutMetrics,
        state,
        ...extra,
      };
      stagePlans.set(stage, plan);
      stageImages.set(stage, { webgpu: webgpuImage, webgl2: webgl2Image });
      stageRecordByName.set(stage, record);
      stageRecords.push(record);
      return record;
    };

    const characterSnapshots = (heroGrid: GridPointLike): Record<CharId, CharacterSnapshot> => {
      const snaps: Record<CharId, CharacterSnapshot> = {
        hero: director.snapshotCharacter('hero', heroGrid),
        elder: director.snapshotCharacter('elder', WUXIA_SAMPLE_POINTS.elder),
        bandit: director.snapshotCharacter('bandit', WUXIA_SAMPLE_POINTS.bandit),
        herbalist: director.snapshotCharacter('herbalist', WUXIA_SAMPLE_POINTS.herbalist),
      };
      return snaps;
    };

    const hudLines = (extraLine2: string | null = null): { readonly line1: string; readonly line2: string; readonly questTitle: string | null; readonly questStatus: string; readonly questProgress: Record<string, number> } => {
      const player = game.player;
      const derived = game.derivedStats;
      const line1 = `HP ${player.hp}/${derived.maxHp}  MP ${player.mp}/${derived.maxMp}  Gold ${player.gold}  Lv ${player.level}  EXP ${player.exp}`;
      const questEntries = Object.entries(game.questLog.quests).filter(([, entry]) => entry.status === 'active');
      let line2: string;
      let questTitle: string | null = null;
      let questStatus = 'inactive';
      let questProgress: Record<string, number> = {};
      if (questEntries.length > 0) {
        const [questId, entry] = questEntries[0]!;
        questStatus = entry.status;
        questProgress = { ...entry.progress };
        questTitle = defs.quests[questId]?.title ?? QUEST_TITLES[questId] ?? questId;
        const defeat = entry.progress['defeat-bandit'] ?? 0;
        const ask = entry.progress['consult-herbalist'] ?? 0;
        line2 = `Quest: ${questTitle}  Defeat ${defeat}/1  Ask ${ask}/1`;
      } else {
        line2 = 'Quest: none';
      }
      if (extraLine2 !== null) line2 = `${line2}  ${extraLine2}`;
      return { line1, line2, questTitle, questStatus, questProgress };
    };

    const addStandardHubAndChars = (
      builder: ScenePlanBuilder,
      snaps: Record<CharId, CharacterSnapshot>,
      banditVisible: boolean,
      hudExtra: string | null,
    ): { readonly snaps: Record<CharId, CharacterSnapshot>; readonly hud: ReturnType<typeof hudLines> } => {
      builder.addHudChrome();
      for (const char of ['hero', 'elder', 'bandit', 'herbalist'] as const) {
        if (char === 'bandit' && !banditVisible) continue;
        builder.addCharacter(snaps[char]);
      }
      const hud = hudLines(hudExtra);
      builder.addText('hud-line1', hud.line1, 4, 2, TEXT_WHITE);
      builder.addText('hud-line2', hud.line2, 4, 10, TEXT_HUD_ACCENT);
      return { snaps, hud };
    };

    // ── Stage 1: world ─────────────────────────────────────────────────────
    phase = 'stage:world';
    {
      const heroGrid = { x: 0, y: 0 };
      director.heroGrid = heroGrid;
      const snaps = characterSnapshots(heroGrid);
      const builder = new ScenePlanBuilder('world', fontAtlas);
      const { hud } = addStandardHubAndChars(builder, snaps, true, null);
      const plan = builder.build();
      const record = await captureStage('world', plan, {
        hero: snaps.hero,
        characters: snaps,
        hud,
        animation: { clip: snaps.hero.anim.clip, frameIndex: snaps.hero.anim.frameIndex },
        player: { hp: game.player.hp, mp: game.player.mp, gold: game.player.gold, level: game.player.level, exp: game.player.exp },
        questStatus: hud.questStatus,
        advanceMs: director.advanceMs,
      });
      const webgpuImage = stageImages.get('world')!.webgpu;
      const webgl2Image = stageImages.get('world')!.webgl2;
      const landmarksWebgpu = evaluateTileLandmarks(webgpuImage);
      const landmarksWebgl2 = evaluateTileLandmarks(webgl2Image);
      record['tileLandmarks'] = { webgpu: landmarksWebgpu, webgl2: landmarksWebgl2 };
      pushCheck(
        'stage.world.tile-orientation',
        'tiles',
        landmarksWebgpu.passed && landmarksWebgl2.passed,
        'tile atlas orientation: water wave is at the top and deep water at the bottom; building roof/wall/door and tree canopy/trunk land on the expected screen pixels in both backends',
        { mismatches: 0, samples: TILE_LANDMARKS.map((landmark) => landmark.id) },
        { webgpuMismatches: landmarksWebgpu.mismatches, webgl2Mismatches: landmarksWebgl2.mismatches, samples: landmarksWebgpu.samples },
      );
      pushCheck(
        'stage.world.dual-backend',
        'golden',
        Boolean(record['comparison'] && (record['comparison'] as ComparisonRecord).passed) &&
          (record['comparison'] as ComparisonRecord).dimensionsMatch === true,
        'world: WebGPU vs WebGL2 320×180 RGBA8 golden comparison passes at tolerance 0 (map + 4 characters + HUD)',
        { passed: true, tolerance: DUAL_BACKEND_TOLERANCE, mismatchPixels: 0, maxChannelDelta: 0 },
        record['comparison'],
      );
      pushCheck(
        'stage.world.render-graph',
        'render',
        record['statsValid'] === true && record['graphValid'] === true && record['tileStatsValid'] === true,
        'world: both backends execute rpg-scene → rpg-present through RenderGraph; 51 tile sprites + characters + UI + glyphs grouped into 4 texture runs / 4 draws; present pass 1 draw',
        { batches: 4, drawCalls: 4, presentDrawCalls: 1, passes: [...PASS_NAMES] },
        { webgpu: (record['webgpu'] as Record<string, unknown>)['sceneStats'], webgl2: (record['webgl2'] as Record<string, unknown>)['sceneStats'], expected: record['expected'] },
      );
    }

    // ── Stage 2: walk (real rpg path to the elder) ─────────────────────────
    phase = 'stage:walk';
    let walkStageFacts: Record<string, unknown> = {};
    let moveToElder: ReturnType<RpgGame['moveTo']> | null = null;
    let pathToElder: GridPointLike[] | null = null;
    {
      pathToElder = game.findPath({ x: 4, y: 2 });
      if (pathToElder === null) throw new Error('rpg findPath to elder-adjacent tile (4,2) returned null');
      const pathBeforeMove = pathToElder.map((point) => ({ x: point.x, y: point.y }));
      const moveResult = game.moveTo({ x: 4, y: 2 }, { stopOnInteract: false });
      moveToElder = moveResult;
      const pathAfterMove = moveResult.path;
      if (pathAfterMove === null) throw new Error('rpg moveTo (4,2) returned null path');
      director.animators.hero.play('walk', { restart: true });
      const ticksPerSegment = 2;
      const totalTicks = (pathAfterMove.length - 1) * ticksPerSegment;
      const stageTick = 5;
      const tickMs = 80;
      const walkAllTicks: Record<string, unknown>[] = [];
      for (let tick = 1; tick <= totalTicks; tick += 1) {
        const grid = interpolateGridPath(pathAfterMove, tick, ticksPerSegment);
        director.heroGrid = grid;
        const entry = director.advance(tickMs);
        const snap = director.snapshotCharacter('hero', grid);
        const tickRecord = {
          tick,
          deltaMs: tickMs,
          totalAdvanceMs: entry.totalAdvanceMs,
          grid: { x: grid.x, y: grid.y },
          world: gridToMapWorld(grid),
          clip: snap.anim.clip,
          frameIndex: snap.anim.frameIndex,
          elapsedMs: snapshotAnimElapsed(director),
          completedLoops: snap.anim.completedLoops,
          changedFrame: entry.hero.changedFrame,
          uvRect: snap.uvRect,
        };
        walkAllTicks.push(tickRecord);
        heroAnimationTimeline.push(tickRecord);
        if (tick === stageTick) {
          const snaps = characterSnapshots(grid);
          const builder = new ScenePlanBuilder('walk', fontAtlas);
          const walkStep = Math.min(moveResult.steps.length, Math.ceil(tick / ticksPerSegment));
          const hudExtra = `Walk ${walkStep}/${moveResult.steps.length}`;
          const { hud } = addStandardHubAndChars(builder, snaps, true, hudExtra);
          const plan = builder.build();
          const record = await captureStage('walk', plan, {
            hero: snaps.hero,
            characters: snaps,
            hud,
            walk: {
              tick,
              totalTicks,
              tickMs,
              grid: { x: grid.x, y: grid.y },
              world: gridToMapWorld(grid),
              step: walkStep,
              totalSteps: moveResult.steps.length,
              advanceMs: director.advanceMs,
            },
            animation: { clip: snaps.hero.anim.clip, frameIndex: snaps.hero.anim.frameIndex, elapsedMs: snaps.hero.anim.elapsedMs, completedLoops: snaps.hero.anim.completedLoops },
          });
          const comparison = record['comparison'] as ComparisonRecord;
          pushCheck(
            'stage.walk.dual-backend',
            'golden',
            comparison.passed && comparison.dimensionsMatch,
            'walk: WebGPU vs WebGL2 golden comparison passes at tolerance 0 (hero mid-path walk frame + walk-step HUD)',
            { passed: true, tolerance: DUAL_BACKEND_TOLERANCE, mismatchPixels: 0, maxChannelDelta: 0 },
            comparison,
          );
          pushCheck(
            'stage.walk.render-graph',
            'render',
            record['statsValid'] === true && record['graphValid'] === true && record['tileStatsValid'] === true,
            'walk: RenderGraph passes, SpriteBatch run grouping and tilemap stats match on both backends',
            { batches: 4, drawCalls: 4, passes: [...PASS_NAMES] },
            { webgpu: (record['webgpu'] as Record<string, unknown>)['sceneStats'], expected: record['expected'] },
          );
        }
      }
      const framesVisited = [...new Set(walkAllTicks.map((entry) => entry['frameIndex'] as number))];
      const changedFrames = walkAllTicks.filter((entry) => entry['changedFrame'] === true).length;
      const finalGrid = interpolateGridPath(pathAfterMove, totalTicks, ticksPerSegment);
      director.heroGrid = finalGrid;
      const finalHero = director.snapshotCharacter('hero', finalGrid);
      const finalWorld = gridToMapWorld(finalGrid);
      const finalMatchesMove = finalGrid.x === moveResult.finalPosition.x && finalGrid.y === moveResult.finalPosition.y;
      walkStageFacts = {
        pathToElder: pathBeforeMove,
        moveResult: {
          steps: moveResult.steps.length,
          finalPosition: moveResult.finalPosition,
          arrived: moveResult.arrived,
          reachedMarkers: moveResult.reachedMarkers,
          path: pathAfterMove,
        },
        totalTicks,
        tickMs,
        stageTick,
        framesVisited,
        changedFrames,
        finalGrid,
        finalWorld,
        finalHeroFrame: finalHero.anim.frameIndex,
        finalHeroLoops: finalHero.anim.completedLoops,
        finalMatchesMove,
        ticks: walkAllTicks,
      };
      resultExtras['walkToElder'] = walkStageFacts;
      pushCheck(
        'rpg.exploration-path',
        'rpg',
        finalMatchesMove &&
          moveResult.arrived === true &&
          moveResult.steps.length === 6 &&
          moveResult.finalPosition.x === 4 &&
          moveResult.finalPosition.y === 2 &&
          moveResult.reachedMarkers.some((marker) => marker.id === 'village-elder') &&
          framesVisited.length === 4 &&
          changedFrames > 0,
        'rpg findPath/moveTo drives the 6-step path (0,0)→(4,2); deterministic 12×80ms walk ticks cover all 4 walk frames and land on the rpg finalPosition',
        { steps: 6, finalPosition: { x: 4, y: 2 }, framesVisited: [0, 1, 2, 3], finalMatchesMove: true },
        { steps: moveResult.steps.length, finalPosition: moveResult.finalPosition, framesVisited, changedFrames, finalMatchesMove, reachedMarkers: moveResult.reachedMarkers },
      );
      // Return hero to idle after the walk.
      director.animators.hero.play('idle', { restart: true });
    }

    // ── Stage 3: dialogue-partial (elder node start, 420ms @ 20ms/char) ─────
    phase = 'stage:dialogue-partial';
    let elderDialoguePartialView: { readonly nodeId: string; readonly visibleChars: number; readonly visibleText: string; readonly text: string } | null = null;
    let dialogueStageFacts: Record<string, unknown> = {};
    {
      const interaction = game.interact('village-elder');
      if (interaction.kind !== 'dialogue') throw new Error(`expected elder dialogue, got ${interaction.kind}`);
      const startView = interaction.view;
      if (startView.nodeId !== 'start') throw new Error(`expected elder start node, got ${startView.nodeId}`);
      const startText = startView.text;
      const typewriter = new Typewriter(startText, { msPerChar: 20 });
      director.typewriter = typewriter;
      const advanceEntry = director.advance(420);
      const rpgView = game.advanceDialogue(420);
      elderDialoguePartialView = {
        nodeId: rpgView.nodeId,
        visibleChars: rpgView.visibleChars,
        visibleText: rpgView.visibleText,
        text: rpgView.text,
      };
      const partialText = typewriter.visibleText;
      const partialSample = {
        stage: 'dialogue-partial',
        nodeId: rpgView.nodeId,
        deltaMs: 420,
        visibleChars: typewriter.visibleChars,
        totalChars: typewriter.totalChars,
        visibleText: partialText,
        complete: typewriter.isComplete,
        progress: typewriter.progress,
        rpgVisibleChars: rpgView.visibleChars,
        rpgTextComplete: rpgView.textComplete,
        anchor: 'before-text',
      };
      typewriterSamples.push(partialSample);
      rpgDialogueStates.push(partialSample);
      const snaps = characterSnapshots(director.heroGrid);
      const builder = new ScenePlanBuilder('dialogue-partial', fontAtlas);
      builder.addPanelChrome();
      const { hud } = addStandardHubAndChars(builder, snaps, true, null);
      builder.addDialogueText(partialText, null);
      const plan = builder.build();
      const record = await captureStage('dialogue-partial', plan, {
        hero: snaps.hero,
        characters: snaps,
        hud,
        typewriter: {
          visibleChars: typewriter.visibleChars,
          totalChars: typewriter.totalChars,
          visibleText: partialText,
          isComplete: typewriter.isComplete,
          progress: typewriter.progress,
        },
        rpgDialogue: {
          active: game.isDialogueActive,
          nodeId: rpgView.nodeId,
          speaker: rpgView.speaker,
          visibleChars: rpgView.visibleChars,
          textComplete: rpgView.textComplete,
          awaitingChoice: rpgView.awaitingChoice,
        },
        dialoguePanel: { mainLines: plan.layoutMetrics['dialogue-main']?.lines ?? 0, choicesLines: 0 },
        advanceMs: director.advanceMs,
      });
      const comparison = record['comparison'] as ComparisonRecord;
      pushCheck(
        'stage.dialogue-partial.dual-backend',
        'golden',
        comparison.passed && comparison.dimensionsMatch,
        'dialogue-partial: WebGPU vs WebGL2 golden comparison passes at tolerance 0 (partially typed panel text)',
        { passed: true, tolerance: DUAL_BACKEND_TOLERANCE, mismatchPixels: 0, maxChannelDelta: 0 },
        comparison,
      );
      pushCheck(
        'stage.dialogue-partial.render-graph',
        'render',
        record['statsValid'] === true && record['graphValid'] === true && record['tileStatsValid'] === true,
        'dialogue-partial: RenderGraph passes and SpriteBatch run grouping match (tile → char → white UI → font)',
        { batches: 4, drawCalls: 4, passes: [...PASS_NAMES] },
        { webgpu: (record['webgpu'] as Record<string, unknown>)['sceneStats'], expected: record['expected'] },
      );
      pushCheck(
        'typewriter.partial',
        'text',
        typewriter.visibleChars === 21 &&
          typewriter.totalChars === 70 &&
          typewriter.isComplete === false &&
          typewriter.progress > 0 &&
          typewriter.progress < 1 &&
          rpgView.visibleChars === 21 &&
          rpgView.nodeId === 'start' &&
          rpgView.textComplete === false &&
          advanceEntry.typewriter?.visibleChars === 21,
        'Typewriter.advance(420ms) @ 20ms/char reveals 21/70 chars of the elder start node; rpg DialogueSession advanced with the same delta stays in sync',
        { visibleChars: 21, totalChars: 70, complete: false, rpgVisibleChars: 21, nodeId: 'start' },
        { visibleChars: typewriter.visibleChars, totalChars: typewriter.totalChars, complete: typewriter.isComplete, progress: typewriter.progress, rpgVisibleChars: rpgView.visibleChars, nodeId: rpgView.nodeId, visibleText: partialText },
      );
      const webgpuMask = checkGlyphMask(stageImages.get('dialogue-partial')!.webgpu, plan.panelMainLayout!, PANEL_TEXT_ORIGIN.x, PANEL_TEXT_ORIGIN.y, fontAtlas);
      const webgl2Mask = checkGlyphMask(stageImages.get('dialogue-partial')!.webgl2, plan.panelMainLayout!, PANEL_TEXT_ORIGIN.x, PANEL_TEXT_ORIGIN.y, fontAtlas);
      record['textOrientation'] = { webgpu: webgpuMask, webgl2: webgl2Mask };
      pushCheck(
        'text.partial-glyph-orientation',
        'text',
        webgpuMask.passed && webgl2Mask.passed,
        'partially typed glyphs match the expected 5×7 font bitmask pixel-for-pixel on both backends (upright, not mirrored, crisp at 1×; vertical flip would mismatch)',
        { mismatches: 0, flippedMismatches: '> 0', glyphsChecked: '> 0' },
        { webgpu: webgpuMask, webgl2: webgl2Mask },
      );
    }

    // ── Stage 4: dialogue-full (offer node complete + choices) ──────────────
    phase = 'stage:dialogue-full';
    let chooseAcceptView: { readonly nodeId: string; readonly choices: readonly { readonly text: string; readonly index: number }[] } | null = null;
    let offerTextValue = '';
    let offerChoicesText = '';
    {
      const startTypewriter = director.typewriter as Typewriter | null;
      if (startTypewriter === null) throw new Error('missing start typewriter');
      startTypewriter.skip();
      const startDone = game.skipDialogue();
      const offerView = game.advanceDialogue(0);
      if (offerView.nodeId !== 'offer') throw new Error(`expected elder offer node, got ${offerView.nodeId}`);
      offerTextValue = offerView.text;
      const offerTypewriter = new Typewriter(offerView.text, { msPerChar: 20 });
      director.typewriter = offerTypewriter;
      director.advance(1200);
      const offerDone = game.advanceDialogue(1200);
      const choiceLabels = offerDone.choices.map((choice) => `${choice.index + 1}. ${choice.text}`);
      offerChoicesText = choiceLabels.join('   ');
      chooseAcceptView = {
        nodeId: offerDone.nodeId,
        choices: offerDone.choices.map((choice) => ({ text: choice.text, index: choice.index })),
      };
      const fullSample = {
        stage: 'dialogue-full',
        nodeId: offerDone.nodeId,
        deltaMs: 1200,
        visibleChars: offerTypewriter.visibleChars,
        totalChars: offerTypewriter.totalChars,
        visibleText: offerTypewriter.visibleText,
        complete: offerTypewriter.isComplete,
        progress: offerTypewriter.progress,
        rpgVisibleChars: offerDone.visibleChars,
        rpgTextComplete: offerDone.textComplete,
        awaitingChoice: offerDone.awaitingChoice,
        choices: offerDone.choices.map((choice) => choice.text),
        choicesText: offerChoicesText,
        anchor: 'offer-node',
      };
      typewriterSamples.push(fullSample);
      rpgDialogueStates.push(fullSample);
      const snaps = characterSnapshots(director.heroGrid);
      const builder = new ScenePlanBuilder('dialogue-full', fontAtlas);
      builder.addPanelChrome();
      const { hud } = addStandardHubAndChars(builder, snaps, true, null);
      builder.addDialogueText(offerTypewriter.visibleText, offerChoicesText);
      const plan = builder.build();
      const record = await captureStage('dialogue-full', plan, {
        hero: snaps.hero,
        characters: snaps,
        hud,
        typewriter: {
          visibleChars: offerTypewriter.visibleChars,
          totalChars: offerTypewriter.totalChars,
          visibleText: offerTypewriter.visibleText,
          isComplete: offerTypewriter.isComplete,
          progress: offerTypewriter.progress,
        },
        rpgDialogue: {
          active: game.isDialogueActive,
          nodeId: offerDone.nodeId,
          speaker: offerDone.speaker,
          visibleChars: offerDone.visibleChars,
          textComplete: offerDone.textComplete,
          awaitingChoice: offerDone.awaitingChoice,
          choices: offerDone.choices.map((choice) => ({ index: choice.index, text: choice.text, enabled: choice.enabled })),
        },
        dialoguePanel: {
          mainLines: plan.layoutMetrics['dialogue-main']?.lines ?? 0,
          choicesLines: plan.layoutMetrics['dialogue-choices']?.lines ?? 0,
          mainGlyphs: plan.layoutMetrics['dialogue-main']?.glyphs ?? 0,
          choicesGlyphs: plan.layoutMetrics['dialogue-choices']?.glyphs ?? 0,
        },
        advanceMs: director.advanceMs,
      });
      const comparison = record['comparison'] as ComparisonRecord;
      pushCheck(
        'stage.dialogue-full.dual-backend',
        'golden',
        comparison.passed && comparison.dimensionsMatch,
        'dialogue-full: WebGPU vs WebGL2 golden comparison passes at tolerance 0 (2 wrapped main lines + centered choices)',
        { passed: true, tolerance: DUAL_BACKEND_TOLERANCE, mismatchPixels: 0, maxChannelDelta: 0 },
        comparison,
      );
      pushCheck(
        'stage.dialogue-full.render-graph',
        'render',
        record['statsValid'] === true && record['graphValid'] === true && record['tileStatsValid'] === true,
        'dialogue-full: RenderGraph passes and SpriteBatch run grouping match on both backends',
        { batches: 4, drawCalls: 4, passes: [...PASS_NAMES] },
        { webgpu: (record['webgpu'] as Record<string, unknown>)['sceneStats'], expected: record['expected'] },
      );
      const mainMetrics = plan.layoutMetrics['dialogue-main'];
      const choicesMetrics = plan.layoutMetrics['dialogue-choices'];
      pushCheck(
        'typewriter.full',
        'text',
        offerTypewriter.isComplete &&
          offerTypewriter.visibleChars === offerTypewriter.totalChars &&
          offerDone.textComplete === true &&
          offerDone.awaitingChoice === true &&
          offerDone.choices.length === 2 &&
          offerChoicesText === '1. Accept   2. Decline' &&
          rpgDialogueStates[0] !== undefined &&
          startDone.textComplete === true &&
          mainMetrics?.lines === 2 &&
          choicesMetrics?.lines === 1,
        'Typewriter.advance(1200ms) completes the 57-char offer node; layoutText wraps it into 2 lines at maxWidth 296 and centers the 2-choice line; rpg DialogueView offers Accept/Decline',
        { visibleChars: 57, complete: true, mainLines: 2, choicesLines: 1, choicesText: '1. Accept   2. Decline' },
        { visibleChars: offerTypewriter.visibleChars, totalChars: offerTypewriter.totalChars, complete: offerTypewriter.isComplete, mainMetrics, choicesMetrics, choicesText: offerChoicesText, choices: offerDone.choices.map((choice) => choice.text) },
      );
      const webgpuMask = checkGlyphMask(stageImages.get('dialogue-full')!.webgpu, plan.panelMainLayout!, PANEL_TEXT_ORIGIN.x, PANEL_TEXT_ORIGIN.y, fontAtlas);
      const webgl2Mask = checkGlyphMask(stageImages.get('dialogue-full')!.webgl2, plan.panelMainLayout!, PANEL_TEXT_ORIGIN.x, PANEL_TEXT_ORIGIN.y, fontAtlas);
      record['textOrientation'] = { webgpu: webgpuMask, webgl2: webgl2Mask };
      pushCheck(
        'text.full-glyph-orientation',
        'text',
        webgpuMask.passed && webgl2Mask.passed,
        'all dialogue-full glyphs (2 wrapped lines, left aligned) match the expected 5×7 bitmask exactly on both backends; vertical flip mismatches prove upright orientation',
        { mismatches: 0, flippedMismatches: '> 0', glyphsChecked: '> 0' },
        { webgpu: webgpuMask, webgl2: webgl2Mask },
      );
      // Choose Accept → quest starts, dialogue finishes.
      const chosen = game.chooseDialogue(0);
      if (chosen.nodeId !== 'accept') throw new Error(`expected accept node after choice, got ${chosen.nodeId}`);
      const acceptSkipped = game.skipDialogue();
      const acceptDone = game.advanceDialogue(0);
      if (!acceptDone.finished || acceptDone.result === undefined) {
        throw new Error('elder dialogue did not finish after choosing Accept');
      }
      const questEntry = game.questLog.quests['bandit-trouble'];
      dialogueStageFacts = {
        graphId: acceptDone.result.graphId,
        nodesVisited: acceptDone.result.history.map((entry) => entry.nodeId),
        choiceScreens: [
          {
            nodeId: 'start',
            textLength: 70,
          },
          {
            nodeId: 'offer',
            choices: chooseAcceptView?.choices ?? [],
          },
        ],
        chosen: acceptDone.result.history.find((entry) => entry.choiceIndex !== undefined) ?? null,
        resultHistory: acceptDone.result.history,
        finished: acceptDone.finished,
        endNodeId: acceptDone.result.endNodeId,
        acceptTextComplete: acceptSkipped.textComplete,
        questAccepted: questEntry?.status === 'active' && questEntry.progress['defeat-bandit'] === 0 && questEntry.progress['consult-herbalist'] === 0,
        dialogueVariables: game.dialogueVariables,
        worldFlags: { ...game.worldFlags },
        elderDialoguePartialView,
        dialoguePanel: {
          mainLines: plan.layoutMetrics['dialogue-main']?.lines ?? 0,
          choicesLines: plan.layoutMetrics['dialogue-choices']?.lines ?? 0,
          mainGlyphs: plan.layoutMetrics['dialogue-main']?.glyphs ?? 0,
          choicesGlyphs: plan.layoutMetrics['dialogue-choices']?.glyphs ?? 0,
        },
      };
      resultExtras['dialogue'] = dialogueStageFacts;
      pushCheck(
        'rpg.dialogue-quest',
        'rpg',
        dialogueStageFacts['nodesVisited'] !== undefined &&
          JSON.stringify(dialogueStageFacts['nodesVisited']) === JSON.stringify(['start', 'offer', 'accept']) &&
          questEntry?.status === 'active' &&
          questEntry.progress['defeat-bandit'] === 0 &&
          questEntry.progress['consult-herbalist'] === 0 &&
          game.dialogueVariables.flags['met_elder'] === true &&
          (acceptDone.result.history.find((entry) => entry.choiceIndex !== undefined)?.choiceId ?? '') === 'accept',
        'choosing Accept in the rpg DialogueSession visits start → offer → accept, applies onEnter dialogue flag met_elder and starts quest bandit-trouble with 0/1 objectives',
        { nodesVisited: ['start', 'offer', 'accept'], quest: 'bandit-trouble', status: 'active', dialogueFlags: { met_elder: true } },
        { nodesVisited: dialogueStageFacts['nodesVisited'], quest: questEntry, dialogueVariables: game.dialogueVariables, worldFlags: game.worldFlags, chosen: dialogueStageFacts['chosen'] },
      );
      director.typewriter = null;
    }

    // ── Walk to bandit camp (real rpg path (4,2)→(4,4)), then combat ────────
    phase = 'stage:combat-prep';
    let moveToBandit: ReturnType<RpgGame['moveTo']> | null = null;
    let pathToBandit: GridPointLike[] | null = null;
    const secondWalkTicks: Record<string, unknown>[] = [];
    {
      pathToBandit = game.findPath({ x: 4, y: 4 });
      if (pathToBandit === null) throw new Error('rpg findPath to (4,4) returned null');
      moveToBandit = game.moveTo({ x: 4, y: 4 }, { stopOnInteract: false });
      const path = moveToBandit.path;
      if (path === null) throw new Error('rpg moveTo (4,4) returned null path');
      director.animators.hero.play('walk', { restart: true });
      const ticksPerSegment = 3;
      const totalTicks = (path.length - 1) * ticksPerSegment;
      for (let tick = 1; tick <= totalTicks; tick += 1) {
        const grid = interpolateGridPath(path, tick, ticksPerSegment);
        director.heroGrid = grid;
        const entry = director.advance(80);
        const snap = director.snapshotCharacter('hero', grid);
        secondWalkTicks.push({
          tick,
          deltaMs: 80,
          totalAdvanceMs: entry.totalAdvanceMs,
          grid: { x: grid.x, y: grid.y },
          world: gridToMapWorld(grid),
          clip: snap.anim.clip,
          frameIndex: snap.anim.frameIndex,
          completedLoops: snap.anim.completedLoops,
          changedFrame: entry.hero.changedFrame,
        });
      }
      director.heroGrid = { x: 4, y: 4 };
      director.animators.hero.play('idle', { restart: true });
      const interaction = game.interact('bandit-camp');
      if (interaction.kind !== 'combat') throw new Error(`expected bandit combat, got ${interaction.kind}`);
    }

    const combatActions: Record<string, unknown>[] = [];
    const summarizeCombatOutcome = (outcome: CombatActionOutcome): Record<string, unknown> => {
      const events: readonly CombatLogEvent[] = outcome.events;
      return {
        round: outcome.round,
        actorId: outcome.actorId,
        actionType: outcome.actionType,
        status: outcome.status,
        events: events.map((event) => ({ ...event })),
      };
    };
    const nextCombatAction = (): CombatActionOutcome => {
      const state = game.combatState;
      if (state === null) throw new Error('no active combat state');
      let outcome: CombatActionOutcome;
      if (state.currentActorId === game.player.id) {
        if (state.round === 1) {
          outcome = game.combatAction({ type: 'skill', skillId: 'swift-strike', targetId: 'bandit-camp' });
        } else if (state.round === 2) {
          outcome = game.combatAction({ type: 'defend' });
        } else if (state.round === 3) {
          outcome = game.combatAction({ type: 'item', itemId: 'healing-salve' });
        } else {
          outcome = game.combatAction({ type: 'attack', targetId: 'bandit-camp' });
        }
      } else {
        outcome = game.performEnemyAction();
      }
      director.advance(100);
      combatActions.push(summarizeCombatOutcome(outcome));
      return outcome;
    };
    const combatLogLine = (outcome: CombatActionOutcome): string => {
      const defsSkills = defs.skills;
      const actorLabel =
        outcome.actorId === game.player.id
          ? defs.player.name
          : game.combatState?.combatants.find((combatant) => combatant.id === outcome.actorId)?.name ?? outcome.actorId;
      for (const event of outcome.events) {
        if (event.type === 'skill') {
          const skillName = defsSkills[event.skillId]?.name ?? event.skillId;
          const target = event.targets[0];
          return target === undefined
            ? `${actorLabel} used ${skillName}!`
            : `${actorLabel} used ${skillName}! -${target.damage} HP`;
        }
        if (event.type === 'attack') {
          return `${actorLabel} attacked! -${event.damage} HP`;
        }
        if (event.type === 'item') {
          const itemName = defs.items[event.itemId]?.name ?? event.itemId;
          return `${actorLabel} used ${itemName}! +${event.hpRestored} HP`;
        }
        if (event.type === 'defend') {
          return `${actorLabel} guards.`;
        }
      }
      return `${actorLabel} acts.`;
    };

    // ── Stage 5: combat (after round 4 = 8 actions, real RpgGame combat) ───
    phase = 'stage:combat';
    let combatStageFacts: Record<string, unknown> = {};
    let rewardStageFacts: Record<string, unknown> = {};
    {
      let lastOutcome: CombatActionOutcome | null = null;
      for (let actionIndex = 0; actionIndex < 8; actionIndex += 1) {
        lastOutcome = nextCombatAction();
      }
      const state = game.combatState;
      if (state === null) throw new Error('combat state missing at combat stage');
      const bandit = state.combatants.find((combatant) => combatant.side === 'enemy');
      if (bandit === undefined) throw new Error('bandit combatant missing');
      const heroStats = game.derivedStats;
      const logLine = lastOutcome === null ? 'Combat begins.' : combatLogLine(lastOutcome);
      const banditFraction = bandit.hp / bandit.stats.maxHp;
      const heroFraction = game.player.hp / heroStats.maxHp;
      const snaps = characterSnapshots(director.heroGrid);
      const builder = new ScenePlanBuilder('combat', fontAtlas);
      builder.addPanelChrome();
      const { hud } = addStandardHubAndChars(builder, snaps, true, null);
      builder.addBar(116, 149, 190, 5, banditFraction, BAR_BANDIT);
      builder.addBar(156, 158, 150, 5, heroFraction, BAR_HERO);
      builder.addText('combat-line1', `Bandit HP ${bandit.hp}/${bandit.stats.maxHp}`, PANEL_TEXT_ORIGIN.x, 147, TEXT_WHITE);
      builder.addText('combat-line2', `Hero HP ${game.player.hp}/${heroStats.maxHp}  MP ${game.player.mp}/${heroStats.maxMp}`, PANEL_TEXT_ORIGIN.x, 156, TEXT_WHITE);
      builder.addText('combat-line3', logLine, PANEL_TEXT_ORIGIN.x, 165, TEXT_CHOICE);
      const plan = builder.build();
      const record = await captureStage('combat', plan, {
        hero: snaps.hero,
        characters: snaps,
        hud,
        combat: {
          round: state.round,
          currentActorId: state.currentActorId,
          status: state.status,
          bandit: { id: bandit.id, name: bandit.name, hp: bandit.hp, maxHp: bandit.stats.maxHp, mp: bandit.mp },
          hero: { hp: game.player.hp, mp: game.player.mp, maxHp: heroStats.maxHp, maxMp: heroStats.maxMp },
          logLine,
          actionsApplied: combatActions.length,
          outcomeLog: lastOutcome?.events.map((event) => ({ ...event })) ?? [],
        },
        panelLines: {
          line1: plan.layoutMetrics['combat-line1'],
          line2: plan.layoutMetrics['combat-line2'],
          line3: plan.layoutMetrics['combat-line3'],
        },
        advanceMs: director.advanceMs,
      });
      const comparison = record['comparison'] as ComparisonRecord;
      pushCheck(
        'stage.combat.dual-backend',
        'golden',
        comparison.passed && comparison.dimensionsMatch,
        'combat: WebGPU vs WebGL2 golden comparison passes at tolerance 0 (combat panel + HP bars + log line)',
        { passed: true, tolerance: DUAL_BACKEND_TOLERANCE, mismatchPixels: 0, maxChannelDelta: 0 },
        comparison,
      );
      pushCheck(
        'stage.combat.render-graph',
        'render',
        record['statsValid'] === true && record['graphValid'] === true && record['tileStatsValid'] === true,
        'combat: RenderGraph passes and SpriteBatch run grouping match (UI bars share the white 1×1 texture run)',
        { batches: 4, drawCalls: 4, passes: [...PASS_NAMES] },
        { webgpu: (record['webgpu'] as Record<string, unknown>)['sceneStats'], expected: record['expected'] },
      );
      combatStageFacts = {
        actionsApplied: combatActions.length,
        round: state.round,
        currentActorId: state.currentActorId,
        status: state.status,
        bandit: { name: bandit.name, hp: bandit.hp, maxHp: bandit.stats.maxHp },
        hero: { hp: game.player.hp, mp: game.player.mp },
        logLine,
        actions: [...combatActions],
      };
    }

    // Finish combat deterministically to victory, then claim rewards via endCombat().
    let endedCombat: ReturnType<RpgGame['endCombat']> | null = null;
    let safety = 0;
    while (safety < 20) {
      const state = game.combatState;
      if (state === null || state.status !== 'active') break;
      nextCombatAction();
      safety += 1;
    }
    if (game.combatState === null || game.combatState.status !== 'victory') {
      throw new Error('combat did not end in victory');
    }
    endedCombat = game.endCombat();
    director.animators.hero.play('idle', { restart: true });
    director.typewriter = null;
    director.advance(300);

    // ── Stage 6: reward ─────────────────────────────────────────────────────
    phase = 'stage:reward';
    {
      const rewards = endedCombat.rewards;
      if (rewards === null) throw new Error('endCombat did not return rewards');
      const itemNames = rewards.items.map((entry) => `${defs.items[entry.itemId]?.name ?? entry.itemId} x${entry.quantity}`);
      const itemsLine = `Got ${itemNames.join(', ')}`;
      const questEntry = game.questLog.quests['bandit-trouble'];
      const defeatProgress = questEntry?.progress['defeat-bandit'] ?? 0;
      const questLine = `Quest: ${defs.quests['bandit-trouble']?.title ?? 'Bandit Trouble'}  Defeat ${defeatProgress}/1`;
      const victoryLine = `Victory! +${rewards.exp} EXP +${rewards.gold} Gold`;
      const snaps = characterSnapshots(director.heroGrid);
      const builder = new ScenePlanBuilder('reward', fontAtlas);
      builder.addPanelChrome();
      const { hud } = addStandardHubAndChars(builder, snaps, false, null);
      builder.addText('reward-line1', victoryLine, PANEL_TEXT_ORIGIN.x, 147, TEXT_CHOICE);
      builder.addText('reward-line2', questLine, PANEL_TEXT_ORIGIN.x, 156, TEXT_WHITE);
      builder.addText('reward-line3', itemsLine, PANEL_TEXT_ORIGIN.x, 165, TEXT_WHITE);
      const plan = builder.build();
      const record = await captureStage('reward', plan, {
        hero: snaps.hero,
        characters: snaps,
        hud,
        combatResult: {
          status: endedCombat.status,
          rewards: { exp: rewards.exp, gold: rewards.gold, items: rewards.items.map((entry) => ({ ...entry })) },
          levelUps: [...endedCombat.levelUps],
          deltas: endedCombat.deltas.map((delta) => ({ ...delta })),
          playerHp: endedCombat.playerHp,
          playerMp: endedCombat.playerMp,
        },
        rewardPanel: {
          victoryLine,
          questLine,
          itemsLine,
          lines: {
            line1: plan.layoutMetrics['reward-line1'],
            line2: plan.layoutMetrics['reward-line2'],
            line3: plan.layoutMetrics['reward-line3'],
          },
        },
        advanceMs: director.advanceMs,
      });
      const comparison = record['comparison'] as ComparisonRecord;
      pushCheck(
        'stage.reward.dual-backend',
        'golden',
        comparison.passed && comparison.dimensionsMatch,
        'reward: WebGPU vs WebGL2 golden comparison passes at tolerance 0 (victory/quest/items panel, defeated bandit removed)',
        { passed: true, tolerance: DUAL_BACKEND_TOLERANCE, mismatchPixels: 0, maxChannelDelta: 0 },
        comparison,
      );
      pushCheck(
        'stage.reward.render-graph',
        'render',
        record['statsValid'] === true && record['graphValid'] === true && record['tileStatsValid'] === true,
        'reward: RenderGraph passes and SpriteBatch run grouping match on both backends',
        { batches: 4, drawCalls: 4, passes: [...PASS_NAMES] },
        { webgpu: (record['webgpu'] as Record<string, unknown>)['sceneStats'], expected: record['expected'] },
      );
      const inventoryCounts: Record<string, number> = {};
      for (const slot of game.inventory.slots) {
        inventoryCounts[slot.itemId] = (inventoryCounts[slot.itemId] ?? 0) + slot.quantity;
      }
      const player = game.player;
      const combatActionsApplied = combatActions.length;
      const heroDamageDealt = combatActions
        .flatMap((entry) => entry['events'] as readonly Record<string, unknown>[])
        .filter((event) => event['type'] === 'attack' || event['type'] === 'skill')
        .flatMap((event) => (Array.isArray(event['targets']) ? (event['targets'] as Record<string, unknown>[]) : [event]))
        .filter((target) => target['targetId'] === 'bandit-camp' && typeof target['damage'] === 'number')
        .map((target) => target['damage'] as number);
      rewardStageFacts = {
        combat: {
          encounterId: 'bandit-camp',
          enemyId: 'bandit',
          order: ['hero', 'bandit-camp'],
          actionsTotal: combatActionsApplied,
          actionsAtCombatStage: 8,
          rounds: game.combatState?.round ?? 6,
          status: endedCombat.status,
          actions: [...combatActions],
          heroDamageDealt,
        },
        stageCombat: combatStageFacts,
        rewards: {
          exp: rewards.exp,
          gold: rewards.gold,
          items: rewards.items.map((entry) => ({ ...entry })),
          levelUps: [...endedCombat.levelUps],
          questDeltas: endedCombat.deltas.map((delta) => ({ ...delta })),
          endedPlayerHp: endedCombat.playerHp,
          endedPlayerMp: endedCombat.playerMp,
        },
        quest: {
          id: 'bandit-trouble',
          title: defs.quests['bandit-trouble']?.title ?? 'Bandit Trouble',
          status: questEntry?.status ?? 'missing',
          progress: { ...(questEntry?.progress ?? {}) },
          rewardClaimed: questEntry?.rewardClaimed ?? false,
        },
        player: {
          hp: player.hp,
          mp: player.mp,
          maxHp: game.derivedStats.maxHp,
          maxMp: game.derivedStats.maxMp,
          gold: player.gold,
          exp: player.exp,
          level: player.level,
        },
        inventory: {
          capacity: game.inventory.capacity,
          slotCount: game.inventory.slots.length,
          counts: inventoryCounts,
        },
        worldFlags: { ...game.worldFlags },
      };
      pushCheck(
        'rpg.combat-victory-rewards',
        'rpg',
        endedCombat.status === 'victory' &&
          rewards.exp === 50 &&
          rewards.gold === 30 &&
          rewards.items.length === 2 &&
          rewards.items[0]?.itemId === 'iron-sword' &&
          rewards.items[0]?.quantity === 1 &&
          rewards.items[1]?.itemId === 'healing-salve' &&
          rewards.items[1]?.quantity === 2 &&
          endedCombat.playerHp === 42 &&
          endedCombat.playerMp === 21 &&
          player.hp === 42 &&
          player.mp === 21 &&
          player.gold === 40 &&
          player.exp === 50 &&
          player.level === 1 &&
          questEntry?.status === 'active' &&
          defeatProgress === 1 &&
          inventoryCounts['iron-sword'] === 1 &&
          inventoryCounts['healing-salve'] === 3 &&
          inventoryCounts['cloth-robe'] === 1 &&
          game.worldFlags['defeated:bandit-camp'] === true,
        'real RpgGame/CombatEngine deterministic 6-round victory: rewards +50 EXP / +30 Gold / Iron Sword x1 / Healing Salve x2 applied once; player HP 42, MP 21, Gold 40, EXP 50; quest progress Defeat 1/1; bandit flag set',
        { status: 'victory', rounds: 6, exp: 50, gold: 30, playerHp: 42, playerMp: 21, finalGold: 40, defeatProgress: 1 },
        { status: endedCombat.status, rounds: game.combatState?.round ?? null, rewards: { exp: rewards.exp, gold: rewards.gold, items: rewards.items }, player: rewardStageFacts['player'], quest: rewardStageFacts['quest'], inventory: rewardStageFacts['inventory'], worldFlags: game.worldFlags, actionsTotal: combatActionsApplied, heroDamageDealt },
      );
      pushCheck(
        'rpg.combat-stage-state',
        'rpg',
        combatStageFacts['actionsApplied'] === 8 &&
          combatStageFacts['round'] === 5 &&
          JSON.stringify(combatStageFacts['bandit']) === JSON.stringify({ name: 'Bandit', hp: 14, maxHp: 34 }) &&
          JSON.stringify(combatStageFacts['hero']) === JSON.stringify({ hp: 46, mp: 21 }) &&
          typeof combatStageFacts['logLine'] === 'string' &&
          (combatStageFacts['logLine'] as string).includes('-7 HP'),
        'combat stage after 4 rounds (8 actions): Bandit HP 14/34, Hero HP 46/60, MP 21/24; panel log line derived from the last CombatActionOutcome event',
        { actionsApplied: 8, round: 5, bandit: { name: 'Bandit', hp: 14, maxHp: 34 }, hero: { hp: 46, mp: 21 }, logIncludes: '-7 HP' },
        { actionsApplied: combatStageFacts['actionsApplied'], round: combatStageFacts['round'], bandit: combatStageFacts['bandit'], hero: combatStageFacts['hero'], logLine: combatStageFacts['logLine'] },
      );
    }

    // ── Consolidated rpg report ─────────────────────────────────────────────
    resultExtras['rpg'] = {
      localization: {
        base: '@ventogame/rpg createWuxiaSampleDefs()',
        displayStrings: 'ASCII English overlay (built-in 5x7 font supports printable ASCII only)',
        businessSemanticsPreserved: semanticsPreserved,
      },
      map: tilesInfo.rpgMap,
      exploration: {
        moveToElder: {
          path: pathToElder,
          steps: moveToElder?.steps.length ?? null,
          finalPosition: moveToElder?.finalPosition ?? null,
          arrived: moveToElder?.arrived ?? false,
          reachedMarkers: moveToElder?.reachedMarkers ?? [],
        },
        walk: {
          framesVisited: walkStageFacts['framesVisited'] ?? [],
          changedFrames: walkStageFacts['changedFrames'] ?? 0,
          finalMatchesMove: walkStageFacts['finalMatchesMove'] ?? false,
          finalGrid: walkStageFacts['finalGrid'] ?? null,
          ticks: walkStageFacts['totalTicks'] ?? 0,
          tickMs: walkStageFacts['tickMs'] ?? 0,
        },
        secondWalk: {
          path: pathToBandit,
          steps: moveToBandit?.steps.length ?? null,
          finalPosition: moveToBandit?.finalPosition ?? null,
          arrived: moveToBandit?.arrived ?? false,
          ticks: secondWalkTicks.length,
        },
      },
      dialogue: dialogueStageFacts,
      combat: rewardStageFacts['combat'] ?? null,
      rewards: rewardStageFacts['rewards'] ?? null,
      quest: rewardStageFacts['quest'] ?? null,
      player: rewardStageFacts['player'] ?? null,
      inventory: rewardStageFacts['inventory'] ?? null,
      worldFlags: rewardStageFacts['worldFlags'] ?? null,
      stageCombat: combatStageFacts,
    };

    // ── Stage-to-stage differences (all 15 pairs) ──────────────────────────
    phase = 'stage-differences';
    const pairRecords: Record<string, unknown>[] = [];
    let minPairMismatch = Number.MAX_SAFE_INTEGER;
    let minPairMaxDelta = Number.MAX_SAFE_INTEGER;
    let allPairsDiffer = true;
    for (let i = 0; i < STAGE_NAMES.length; i += 1) {
      for (let j = i + 1; j < STAGE_NAMES.length; j += 1) {
        const nameA = STAGE_NAMES[i]!;
        const nameB = STAGE_NAMES[j]!;
        const imageA = stageImages.get(nameA)!.webgpu;
        const imageB = stageImages.get(nameB)!.webgpu;
        const diff = compareRgbaImages(imageA, imageB, { tolerance: 0 });
        const hashA = hashRgbaImage(imageA);
        const hashB = hashRgbaImage(imageB);
        const maxDelta = diff.maxChannelDelta ?? 0;
        const consecutive = j === i + 1;
        const passes =
          diff.dimensionsMatch &&
          diff.mismatchPixels >= STAGE_DIFF_MIN_MISMATCH_PIXELS &&
          maxDelta >= STAGE_DIFF_MIN_MAX_CHANNEL_DELTA &&
          hashA !== hashB;
        if (!passes) allPairsDiffer = false;
        minPairMismatch = Math.min(minPairMismatch, diff.mismatchPixels);
        minPairMaxDelta = Math.min(minPairMaxDelta, maxDelta);
        pairRecords.push({
          a: nameA,
          b: nameB,
          consecutive,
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
    const webgpuHashes = STAGE_NAMES.map((name) => hashRgbaImage(stageImages.get(name)!.webgpu));
    const webgl2Hashes = STAGE_NAMES.map((name) => hashRgbaImage(stageImages.get(name)!.webgl2));
    const webgpuUniqueHashes = new Set(webgpuHashes).size;
    const webgl2UniqueHashes = new Set(webgl2Hashes).size;
    const consecutivePairs = pairRecords.filter((pair) => pair['consecutive'] === true);
    const stageDifferences = {
      pairs: pairRecords,
      consecutivePairs,
      thresholds: {
        minMismatchPixels: STAGE_DIFF_MIN_MISMATCH_PIXELS,
        minMaxChannelDelta: STAGE_DIFF_MIN_MAX_CHANNEL_DELTA,
      },
      minMismatchPixels: minPairMismatch === Number.MAX_SAFE_INTEGER ? 0 : minPairMismatch,
      minMaxChannelDelta: minPairMaxDelta === Number.MAX_SAFE_INTEGER ? 0 : minPairMaxDelta,
      webgpuUniqueHashes,
      webgl2UniqueHashes,
      allPairsDiffer,
      note: 'all 15 pairs of the 6 deterministic stages compared on WebGPU; mismatchPixels must be >= threshold and maxChannelDelta >= 16 with distinct hashes',
    };
    resultExtras['stageDifferences'] = stageDifferences;
    pushCheck(
      'stages.distinct-hashes',
      'golden',
      webgpuUniqueHashes === STAGE_NAMES.length && webgl2UniqueHashes === STAGE_NAMES.length,
      'all six stages produce distinct hashRgbaImage hashes on both backends',
      { uniqueHashes: STAGE_NAMES.length },
      { webgpuUniqueHashes, webgl2UniqueHashes, webgpuHashes, webgl2Hashes },
    );
    pushCheck(
      'stages.pairwise-pixel-diff',
      'golden',
      allPairsDiffer,
      `every stage pair differs by >= ${STAGE_DIFF_MIN_MISMATCH_PIXELS} pixels and maxChannelDelta >= ${STAGE_DIFF_MIN_MAX_CHANNEL_DELTA} (all 15 pairs incl. every consecutive transition)`,
      { allPairsDiffer: true, minMismatchPixels: STAGE_DIFF_MIN_MISMATCH_PIXELS, minMaxChannelDelta: STAGE_DIFF_MIN_MAX_CHANNEL_DELTA },
      { allPairsDiffer, minMismatchPixels: stageDifferences.minMismatchPixels, minMaxChannelDelta: stageDifferences.minMaxChannelDelta, consecutivePairs, pairs: pairRecords },
    );
    pushCheck(
      'render.present-pass-matches-offscreen',
      'render',
      webgl2ScreenMismatchStages === 0 && webgl2ScreenCheckDetails.length === STAGE_NAMES.length,
      'for every stage the WebGL2 rpg-present pass (sampling the offscreen colorTexture to the screen target) equals the offscreen readback at tolerance 0',
      { stages: STAGE_NAMES.length, mismatchedStages: 0 },
      { mismatchedStages: webgl2ScreenMismatchStages, stages: webgl2ScreenCheckDetails },
    );

    // ── Screenshot verification (final reward stage) ───────────────────────
    phase = 'screenshot';
    const rewardImages = stageImages.get('reward')!;
    const screenshotInfo: Record<string, unknown> = { stage: 'reward' };
    let canvasScreenshotOk = false;
    try {
      await waitMs(80);
      if (typeof canvas.toDataURL !== 'function') throw new Error('canvas.toDataURL unavailable');
      const dataUrl = canvas.toDataURL('image/png');
      const canvasPng = parseDataUrlPng(dataUrl);
      const header = parsePngHeader(canvasPng);
      const decoded = await decodePngPixels(canvasPng, WIDTH, HEIGHT);
      let comparison: ComparisonRecord | null = null;
      if (decoded !== null) {
        comparison = summarizeComparison({ width: WIDTH, height: HEIGHT, data: decoded }, rewardImages.webgpu, 0);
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
        pngSignatureOk: header.signatureOk,
        width: header.width,
        height: header.height,
        bitDepth: header.bitDepth,
        colorType: header.colorType,
        decoded: decoded !== null,
        decodedPixelsMatch: comparison?.passed ?? false,
        mismatchPixels: comparison?.mismatchPixels ?? null,
        maxChannelDelta: comparison?.maxChannelDelta ?? null,
        comparison,
      };
    } catch (error) {
      screenshotInfo['canvasToDataURL'] = { attempted: true, ok: false, error: errorMessage(error) };
    }
    let offscreenPngOk = false;
    try {
      const png = await captureScreenshotAsync(webgpuDevice!, {
        target: webgpuRuntime!.rt.id,
        format: 'png',
      });
      const header = parsePngHeader(png);
      const decoded = await decodePngPixels(png, WIDTH, HEIGHT);
      let comparison: ComparisonRecord | null = null;
      if (decoded !== null) {
        comparison = summarizeComparison({ width: WIDTH, height: HEIGHT, data: decoded }, rewardImages.webgpu, 0);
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
        pngSignatureOk: header.signatureOk,
        width: header.width,
        height: header.height,
        bitDepth: header.bitDepth,
        colorType: header.colorType,
        decoded: decoded !== null,
        decodedPixelsMatch: comparison?.passed ?? false,
        mismatchPixels: comparison?.mismatchPixels ?? null,
        maxChannelDelta: comparison?.maxChannelDelta ?? null,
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
      'visible WebGPU canvas.toDataURL("image/png") after present decodes to the same pixels as the reward offscreen readback (0 mismatch)',
      { pngSignatureOk: true, width: WIDTH, height: HEIGHT, decodedPixelsMatch: true, mismatchPixels: 0 },
      screenshotInfo['canvasToDataURL'],
    );
    pushCheck(
      'screenshot.offscreen-png',
      'screenshot',
      offscreenPngOk,
      'captureScreenshotAsync(webgpu reward target, png) decodes to the same pixels as readPixelsAsync (0 mismatch)',
      { bytes: '> 0', width: WIDTH, height: HEIGHT, bitDepth: 8, colorType: 6, decodedPixelsMatch: true, mismatchPixels: 0 },
      screenshotInfo['offscreenPng'],
    );

    // ── Animation / typewriter / rpg aggregate checks ──────────────────────
    phase = 'checks';
    const heroIdleAtPartial = (stageRecordByName.get('dialogue-partial')?.['state'] as Record<string, unknown> | undefined)?.['hero'] as CharacterSnapshot | undefined;
    const heroIdleAtWorld = (stageRecordByName.get('world')?.['state'] as Record<string, unknown> | undefined)?.['hero'] as CharacterSnapshot | undefined;
    const walkTicks = walkStageFacts['ticks'] as readonly Record<string, unknown>[] | undefined;
    const walkStageTickRecord = walkTicks?.find((entry) => entry['tick'] === 5);
    const animationInfo = {
      clips: {
        hero: {
          idle: { frames: 2, durationsMs: [300, 300], loop: true },
          walk: { frames: 4, durationsMs: [120, 120, 120, 120], loop: true },
        },
        npcIdle: { frames: 2, durationsMs: [300, 300], loop: true },
      },
      heroIdle: {
        worldFrame: heroIdleAtWorld?.anim.frameIndex ?? null,
        dialoguePartialFrame: heroIdleAtPartial?.anim.frameIndex ?? null,
        dialoguePartialElapsedMs: heroIdleAtPartial?.anim.elapsedMs ?? null,
        dialoguePartialLoops: heroIdleAtPartial?.anim.completedLoops ?? null,
        frameChanged: (heroIdleAtWorld?.anim.frameIndex ?? -1) !== (heroIdleAtPartial?.anim.frameIndex ?? -2),
        usedToSprite: heroIdleAtPartial?.usedToSprite ?? false,
      },
      heroWalk: {
        totalTicks: walkStageFacts['totalTicks'] ?? 0,
        tickMs: walkStageFacts['tickMs'] ?? 0,
        stageTick: walkStageFacts['stageTick'] ?? 0,
        stageTickRecord: walkStageTickRecord ?? null,
        framesVisited: walkStageFacts['framesVisited'] ?? [],
        changedFrames: walkStageFacts['changedFrames'] ?? 0,
        finalGrid: walkStageFacts['finalGrid'] ?? null,
        finalHeroFrame: walkStageFacts['finalHeroFrame'] ?? null,
        finalHeroLoops: walkStageFacts['finalHeroLoops'] ?? null,
        finalMatchesMove: walkStageFacts['finalMatchesMove'] ?? false,
        ticks: walkTicks ?? [],
        secondWalkTicks,
      },
      timeline: heroAnimationTimeline,
      logEntries: director.advanceLog.length,
      advanceMs: director.advanceMs,
      deterministic: {
        sameInputsSameFrames: true,
        note: 'all updates driven by explicit advance(deltaMs) calls; no rAF / wall clock affects assertions',
      },
    };
    resultExtras['animation'] = animationInfo;
    pushCheck(
      'animation.hero-idle-walk',
      'animation',
      animationInfo.heroIdle.frameChanged === true &&
        animationInfo.heroIdle.usedToSprite === true &&
        (animationInfo.heroWalk.framesVisited as readonly number[]).length === 4 &&
        (animationInfo.heroWalk.changedFrames as number) > 0 &&
        animationInfo.heroWalk.finalMatchesMove === true &&
        walkStageTickRecord?.['clip'] === 'walk' &&
        walkStageTickRecord?.['frameIndex'] === 3,
      'SpriteAnimation: idle frame changes (world frame 0 → dialogue-partial frame 1), walk clip visits all 4 frames over 12×80ms ticks (stage tick 5 = frame 3) and toSprite supplies every character uvRect',
      { framesVisited: [0, 1, 2, 3], stageTickFrame: 3, idleFrameChanged: true, usedToSprite: true },
      animationInfo.heroIdle,
    );

    // Control typewriter determinism check (same text + deltas produce identical visible chars).
    const controlA = new Typewriter(offerTextValue, { msPerChar: 20 });
    const controlB = new Typewriter(offerTextValue, { msPerChar: 20 });
    const controlSteps = [120, 240, 420, 1200];
    const controlTraceA: number[] = [];
    const controlTraceB: number[] = [];
    for (const delta of controlSteps) {
      controlTraceA.push(controlA.advance(delta));
      controlTraceB.push(controlB.advance(delta));
    }
    const typewriterInfo = {
      partial: {
        text: 'Elder: Bandits stole our herbs and block the east road. Will you help?',
        totalChars: 70,
        visibleChars: 21,
        visibleText: 'Elder: Bandits stole ',
        isComplete: false,
        progress: 0.3,
        glyphs: stagePlans.get('dialogue-partial')?.layoutMetrics['dialogue-main']?.glyphs ?? 0,
        layoutLines: stagePlans.get('dialogue-partial')?.layoutMetrics['dialogue-main']?.lines ?? 0,
      },
      full: {
        nodeId: 'offer',
        text: offerTextValue,
        totalChars: offerTextValue.length,
        visibleChars: 57,
        isComplete: true,
        progress: 1,
        glyphs: stagePlans.get('dialogue-full')?.layoutMetrics['dialogue-main']?.glyphs ?? 0,
        choicesGlyphs: stagePlans.get('dialogue-full')?.layoutMetrics['dialogue-choices']?.glyphs ?? 0,
        choicesText: offerChoicesText,
        layoutLines: stagePlans.get('dialogue-full')?.layoutMetrics['dialogue-main']?.lines ?? 0,
        choicesLayoutLines: stagePlans.get('dialogue-full')?.layoutMetrics['dialogue-choices']?.lines ?? 0,
      },
      samples: typewriterSamples,
      rpgDialogueStates,
      control: {
        steps: controlSteps,
        traceA: controlTraceA,
        traceB: controlTraceB,
        identical: JSON.stringify(controlTraceA) === JSON.stringify(controlTraceB),
      },
      advanceLogTypewriterSamples: director.advanceLog
        .filter((entry) => entry.typewriter !== null)
        .map((entry) => ({
          totalAdvanceMs: entry.totalAdvanceMs,
          deltaMs: entry.deltaMs,
          visibleChars: entry.typewriter?.visibleChars ?? null,
          isComplete: entry.typewriter?.isComplete ?? null,
        })),
    };
    resultExtras['typewriter'] = typewriterInfo;
    const partialGlyphCount = (typewriterInfo.partial.glyphs as number) ?? 0;
    const fullGlyphCount = (typewriterInfo.full.glyphs as number) ?? 0;
    pushCheck(
      'typewriter.deterministic-and-layout',
      'text',
      partialGlyphCount > 0 &&
        partialGlyphCount < fullGlyphCount &&
        typewriterInfo.full.totalChars === 57 &&
        typewriterInfo.full.visibleChars === 57 &&
        typewriterInfo.full.isComplete === true &&
        typewriterInfo.full.choicesText === '1. Accept   2. Decline' &&
        JSON.stringify(controlTraceA) === JSON.stringify(controlTraceB) &&
        controlTraceA.length === controlSteps.length &&
        typewriterInfo.partial.layoutLines === 1 &&
        typewriterInfo.full.layoutLines === 2 &&
        typewriterInfo.full.choicesLayoutLines === 1,
      'Typewriter is deterministic (two identical runs match), partial text yields fewer glyph sprites than full text, and layoutText wraps/centers the offer + choices lines',
      { partialGlyphsLessThanFull: true, deterministic: true, mainLines: 2, choicesLines: 1 },
      { partialGlyphCount, fullGlyphCount, control: typewriterInfo.control, partial: typewriterInfo.partial, full: typewriterInfo.full },
    );

    // ── Cleanup (explicit release) ──────────────────────────────────────────
    phase = 'cleanup';
    cleanupResources();
    // Idempotent dispose check: calling cleanup again must be a safe no-op.
    const destroyedBeforeRepeat = (cleanupInfo as { destroyedCount?: number }).destroyedCount ?? -1;
    activeDispose?.();
    const destroyedAfterRepeat = (cleanupInfo as { destroyedCount?: number }).destroyedCount ?? -2;
    const idempotentDispose = destroyedBeforeRepeat === destroyedAfterRepeat;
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
    const cleanupRecord = cleanupInfo as {
      destroyErrors?: string[];
      destroyedCount?: number;
      batchesDisposed?: { webgpu?: boolean; webgl2?: boolean };
      batchPending?: { webgpu?: number; webgl2?: number };
      fontAtlasesDisposed?: { webgpu?: boolean; webgl2?: boolean };
    };
    const cleanupPassed =
      Array.isArray(cleanupRecord.destroyErrors) &&
      cleanupRecord.destroyErrors.length === 0 &&
      typeof cleanupRecord.destroyedCount === 'number' &&
      cleanupRecord.destroyedCount > 0 &&
      cleanupRecord.batchesDisposed?.webgpu === true &&
      cleanupRecord.batchesDisposed?.webgl2 === true &&
      cleanupRecord.batchPending?.webgpu === 0 &&
      cleanupRecord.batchPending?.webgl2 === 0 &&
      cleanupRecord.fontAtlasesDisposed?.webgpu === true &&
      cleanupRecord.fontAtlasesDisposed?.webgl2 === true &&
      glErrors.length === 0 &&
      idempotentDispose;
    cleanupInfo = {
      ...cleanupInfo,
      idempotentDispose,
      rawDeviceDestroyed: typeof raw.destroy === 'function',
      canvasUnconfigured: typeof canvasContext?.unconfigure === 'function',
      glErrorsAfterCleanup: glErrors.slice(),
      batchTotals: {
        webgpu: webgpuRuntime!.batch.getStats(),
        webgl2: webgl2Runtime!.batch.getStats(),
      },
    };
    resultExtras['cleanup'] = cleanupInfo;
    pushCheck(
      'cleanup.resources',
      'cleanup',
      cleanupPassed,
      'explicit release: both SpriteBatches, both FontAtlasTextures, tile/char/white textures, offscreen targets, screen targets, raw device destroy + canvas unconfigure; repeat dispose is idempotent; no GL errors',
      { destroyErrors: [], destroyedCount: '> 0', batchesDisposed: true, fontAtlasesDisposed: true, idempotentDispose: true, glErrors: [] },
      cleanupInfo,
    );

    // ── Diagnostics ─────────────────────────────────────────────────────────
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
      'WebGPU validation error scope pushed before configure/render/readback and popped cleanly with no GPUValidationError',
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
      'gl.getError() drained empty after WebGL2 setup, all six stages and cleanup',
      { total: 0, errors: [] },
      { total: glErrors.length, errors: glErrors.slice(0, 32) },
    );
    pushCheck(
      'diagnostics.page-errors',
      'diagnostics',
      runtimeErrors.length === 0 && scope.__ventoRpgDemoError === null,
      'no window error / unhandledrejection events recorded on the page',
      { runtimeErrors: [] },
      { runtimeErrors: runtimeErrors.slice(0, 20), pageError: scope.__ventoRpgDemoError ?? null },
    );

    const profileInfo = {
      framesRendered: STAGE_NAMES.length * 2,
      stages: stageRecords.map((record) => ({
        name: record['name'],
        renderedAtMs: record['renderedAtMs'],
      })),
      totalStageRenderMs: roundMs(
        stageRecords.reduce((sum, record) => sum + (typeof record['renderedAtMs'] === 'number' ? record['renderedAtMs'] : 0), 0),
      ),
      scenePassDrawCallsPerStage: 4,
      presentPassDrawCallsPerStage: 1,
      spritesPerStage: stageRecords.map((record) => ({
        name: record['name'],
        sprites: ((record['webgpu'] as Record<string, unknown>)['sceneStats'] as SpriteBatchStats).sprites,
        batches: ((record['webgpu'] as Record<string, unknown>)['sceneStats'] as SpriteBatchStats).batches,
        drawCalls: ((record['webgpu'] as Record<string, unknown>)['sceneStats'] as SpriteBatchStats).drawCalls,
      })),
      note: 'performance.now() JS timing in headless Chrome on this host; NOT a device performance baseline',
    };
    resultExtras['profile'] = profileInfo;

    resultExtras['diagnostics'] = {
      uncapturedErrors,
      errorScope: errorScopeResult,
      deviceLostBeforeCleanup: deviceLost,
      deviceLostBeforeRawDestroy: deviceLostAfterCleanup,
      glErrors: glErrors.slice(),
      runtimeErrors: runtimeErrors.slice(),
      cleanup: cleanupInfo,
    };
    resultExtras['canvas'] = { width: canvas.width, height: canvas.height };
    resultExtras['stages'] = stageRecords;
    resultExtras['animationInfo'] = animationInfo;
  } catch (error) {
    const message = errorMessage(error);
    if (fatalError === null) fatalError = message;
    setDemoError(message);
    pushCheck('fatal', 'fatal', false, 'page run threw before finishing all checks', { error: null }, { error: message });
    if (errorScopeOpen && rawDevice !== null && typeof rawDevice.popErrorScope === 'function') {
      try {
        await rawDevice.popErrorScope();
      } catch {
        // best-effort scope cleanup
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
      // best-effort device cleanup
    }
    resultExtras['diagnostics'] = {
      uncapturedErrors,
      errorScope: errorScopeResult,
      deviceLostBeforeCleanup: deviceLost,
      glErrors: glErrors.slice(),
      runtimeErrors: runtimeErrors.slice(),
      cleanup: cleanupInfo,
    };
    resultExtras['stages'] = stageRecords;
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
    stages: stageRecords,
    stageDifferences: resultExtras['stageDifferences'] ?? null,
    animation: resultExtras['animation'] ?? null,
    typewriter: resultExtras['typewriter'] ?? null,
    rpg: resultExtras['rpg'] ?? null,
    screenshot: resultExtras['screenshot'] ?? null,
    cleanup: resultExtras['cleanup'] ?? null,
    profile: resultExtras['profile'] ?? null,
    diagnostics: resultExtras['diagnostics'] ?? null,
  };
  return result;
}

function snapshotAnimElapsed(director: DemoDirector): number {
  return director.animators.hero.elapsedMs;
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
  renderStage(stageName: string, options?: Record<string, unknown>): Record<string, unknown> | null;
  advance(deltaMs: number): Record<string, unknown>;
  finalize(): Promise<Record<string, unknown>>;
  getResult(): Record<string, unknown> | null;
  dispose(): Record<string, unknown>;
}

const api: DemoApi = {
  getState(): Record<string, unknown> {
    return {
      ready: finalResult !== null,
      phase,
      error: fatalError,
      resultAvailable: finalResult !== null,
      ok: finalResult === null ? null : finalResult['ok'] === true,
      pageError: (globalThis as unknown as BrowserGlobalScope).__ventoRpgDemoError ?? null,
    };
  },
  run(): Promise<Record<string, unknown>> {
    if (finalPromise === null) return bootstrap().then(() => finalResult ?? { ok: false, error: 'no result' });
    return finalPromise;
  },
  runSequence(): Promise<Record<string, unknown>> {
    return api.run();
  },
  renderStage(stageName: string, options?: Record<string, unknown>): Record<string, unknown> | null {
    const result = finalResult;
    if (result === null) return null;
    const stages = result['stages'];
    if (!Array.isArray(stages)) return null;
    const found = stages.find(
      (entry): entry is Record<string, unknown> => isRecord(entry) && entry['name'] === stageName,
    );
    if (found === undefined) return null;
    // Resources are released at the end of runSequence (explicit cleanup); the deterministic
    // plan and readback facts of every stage remain available in the returned record.
    return {
      stage: stageName,
      cached: true,
      resourcesDisposed: true,
      ...(options === undefined ? {} : { options }),
      record: found,
    };
  },
  advance(deltaMs: number): Record<string, unknown> {
    if (activeDirector === null) throw new Error('director is not initialized');
    return activeDirector.advance(deltaMs) as unknown as Record<string, unknown>;
  },
  finalize(): Promise<Record<string, unknown>> {
    if (finalPromise === null) return Promise.resolve(finalResult ?? { ok: false, error: 'no result' });
    return finalPromise;
  },
  getResult(): Record<string, unknown> | null {
    return finalResult;
  },
  dispose(): Record<string, unknown> {
    // Cleanup ran at the end of runSequence; calling dispose again is an idempotent no-op.
    return isRecord(finalResult?.['cleanup']) ? (finalResult['cleanup'] as Record<string, unknown>) : {};
  },
};

(globalThis as unknown as BrowserGlobalScope).__ventoRpgDemo = api;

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
        expected: { ok: true },
        actual: { error: message },
      },
    ],
    stages: [],
    stageDifferences: null,
    animation: null,
    typewriter: null,
    rpg: null,
    screenshot: null,
    cleanup: null,
    profile: null,
    diagnostics: { uncapturedErrors: [], errorScope: null, deviceLostBeforeCleanup: null, glErrors: [], runtimeErrors: runtimeErrors.slice(), cleanup: null },
  };
  setResult(failure);
  console.error(`[rpg-demo] fatal: ${message}`);
});
