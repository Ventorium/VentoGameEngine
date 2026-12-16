/**
 * 文本精灵生成与 SpriteBatch 接入（复用现有 `@ventogame/renderer-2d` 2D 渲染链路）。
 *
 * - `buildTextSprites` 把 `TextLayout.glyphs` 转成 `Sprite[]`（每字形 1 个 sprite；
 *   空格 / 空文本不产生 sprite），保持排版顺序（行序 → 字符序），不重排、不排序；
 * - `addTextToBatch` 先完整校验并生成 `Sprite[]`，再按顺序调用 `SpriteBatch.add`；
 * - 本包不创建 GPU pipeline / shader / bind group，不重复实现 2D 渲染器，
 *   不拥有设备 / 纹理（纹理由 `uploadFontAtlas` / 调用方拥有，SpriteBatch 由调用方拥有）；
 * - 锚点 / 缩放：排版块矩形的 `(anchorX * layout.width, anchorY * layout.height)` 映射到世界
 *   坐标 `(x, y)`（缺省 `x=0, y=0`、锚点 `0,0` 即排版块左上角）；`scale`（> 0，缺省 1）
 *   以该锚点为中心缩放字形相对位置、尺寸与位置偏移。`tint` 直接作为 `Sprite.tint`
 *   （缺省 `[1,1,1,1]`），由 sprite-batch 着色器乘到采样颜色上。
 * - 生成的 `Sprite.uvRect` 使用引擎 UV 空间（v 向上）：左上顶点在 SpriteBatch 内取
 *   `(u0, v1)`，与图集数据 bottom-up 行序（ADR-0026：数据第 0 行 = v=0）匹配；
 *   不需要调用方按后端翻转 UV 或像素数据。
 */

import type { TextureHandle } from '@ventogame/graphics';
import type { Sprite, SpriteBatch, SpriteUvRect } from '@ventogame/renderer-2d';

import type { TextLayout, TextLayoutGlyph } from './layout';
import {
  assertFiniteNumber,
  assertPositiveFinite,
  invalidArgument,
  isRecord,
} from './validation';

export interface TextSpriteOptions {
  /** 世界坐标偏移（锚点映射到的位置）；缺省 0。 */
  readonly x?: number;
  readonly y?: number;
  /** Sprite tint [r,g,b,a]（有限数字）；缺省 `[1,1,1,1]`。 */
  readonly tint?: readonly [number, number, number, number];
  /** 水平锚点（[0,1]，相对排版块宽）；缺省 0（左）。 */
  readonly anchorX?: number;
  /** 垂直锚点（[0,1]，相对排版块高）；缺省 0（上）。 */
  readonly anchorY?: number;
  /** 以锚点为中心的额外缩放（> 0 有限数字）；缺省 1。 */
  readonly scale?: number;
}

const SPRITE_OPTIONS_HINT =
  '传入 { x?, y?, tint?: [r,g,b,a], anchorX?/anchorY? ∈ [0,1], scale? > 0 }；省略使用缺省值';
const LAYOUT_HINT =
  '传入 layoutText(...) 的结果（含 width/height/lines/glyphs，每个 glyph 含 x/y/width/height/uvRect）';
const TEXTURE_HINT = 'texture 必须是当前 GraphicsDevice 创建且未销毁的 TextureHandle（正整数）';

interface ResolvedSpriteOptions {
  readonly x: number;
  readonly y: number;
  readonly tint: readonly [number, number, number, number];
  readonly anchorX: number;
  readonly anchorY: number;
  readonly scale: number;
}

function resolveSpriteOptions(options: unknown): ResolvedSpriteOptions {
  if (!isRecord(options)) {
    invalidArgument('TextSpriteOptions 必须是对象', SPRITE_OPTIONS_HINT);
  }
  const raw = options as Readonly<Record<string, unknown>>;
  const x = raw['x'] === undefined ? 0 : assertFiniteNumber(raw['x'], 'options.x', SPRITE_OPTIONS_HINT);
  const y = raw['y'] === undefined ? 0 : assertFiniteNumber(raw['y'], 'options.y', SPRITE_OPTIONS_HINT);
  const rawTint = raw['tint'];
  let tint: readonly [number, number, number, number] = [1, 1, 1, 1];
  if (rawTint !== undefined) {
    if (!Array.isArray(rawTint) || rawTint.length !== 4) {
      invalidArgument('options.tint 必须是 4 个有限数字组成的数组 [r,g,b,a]', SPRITE_OPTIONS_HINT);
    }
    tint = [
      assertFiniteNumber(rawTint[0], 'options.tint[0]', SPRITE_OPTIONS_HINT),
      assertFiniteNumber(rawTint[1], 'options.tint[1]', SPRITE_OPTIONS_HINT),
      assertFiniteNumber(rawTint[2], 'options.tint[2]', SPRITE_OPTIONS_HINT),
      assertFiniteNumber(rawTint[3], 'options.tint[3]', SPRITE_OPTIONS_HINT),
    ];
  }
  const rawAnchorX = raw['anchorX'];
  const anchorX =
    rawAnchorX === undefined ? 0 : assertFiniteNumber(rawAnchorX, 'options.anchorX', SPRITE_OPTIONS_HINT);
  const rawAnchorY = raw['anchorY'];
  const anchorY =
    rawAnchorY === undefined ? 0 : assertFiniteNumber(rawAnchorY, 'options.anchorY', SPRITE_OPTIONS_HINT);
  if (anchorX < 0 || anchorX > 1) {
    invalidArgument(`options.anchorX 必须在 [0,1] 内，收到 ${String(anchorX)}`, SPRITE_OPTIONS_HINT);
  }
  if (anchorY < 0 || anchorY > 1) {
    invalidArgument(`options.anchorY 必须在 [0,1] 内，收到 ${String(anchorY)}`, SPRITE_OPTIONS_HINT);
  }
  const rawScale = raw['scale'];
  const scale =
    rawScale === undefined ? 1 : assertPositiveFinite(rawScale, 'options.scale', SPRITE_OPTIONS_HINT);
  return { x, y, tint, anchorX, anchorY, scale };
}

function validateUvRect(value: unknown, char: string): SpriteUvRect {
  if (!isRecord(value)) {
    invalidArgument(
      `layout glyph ${JSON.stringify(char)} 的 uvRect 必须是 { u0, v0, u1, v1 } 对象`,
      LAYOUT_HINT,
    );
  }
  const raw = value as Readonly<Record<string, unknown>>;
  return {
    u0: assertFiniteNumber(raw['u0'], `glyph(${JSON.stringify(char)}).uvRect.u0`, LAYOUT_HINT),
    v0: assertFiniteNumber(raw['v0'], `glyph(${JSON.stringify(char)}).uvRect.v0`, LAYOUT_HINT),
    u1: assertFiniteNumber(raw['u1'], `glyph(${JSON.stringify(char)}).uvRect.u1`, LAYOUT_HINT),
    v1: assertFiniteNumber(raw['v1'], `glyph(${JSON.stringify(char)}).uvRect.v1`, LAYOUT_HINT),
  };
}

function validateLayout(layout: unknown): TextLayout {
  if (!isRecord(layout)) {
    invalidArgument('layout 必须是 TextLayout 对象', LAYOUT_HINT);
  }
  const raw = layout as Readonly<Record<string, unknown>>;
  const width = raw['width'];
  const height = raw['height'];
  if (typeof width !== 'number' || !Number.isFinite(width) || width < 0) {
    invalidArgument('layout.width 必须是非负有限数字', LAYOUT_HINT);
  }
  if (typeof height !== 'number' || !Number.isFinite(height) || height < 0) {
    invalidArgument('layout.height 必须是非负有限数字', LAYOUT_HINT);
  }
  const glyphs = raw['glyphs'];
  if (!Array.isArray(glyphs)) {
    invalidArgument('layout.glyphs 必须是数组', LAYOUT_HINT);
  }
  return layout as unknown as TextLayout;
}

function validateGlyph(glyph: unknown, index: number): TextLayoutGlyph {
  if (!isRecord(glyph)) {
    invalidArgument(`layout.glyphs[${index}] 必须是 TextLayoutGlyph 对象`, LAYOUT_HINT);
  }
  const raw = glyph as Readonly<Record<string, unknown>>;
  const char = raw['char'];
  if (typeof char !== 'string' || Array.from(char).length !== 1) {
    invalidArgument(`layout.glyphs[${index}].char 必须是单字符字符串`, LAYOUT_HINT);
  }
  assertFiniteNumber(raw['x'], `layout.glyphs[${index}].x`, LAYOUT_HINT);
  assertFiniteNumber(raw['y'], `layout.glyphs[${index}].y`, LAYOUT_HINT);
  assertPositiveFinite(raw['width'], `layout.glyphs[${index}].width`, LAYOUT_HINT);
  assertPositiveFinite(raw['height'], `layout.glyphs[${index}].height`, LAYOUT_HINT);
  validateUvRect(raw['uvRect'], char);
  return glyph as unknown as TextLayoutGlyph;
}

function validateTextureHandle(texture: unknown): TextureHandle {
  if (typeof texture !== 'number' || !Number.isSafeInteger(texture) || texture <= 0) {
    invalidArgument(
      `texture 必须是正整数 TextureHandle，收到 ${String(texture)}`,
      TEXTURE_HINT,
    );
  }
  return texture as TextureHandle;
}

/**
 * 把排版结果转成 `Sprite[]`（每字形 1 个；空格不产生 sprite；保持顺序）。
 *
 * 参数非法（layout / texture / options）抛 `INVALID_ARGUMENT`。
 */
export function buildTextSprites(
  layout: TextLayout,
  texture: TextureHandle,
  options: TextSpriteOptions = {},
): Sprite[] {
  const validatedLayout = validateLayout(layout);
  const validatedTexture = validateTextureHandle(texture);
  const resolved = resolveSpriteOptions(options);

  const glyphs = validatedLayout.glyphs;
  const validationCount = glyphs.length;
  for (let i = 0; i < validationCount; i += 1) {
    validateGlyph(glyphs[i], i);
  }

  const anchorPxX = resolved.anchorX * validatedLayout.width;
  const anchorPxY = resolved.anchorY * validatedLayout.height;
  const sprites: Sprite[] = [];
  for (let i = 0; i < glyphs.length; i += 1) {
    const glyph = glyphs[i]!;
    const uvRect = validateUvRect(glyph.uvRect, glyph.char);
    sprites.push({
      texture: validatedTexture,
      x: resolved.x + (glyph.x - anchorPxX) * resolved.scale,
      y: resolved.y + (glyph.y - anchorPxY) * resolved.scale,
      width: glyph.width * resolved.scale,
      height: glyph.height * resolved.scale,
      tint: resolved.tint,
      uvRect,
    });
  }
  return sprites;
}

/**
 * 生成文本精灵并依次 `SpriteBatch.add(sprite)`（不重排、不提交渲染）。
 *
 * 先完成全部校验与精灵生成，再调用 `batch.add`；返回新增 sprite 数。
 * `batch` 必须是含 `add(sprite)` 的 `SpriteBatch`（已 dispose 时由其抛 `INVALID_STATE`）。
 */
export function addTextToBatch(
  batch: SpriteBatch,
  layout: TextLayout,
  texture: TextureHandle,
  options: TextSpriteOptions = {},
): number {
  if (!isRecord(batch) || typeof batch['add'] !== 'function') {
    invalidArgument(
      'batch 必须是 SpriteBatch（提供 add(sprite) 方法）',
      '传入 new SpriteBatch(device, { shader, ... }) 实例；本包不创建渲染管线',
    );
  }
  const sprites = buildTextSprites(layout, texture, options);
  const target = batch as unknown as Pick<SpriteBatch, 'add'>;
  for (const sprite of sprites) {
    target.add(sprite);
  }
  return sprites.length;
}
