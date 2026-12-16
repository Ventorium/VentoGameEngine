/**
 * SpriteBatch：2D 精灵批处理（ADR-0022 §2–§3，后端无关）。
 *
 * 职责：
 * - 接收着色器（`SpriteBatchShader`：vertex / fragment 代码 + 逐阶段 binding meta + 语言）：
 *   WebGL2 使用构建期生成的 GLSL ES 3.00 变体，WebGPU 使用 WGSL 源码（同一份源码按
 *   `vertexEntryPoint` / `fragmentEntryPoint` 创建两个 stage 句柄）；
 * - 创建并显式拥有 UBO（64 字节 viewProjection）、vertex buffer（`maxSpritesPerDraw * 4 * 32` 字节）、
 *   index buffer（`maxSpritesPerDraw * 6` 个 uint32 索引）、sampler、BindGroupLayout、
 *   两个 stage shader 与 pipeline；
 * - `add()` 校验并计算精灵顶点（位置 / UV / tint），严格按提交顺序缓存；
 * - `render(pass, camera)` 写一次 UBO，按**相邻同纹理 run** 分组（不重排），按
 *   `maxSpritesPerDraw` 拆块，每块写顶点 / 绑定 / `drawIndexed`；不设置 viewport / scissor；
 * - `dispose()` 幂等销毁全部自有句柄（含缓存的 BindGroup），不销毁调用方纹理。
 *
 * 约束：
 * - 不按后端名分支，不直接引用 WebGL2 / WebGPU API，不读文件系统（生成物由调用方注入）；
 * - 不提前吞掉设备在 bind group / draw 时抛出的错误（例如已销毁纹理 → `NOT_FOUND`）。
 */

import { EngineError } from '@ventogame/core';
import {
  loadNagaShaderMeta,
  type BindGroupHandle,
  type BindGroupLayoutHandle,
  type BlendMode,
  type BufferHandle,
  type DepthFormat,
  type GraphicsDevice,
  type LoadedNagaShaderStage,
  type PassEncoder,
  type PipelineHandle,
  type PixelFormat,
  type ResourceHandle,
  type SamplerDesc,
  type SamplerHandle,
  type ShaderBindingMeta,
  type ShaderHandle,
  type ShaderLanguage,
  type TextureHandle,
} from '@ventogame/graphics';

import { OrthographicCamera2D } from './camera';
import { assertFiniteNumber, assertPositiveFinite, invalidArgument, isRecord } from './validation';

const SPRITE_VERTEX_STRIDE_BYTES = 32;
const SPRITE_VERTEX_FLOATS = 8;
const SPRITE_QUAD_VERTICES = 4;
const SPRITE_QUAD_INDICES = 6;
const SPRITE_QUAD_FLOATS = SPRITE_QUAD_VERTICES * SPRITE_VERTEX_FLOATS;
const UNIFORM_BUFFER_BYTES = 64;
const DEFAULT_MAX_SPRITES_PER_DRAW = 1024;

const SHADER_HINT =
  '传入 spriteBatchShaderFromGenerated(meta, files) 或 spriteBatchShaderFromWgsl(code, options) 的结果：含 vertexCode / fragmentCode、vertexBindings / fragmentBindings';
const WGSL_SHADER_HINT =
  '传入 assets/shaders/sprite-batch.wgsl 的 WGSL 文本与逐阶段 binding meta；不要在 renderer 中手写 GLSL 或运行时转译';
const MAX_SPRITES_HINT =
  'maxSpritesPerDraw 必须是正安全整数，且顶点 / 索引缓冲不超过设备 maxBufferSize';
const SPRITE_HINT =
  'Sprite 必须含 texture、x、y、width>0、height>0；originX/originY ∈ [0,1]；rotation、tint[4]、uvRect 均为有限数字';
const TEXTURE_HANDLE_HINT = 'texture 必须是当前 GraphicsDevice 创建且未销毁的 TextureHandle（能通过 createBindGroup 校验）';
const DISPOSED_HINT = 'SpriteBatch 已 dispose；重新创建 SpriteBatch，或检查资源生命周期调用顺序';

export interface SpriteUvRect {
  /** 左边界纹理坐标。 */
  readonly u0: number;
  /** 底边纹理坐标（引擎 UV 约定 v 向上；WGSL 变体在渲染器内部按着色器约定适配）。 */
  readonly v0: number;
  /** 右边界纹理坐标。 */
  readonly u1: number;
  /** 顶边纹理坐标（引擎 UV 约定 v 向上；WGSL 变体在渲染器内部按着色器约定适配）。 */
  readonly v1: number;
}

/**
 * 一个 Sprite 描述（ADR-0022 §2）。
 *
 * 四边形顶点顺序：左上 → 右上 → 右下 → 左下，引擎 UV 分别为
 * `(u0, v1)` / `(u1, v1)` / `(u1, v0)` / `(u0, v0)`。
 * `originX/originY` 缺省 0,0（左上角为锚点）；`tint` 缺省 `[1,1,1,1]`；
 * `uvRect` 缺省 `{ u0: 0, v0: 0, u1: 1, v1: 1 }`。
 *
 * 跨后端 UV / 坐标约定（ADR-0026）：`uvRect` 始终用引擎 UV 空间（v 向上）表达，
 * 调用方上传纹理数据时按 `writeTexture` 契约（数据第 0 行对应 v=0）准备即可。
 * GLSL ES 3.00 变体（naga 构建期产物）内置 `gl_Position.y` 翻转、使用 GL 物理纹理
 * 布局；WGSL 变体由原生 WebGPU 设备直接执行，`SpriteBatch` 在写 UBO 时翻转
 * clip.y 行（等价 naga 的 Y 翻转），并在顶点 UV 上应用 `v' = 1 - v`；WebGPU 后端
 * `writeTexture` 同时按行序归一化上传数据，使上传纹理与 RenderTarget colorTexture
 * 采样在两个后端逐像素一致。该适配只取决于 `shader.language` 与后端纹理上传约定，
 * 不按设备后端名分支。
 */
export interface Sprite {
  readonly texture: TextureHandle;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly originX?: number;
  readonly originY?: number;
  /** 弧度；在 y 向下世界坐标中正角度为屏幕顺时针。 */
  readonly rotation?: number;
  readonly tint?: readonly [number, number, number, number];
  readonly uvRect?: SpriteUvRect;
}

/**
 * sprite-batch 着色器变体（纯数据，可序列化）：
 * 逐阶段源码 + 逐阶段 binding meta + 入口点 + 着色器语言。
 *
 * `language` 由同一 `SpriteBatch` 的 vertex / fragment 两个 stage 共用，缺省为
 * `'glsl-es-300'`（保持既有 WebGL2 行为）。GLSL ES 3.00 是构建期由 naga 从 WGSL
 * 生成的产物；WebGPU 路径传 `'wgsl'`，此时 `vertexCode` / `fragmentCode` 直接是
 * WGSL 源码（同一份模块源码可同时用于两个 stage），阶段入口由
 * `vertexEntryPoint` / `fragmentEntryPoint` 指定。渲染器不按后端名分支，只把
 * `language` 原样传给设备（语言是否被当前设备支持由设备按 `caps.shaderLanguage` 判定）。
 *
 * 约定差异（ADR-0026）绑定在着色器变体上，而不是设备后端名：
 * - `'glsl-es-300'`：naga 生成的 GLSL 已包含 `gl_Position.y` 翻转与 WebGPU→GL 的
 *   Z 映射；顶点 UV 保持 `(u0,v1)/(u1,v1)/(u1,v0)/(u0,v0)`，UBO 写入相机原始矩阵；
 * - `'wgsl'`：WGSL 源不含 GL 坐标调整；`SpriteBatch` 写 UBO 时翻转 clip.y 行，
 *   顶点 UV 写为 `1 - v`（与 WebGPU 后端 `writeTexture` 行序归一化配套）。
 */
export interface SpriteBatchShader {
  readonly vertexCode: string;
  readonly fragmentCode: string;
  readonly vertexBindings: ShaderBindingMeta;
  readonly fragmentBindings: ShaderBindingMeta;
  readonly vertexEntryPoint?: string;
  readonly fragmentEntryPoint?: string;
  /** 同一 batch 的 vertex / fragment 共用语言；缺省 `'glsl-es-300'`。 */
  readonly language?: ShaderLanguage;
}

/** `spriteBatchShaderFromWgsl` 的选项。 */
export interface SpriteBatchWgslShaderOptions {
  /** vertex 阶段 binding meta（与 WGSL `@group` / `@binding` 对齐，纯数据）。 */
  readonly vertexBindings: ShaderBindingMeta;
  /** fragment 阶段 binding meta（与 WGSL `@group` / `@binding` 对齐，纯数据）。 */
  readonly fragmentBindings: ShaderBindingMeta;
  /** vertex 入口点；缺省 `'vs_main'`（与 `assets/shaders/sprite-batch.wgsl` 一致）。 */
  readonly vertexEntryPoint?: string;
  /** fragment 入口点；缺省 `'fs_main'`（与 `assets/shaders/sprite-batch.wgsl` 一致）。 */
  readonly fragmentEntryPoint?: string;
}

export interface SpriteBatchOptions {
  readonly shader: SpriteBatchShader;
  readonly label?: string;
  /** 单次 draw / 顶点缓冲可容纳的最大 sprite 数；缺省 1024，必须为正安全整数。 */
  readonly maxSpritesPerDraw?: number;
  /** 管线颜色格式；缺省 `'RGBA8'`。 */
  readonly colorFormat?: PixelFormat;
  /** 管线深度格式；缺省 `null`。 */
  readonly depthFormat?: DepthFormat | null;
  /** 混合模式；缺省 `'alpha'`。 */
  readonly blend?: BlendMode;
  /** 采样器描述；缺省 `{ filter: 'nearest', wrap: 'clamp-to-edge' }`（未提供的字段使用该缺省）。 */
  readonly sampler?: SamplerDesc;
}

/** 单次 `render()` 的统计。 */
export interface SpriteBatchStats {
  /** 本次渲染的 sprite 数。 */
  readonly sprites: number;
  /** 逻辑纹理 run 数（相邻同纹理合并后的段数，不含拆块）。 */
  readonly batches: number;
  /** 实际 `drawIndexed` 次数（run 按 `maxSpritesPerDraw` 拆块后的总块数）。 */
  readonly drawCalls: number;
  /** 提交的顶点数（`sprites * 4`）。 */
  readonly vertices: number;
  /** 提交的索引数（`sprites * 6`）。 */
  readonly indices: number;
}

/** `getStats()` 的只读快照：累计渲染统计 + 当前 pending 数 + disposed 状态。 */
export interface SpriteBatchTotals {
  /** 自创建以来累计渲染的 sprite 数。 */
  readonly sprites: number;
  /** 自创建以来累计的逻辑纹理 run 数。 */
  readonly batches: number;
  /** 自创建以来累计的 `drawIndexed` 调用次数。 */
  readonly drawCalls: number;
  /** 自创建以来累计提交的顶点数（`sprites * 4`）。 */
  readonly vertices: number;
  /** 自创建以来累计提交的索引数（`sprites * 6`）。 */
  readonly indices: number;
  /** 当前尚未渲染的 pending sprite 数。 */
  readonly pending: number;
  readonly disposed: boolean;
}

interface NormalizedSprite {
  readonly texture: TextureHandle;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly originX: number;
  readonly originY: number;
  readonly rotation: number;
  readonly tint: readonly [number, number, number, number];
  readonly uvRect: SpriteUvRect;
}

interface PendingSprite {
  readonly texture: TextureHandle;
  readonly quad: Float32Array;
}

interface TextureRun {
  readonly texture: TextureHandle;
  readonly start: number;
  readonly end: number;
}

function zeroStats(): SpriteBatchStats {
  return { sprites: 0, batches: 0, drawCalls: 0, vertices: 0, indices: 0 };
}

/** 按提交顺序合并相邻同纹理 sprite 为连续 run（不重排）。 */
function buildTextureRuns(pending: readonly PendingSprite[]): TextureRun[] {
  const runs: TextureRun[] = [];
  for (let i = 0; i < pending.length; i += 1) {
    const texture = pending[i]!.texture;
    const lastIndex = runs.length - 1;
    const last = lastIndex >= 0 ? runs[lastIndex]! : undefined;
    if (last !== undefined && last.texture === texture) {
      runs[lastIndex] = { texture, start: last.start, end: i + 1 };
    } else {
      runs.push({ texture, start: i, end: i + 1 });
    }
  }
  return runs;
}

function assertNonEmptyString(value: unknown, what: string, hint: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    invalidArgument(`${what} 必须是非空字符串`, hint);
  }
  return value;
}

function assertBindingsShape(value: unknown, what: string, hint: string): ShaderBindingMeta {
  if (!isRecord(value) || !Array.isArray(value['uniformBlocks']) || !Array.isArray(value['textures'])) {
    invalidArgument(
      `${what} 必须是 ShaderBindingMeta（{ uniformBlocks: [], textures: [] }）`,
      hint,
    );
  }
  return value as unknown as ShaderBindingMeta;
}

function validateShader(shader: unknown): SpriteBatchShader {
  if (!isRecord(shader)) {
    invalidArgument('SpriteBatchOptions.shader 必须是 SpriteBatchShader 对象', SHADER_HINT);
  }
  const vertexCode = assertNonEmptyString(shader['vertexCode'], 'shader.vertexCode', SHADER_HINT);
  const fragmentCode = assertNonEmptyString(shader['fragmentCode'], 'shader.fragmentCode', SHADER_HINT);
  const vertexBindings = assertBindingsShape(shader['vertexBindings'], 'shader.vertexBindings', SHADER_HINT);
  const fragmentBindings = assertBindingsShape(
    shader['fragmentBindings'],
    'shader.fragmentBindings',
    SHADER_HINT,
  );
  const rawVertexEntry = shader['vertexEntryPoint'];
  const rawFragmentEntry = shader['fragmentEntryPoint'];
  const rawLanguage = shader['language'];
  if (rawVertexEntry !== undefined && (typeof rawVertexEntry !== 'string' || rawVertexEntry.trim().length === 0)) {
    invalidArgument('shader.vertexEntryPoint 必须是非空字符串', SHADER_HINT);
  }
  if (
    rawFragmentEntry !== undefined &&
    (typeof rawFragmentEntry !== 'string' || rawFragmentEntry.trim().length === 0)
  ) {
    invalidArgument('shader.fragmentEntryPoint 必须是非空字符串', SHADER_HINT);
  }
  return {
    vertexCode,
    fragmentCode,
    vertexBindings,
    fragmentBindings,
    ...(rawVertexEntry === undefined ? {} : { vertexEntryPoint: rawVertexEntry as string }),
    ...(rawFragmentEntry === undefined ? {} : { fragmentEntryPoint: rawFragmentEntry as string }),
    ...(rawLanguage === undefined ? {} : { language: rawLanguage as ShaderLanguage }),
  };
}

function normalizeSprite(sprite: Sprite): NormalizedSprite {
  if (!isRecord(sprite)) {
    invalidArgument('Sprite 必须是对象', SPRITE_HINT);
  }
  const raw = sprite as unknown as Readonly<Record<string, unknown>>;

  const texture = raw['texture'];
  if (
    typeof texture !== 'number' ||
    !Number.isSafeInteger(texture) ||
    texture <= 0
  ) {
    invalidArgument(
      `Sprite.texture 必须是正整数 TextureHandle，收到 ${String(texture)}`,
      TEXTURE_HANDLE_HINT,
    );
  }

  const x = assertFiniteNumber(raw['x'], 'Sprite.x', SPRITE_HINT);
  const y = assertFiniteNumber(raw['y'], 'Sprite.y', SPRITE_HINT);
  const width = assertPositiveFinite(raw['width'], 'Sprite.width', SPRITE_HINT);
  const height = assertPositiveFinite(raw['height'], 'Sprite.height', SPRITE_HINT);

  const originXRaw = raw['originX'] === undefined ? 0 : assertFiniteNumber(raw['originX'], 'Sprite.originX', SPRITE_HINT);
  const originYRaw = raw['originY'] === undefined ? 0 : assertFiniteNumber(raw['originY'], 'Sprite.originY', SPRITE_HINT);
  if (originXRaw < 0 || originXRaw > 1) {
    invalidArgument(`Sprite.originX 必须在 [0,1] 内，收到 ${String(originXRaw)}`, SPRITE_HINT);
  }
  if (originYRaw < 0 || originYRaw > 1) {
    invalidArgument(`Sprite.originY 必须在 [0,1] 内，收到 ${String(originYRaw)}`, SPRITE_HINT);
  }

  const rotation =
    raw['rotation'] === undefined ? 0 : assertFiniteNumber(raw['rotation'], 'Sprite.rotation', SPRITE_HINT);

  const rawTint = raw['tint'];
  let tint: readonly [number, number, number, number] = [1, 1, 1, 1];
  if (rawTint !== undefined) {
    if (!Array.isArray(rawTint) || rawTint.length !== 4) {
      invalidArgument('Sprite.tint 必须是 4 个有限数字组成的数组 [r,g,b,a]', SPRITE_HINT);
    }
    const r = assertFiniteNumber(rawTint[0], 'Sprite.tint[0]', SPRITE_HINT);
    const g = assertFiniteNumber(rawTint[1], 'Sprite.tint[1]', SPRITE_HINT);
    const b = assertFiniteNumber(rawTint[2], 'Sprite.tint[2]', SPRITE_HINT);
    const a = assertFiniteNumber(rawTint[3], 'Sprite.tint[3]', SPRITE_HINT);
    tint = [r, g, b, a];
  }

  const rawUvRect = raw['uvRect'];
  let uvRect: SpriteUvRect = { u0: 0, v0: 0, u1: 1, v1: 1 };
  if (rawUvRect !== undefined) {
    if (!isRecord(rawUvRect)) {
      invalidArgument('Sprite.uvRect 必须是 { u0, v0, u1, v1 } 对象', SPRITE_HINT);
    }
    uvRect = {
      u0: assertFiniteNumber(rawUvRect['u0'], 'Sprite.uvRect.u0', SPRITE_HINT),
      v0: assertFiniteNumber(rawUvRect['v0'], 'Sprite.uvRect.v0', SPRITE_HINT),
      u1: assertFiniteNumber(rawUvRect['u1'], 'Sprite.uvRect.u1', SPRITE_HINT),
      v1: assertFiniteNumber(rawUvRect['v1'], 'Sprite.uvRect.v1', SPRITE_HINT),
    };
  }

  return {
    texture: texture as TextureHandle,
    x,
    y,
    width,
    height,
    originX: originXRaw,
    originY: originYRaw,
    rotation,
    tint,
    uvRect,
  };
}

/**
 * 顶点 UV 约定：`'gl'` 使用引擎 UV 原值（v 向上，GL 物理布局）；`'wgsl'` 使用
 * `v' = 1 - v` 采样（WGSL 变体 + WebGPU 后端的纹理行序归一化）。
 */
type SpriteQuadUvConvention = 'gl' | 'wgsl';

function buildSpriteQuad(sprite: NormalizedSprite, uvConvention: SpriteQuadUvConvention): Float32Array {
  const c = Math.cos(sprite.rotation);
  const s = Math.sin(sprite.rotation);
  const left = -sprite.originX * sprite.width;
  const right = (1 - sprite.originX) * sprite.width;
  const top = -sprite.originY * sprite.height;
  const bottom = (1 - sprite.originY) * sprite.height;
  const { u0, v0, u1, v1 } = sprite.uvRect;
  const wgsl = uvConvention === 'wgsl';
  const topV = wgsl ? 1 - v1 : v1;
  const bottomV = wgsl ? 1 - v0 : v0;
  // 四边形顶点顺序：TL → TR → BR → BL（ADR-0022 §2）。
  const corners: readonly (readonly [number, number, number, number])[] = [
    [left, top, u0, topV],
    [right, top, u1, topV],
    [right, bottom, u1, bottomV],
    [left, bottom, u0, bottomV],
  ];
  const [r, g, b, a] = sprite.tint;
  const out = new Float32Array(SPRITE_QUAD_FLOATS);
  for (let i = 0; i < SPRITE_QUAD_VERTICES; i += 1) {
    const corner = corners[i]!;
    const dx = corner[0];
    const dy = corner[1];
    // 局部偏移旋转：x' = cos·dx - sin·dy；y' = sin·dx + cos·dy（y 向下 → 正角度顺时针）。
    const offsetX = c * dx - s * dy;
    const offsetY = s * dx + c * dy;
    const base = i * SPRITE_VERTEX_FLOATS;
    out[base + 0] = sprite.x + offsetX;
    out[base + 1] = sprite.y + offsetY;
    out[base + 2] = corner[2];
    out[base + 3] = corner[3];
    out[base + 4] = r;
    out[base + 5] = g;
    out[base + 6] = b;
    out[base + 7] = a;
  }
  return out;
}

/**
 * 校验 Sprite 并计算 4 个顶点的交错数据：
 * 每顶点 8 个 float `[x, y, u, v, r, g, b, a]`（stride 32 字节），
 * 顺序 TL → TR → BR → BL。返回长度 32 的新 `Float32Array`。
 *
 * 非法参数抛 `EngineError('INVALID_ARGUMENT')`（带 hint），不静默 clamp。
 */
export function computeSpriteQuad(sprite: Sprite): Float32Array {
  return buildSpriteQuad(normalizeSprite(sprite), 'gl');
}

/**
 * 翻转 view-projection 矩阵的 clip.y 行（m[1], m[5], m[9], m[13]）。
 *
 * 等价于 naga 为 GLSL ES 3.00 生成的 `gl_Position.y = -gl_Position.y`；用于原生
 * WGSL 变体（WebGPU NDC y=+1 为屏幕顶部，而相机矩阵按 GL 约定输出 clip.y=-1 为顶部）。
 * 返回新数组，不修改相机矩阵。
 */
function flipClipY(matrix: Float32Array): Float32Array {
  const out = new Float32Array(matrix);
  out[1] = -out[1]!;
  out[5] = -out[5]!;
  out[9] = -out[9]!;
  out[13] = -out[13]!;
  return out;
}

/**
 * 从构建期 naga 生成物构造 `SpriteBatchShader`（纯辅助，不读文件系统）：
 * `meta` 是 `*.webgl2.meta.json` 的 `JSON.parse` 结果，`files` 按 meta 的
 * `stage.file` 提供 GLSL 文本（例如 `{ 'sprite-batch.vertex.webgl2.glsl': '...' }`）。
 *
 * 要求 meta 恰好包含一个 vertex 与一个 fragment 入口；缺失 / 非法 / 文件缺失均抛
 * `EngineError('INVALID_ARGUMENT')` 并带 hint。
 */
export function spriteBatchShaderFromGenerated(
  meta: unknown,
  files: Readonly<Record<string, string>>,
): SpriteBatchShader {
  if (!isRecord(files)) {
    invalidArgument(
      'files 必须是以生成文件名（例如 sprite-batch.vertex.webgl2.glsl）为键的字符串映射',
      '传入 { [stage.file]: glslText }，文本来自 tools/build-engine-shaders.ts 的输出',
    );
  }
  const stages = loadNagaShaderMeta(meta);
  const vertexStages = stages.filter((stage) => stage.stage === 'vertex');
  const fragmentStages = stages.filter((stage) => stage.stage === 'fragment');

  if (vertexStages.length !== 1) {
    invalidArgument(
      `Naga meta 必须恰好包含 1 个 vertex 阶段入口，实际 ${vertexStages.length} 个`,
      '重新运行 bun run tools/build-engine-shaders.ts 生成 sprite-batch 的 GLSL 变体与 meta',
    );
  }
  if (fragmentStages.length !== 1) {
    invalidArgument(
      `Naga meta 必须恰好包含 1 个 fragment 阶段入口，实际 ${fragmentStages.length} 个`,
      '重新运行 bun run tools/build-engine-shaders.ts 生成 sprite-batch 的 GLSL 变体与 meta',
    );
  }
  const vertexStage = vertexStages[0]!;
  const fragmentStage = fragmentStages[0]!;
  const readCode = (stage: LoadedNagaShaderStage, stageName: string): string => {
    const code = files[stage.file];
    if (typeof code !== 'string' || code.trim().length === 0) {
      invalidArgument(
        `生成物文件 ${JSON.stringify(stage.file)} 缺失或为空（${stageName} 阶段）`,
        '先运行 bun run tools/build-engine-shaders.ts，并把所有 stage.file 的 GLSL 内容传入 files',
      );
    }
    return code;
  };

  return {
    language: 'glsl-es-300',
    vertexCode: readCode(vertexStage, 'vertex'),
    fragmentCode: readCode(fragmentStage, 'fragment'),
    vertexBindings: vertexStage.bindings,
    fragmentBindings: fragmentStage.bindings,
    vertexEntryPoint: vertexStage.entryPoint,
    fragmentEntryPoint: fragmentStage.entryPoint,
  };
}

/**
 * 从 WGSL 源码构造 `SpriteBatchShader`（纯辅助，不读文件系统、不嵌入 WGSL 字面量、
 * 不做运行时转译）：
 *
 * - `language: 'wgsl'`，`vertexCode` / `fragmentCode` 都直接引用传入的同一份 `code`
 *   （WebGPU 同一 WGSL 模块按阶段各建一个 shader 句柄，由入口点区分 stage，ADR-0016）；
 * - 入口点缺省 `'vs_main'` / `'fs_main'`（与 `assets/shaders/sprite-batch.wgsl` 一致），
 *   可用 `vertexEntryPoint` / `fragmentEntryPoint` 覆盖；
 * - `vertexBindings` / `fragmentBindings` 原样保留（不修改输入）。
 *
 * `code` 为空 / 非字符串、入口点不是非空字符串或 bindings 结构非法时抛
 * `EngineError('INVALID_ARGUMENT')` 并带 hint。
 */
export function spriteBatchShaderFromWgsl(
  code: string,
  options: SpriteBatchWgslShaderOptions,
): SpriteBatchShader {
  const wgslCode = assertNonEmptyString(code, 'code', WGSL_SHADER_HINT);
  if (!isRecord(options)) {
    invalidArgument(
      'spriteBatchShaderFromWgsl 的 options 必须是对象',
      '传入 { vertexBindings, fragmentBindings, vertexEntryPoint?, fragmentEntryPoint? }',
    );
  }
  const rawOptions = options as unknown as Readonly<Record<string, unknown>>;
  const vertexBindings = assertBindingsShape(
    rawOptions['vertexBindings'],
    'options.vertexBindings',
    WGSL_SHADER_HINT,
  );
  const fragmentBindings = assertBindingsShape(
    rawOptions['fragmentBindings'],
    'options.fragmentBindings',
    WGSL_SHADER_HINT,
  );
  const rawVertexEntry = rawOptions['vertexEntryPoint'];
  const rawFragmentEntry = rawOptions['fragmentEntryPoint'];
  const vertexEntryPoint =
    rawVertexEntry === undefined
      ? 'vs_main'
      : assertNonEmptyString(rawVertexEntry, 'options.vertexEntryPoint', WGSL_SHADER_HINT);
  const fragmentEntryPoint =
    rawFragmentEntry === undefined
      ? 'fs_main'
      : assertNonEmptyString(rawFragmentEntry, 'options.fragmentEntryPoint', WGSL_SHADER_HINT);

  return {
    language: 'wgsl',
    vertexCode: wgslCode,
    fragmentCode: wgslCode,
    vertexBindings,
    fragmentBindings,
    vertexEntryPoint,
    fragmentEntryPoint,
  };
}

export class SpriteBatch {
  private readonly device: GraphicsDevice;
  private readonly label: string;
  private readonly maxSpritesPerDraw: number;
  private readonly uvConvention: SpriteQuadUvConvention;
  private readonly flipsClipY: boolean;
  private readonly vertexShader: ShaderHandle;
  private readonly fragmentShader: ShaderHandle;
  private readonly layout: BindGroupLayoutHandle;
  private readonly sampler: SamplerHandle;
  private readonly pipeline: PipelineHandle;
  private readonly uniformBuffer: BufferHandle;
  private readonly vertexBuffer: BufferHandle;
  private readonly indexBuffer: BufferHandle;
  private readonly pending: PendingSprite[] = [];
  private readonly bindGroups = new Map<number, BindGroupHandle>();
  private readonly vertexScratch: Float32Array;
  private readonly totals = { sprites: 0, batches: 0, drawCalls: 0, vertices: 0, indices: 0 };
  private disposed = false;

  constructor(device: GraphicsDevice, options: SpriteBatchOptions) {
    if (device === null || typeof device !== 'object') {
      invalidArgument(
        'SpriteBatch 的 device 必须是 GraphicsDevice',
        '传入符合 GraphicsDevice 接口的设备实现实例',
      );
    }
    if (!isRecord(options)) {
      invalidArgument(
        'SpriteBatchOptions 必须是对象',
        '传入 { shader, maxSpritesPerDraw?, sampler?, colorFormat?, depthFormat?, blend?, label? }',
      );
    }
    const raw = options as unknown as Readonly<Record<string, unknown>>;
    const shader = validateShader(raw['shader']);
    const shaderLanguage: ShaderLanguage = shader.language ?? 'glsl-es-300';

    const rawLabel = raw['label'];
    if (rawLabel !== undefined && typeof rawLabel !== 'string') {
      invalidArgument('SpriteBatchOptions.label 必须是字符串', SHADER_HINT);
    }
    const label = rawLabel === undefined || rawLabel.length === 0 ? 'sprite-batch' : rawLabel;

    const rawMax = raw['maxSpritesPerDraw'] ?? DEFAULT_MAX_SPRITES_PER_DRAW;
    if (typeof rawMax !== 'number' || !Number.isSafeInteger(rawMax) || rawMax <= 0) {
      invalidArgument(
        `SpriteBatchOptions.maxSpritesPerDraw 必须是正安全整数，收到 ${String(rawMax)}`,
        MAX_SPRITES_HINT,
      );
    }
    const maxSpritesPerDraw = rawMax;
    const vertexBytes = maxSpritesPerDraw * SPRITE_QUAD_VERTICES * SPRITE_VERTEX_STRIDE_BYTES;
    const indexBytes = maxSpritesPerDraw * SPRITE_QUAD_INDICES * 4;
    if (
      !Number.isSafeInteger(vertexBytes) ||
      !Number.isSafeInteger(indexBytes) ||
      vertexBytes > device.limits.maxBufferSize ||
      indexBytes > device.limits.maxBufferSize
    ) {
      invalidArgument(
        `maxSpritesPerDraw=${maxSpritesPerDraw} 需要 vertex ${vertexBytes} 字节 / index ${indexBytes} 字节，超过设备 maxBufferSize=${device.limits.maxBufferSize}`,
        '降低 maxSpritesPerDraw，或使用 maxBufferSize 更大的设备',
      );
    }

    const rawSampler = raw['sampler'];
    if (rawSampler !== undefined && !isRecord(rawSampler)) {
      invalidArgument(
        'SpriteBatchOptions.sampler 必须是 SamplerDesc 对象',
        '传入 { filter?, wrap?, anisotropy? }；缺省 { filter: "nearest", wrap: "clamp-to-edge" }',
      );
    }
    const providedSampler = rawSampler as SamplerDesc | undefined;
    const samplerDesc: SamplerDesc = {
      label: providedSampler?.label ?? `${label}:sampler`,
      filter: providedSampler?.filter ?? 'nearest',
      wrap: providedSampler?.wrap ?? 'clamp-to-edge',
      ...(providedSampler?.anisotropy === undefined ? {} : { anisotropy: providedSampler.anisotropy }),
    };

    if (
      raw['colorFormat'] !== undefined &&
      typeof raw['colorFormat'] !== 'string'
    ) {
      invalidArgument('SpriteBatchOptions.colorFormat 必须是像素格式字符串', '例如 "RGBA8"');
    }
    if (
      raw['depthFormat'] !== undefined &&
      raw['depthFormat'] !== null &&
      typeof raw['depthFormat'] !== 'string'
    ) {
      invalidArgument('SpriteBatchOptions.depthFormat 必须是深度格式字符串或 null', '缺省为 null');
    }
    if (raw['blend'] !== undefined && typeof raw['blend'] !== 'string') {
      invalidArgument('SpriteBatchOptions.blend 必须是 BlendMode', '可用值：none / alpha / additive');
    }

    this.device = device;
    this.label = label;
    this.maxSpritesPerDraw = maxSpritesPerDraw;
    this.uvConvention = shaderLanguage === 'wgsl' ? 'wgsl' : 'gl';
    this.flipsClipY = shaderLanguage === 'wgsl';
    this.vertexScratch = new Float32Array(maxSpritesPerDraw * SPRITE_QUAD_FLOATS);

    const colorFormat = raw['colorFormat'] as PixelFormat | undefined;
    const depthFormat = raw['depthFormat'] as DepthFormat | null | undefined;
    const blend = raw['blend'] as BlendMode | undefined;

    const created: ResourceHandle[] = [];
    const track = <T extends ResourceHandle>(handle: T): T => {
      created.push(handle);
      return handle;
    };

    try {
      this.vertexShader = track(
        device.createShader({
          label: `${label}:vertex`,
          language: shaderLanguage,
          stage: 'vertex',
          code: shader.vertexCode,
          ...(shader.vertexEntryPoint === undefined ? {} : { entryPoint: shader.vertexEntryPoint }),
          bindings: shader.vertexBindings,
        }),
      );
      this.fragmentShader = track(
        device.createShader({
          label: `${label}:fragment`,
          language: shaderLanguage,
          stage: 'fragment',
          code: shader.fragmentCode,
          ...(shader.fragmentEntryPoint === undefined ? {} : { entryPoint: shader.fragmentEntryPoint }),
          bindings: shader.fragmentBindings,
        }),
      );
      this.layout = track(
        device.createBindGroupLayout({
          label: `${label}:layout`,
          entries: [
            { binding: 0, visibility: ['vertex'], kind: 'uniform-buffer' },
            { binding: 1, visibility: ['fragment'], kind: 'texture' },
            { binding: 2, visibility: ['fragment'], kind: 'sampler' },
          ],
        }),
      );
      this.sampler = track(
        device.createSampler({
          label: samplerDesc.label,
          filter: samplerDesc.filter,
          wrap: samplerDesc.wrap,
          ...(samplerDesc.anisotropy === undefined ? {} : { anisotropy: samplerDesc.anisotropy }),
        }),
      );
      this.pipeline = track(
        device.createRenderPipeline({
          label: `${label}:pipeline`,
          vertexShader: this.vertexShader,
          fragmentShader: this.fragmentShader,
          bindGroupLayouts: [this.layout],
          vertexBuffers: [
            {
              slot: 0,
              arrayStride: SPRITE_VERTEX_STRIDE_BYTES,
              stepMode: 'vertex',
              attributes: [
                { shaderLocation: 0, offset: 0, format: 'float32x2' },
                { shaderLocation: 1, offset: 8, format: 'float32x2' },
                { shaderLocation: 2, offset: 16, format: 'float32x4' },
              ],
            },
          ],
          primitive: 'triangle-list',
          colorFormat: colorFormat ?? 'RGBA8',
          depthFormat: depthFormat === undefined ? null : depthFormat,
          blend: blend ?? 'alpha',
          cullMode: 'none',
        }),
      );
      this.uniformBuffer = track(
        device.createBuffer({
          label: `${label}:uniform`,
          size: UNIFORM_BUFFER_BYTES,
          usage: ['uniform'],
        }),
      );
      this.vertexBuffer = track(
        device.createBuffer({
          label: `${label}:vertices`,
          size: vertexBytes,
          usage: ['vertex'],
        }),
      );
      this.indexBuffer = track(
        device.createBuffer({
          label: `${label}:indices`,
          size: indexBytes,
          usage: ['index'],
        }),
      );

      // 静态 0-based 四边形索引图案：每 sprite 0,1,2, 2,3,0。
      const indexData = new Uint32Array(maxSpritesPerDraw * SPRITE_QUAD_INDICES);
      for (let i = 0; i < maxSpritesPerDraw; i += 1) {
        const vertexBase = i * SPRITE_QUAD_VERTICES;
        const offset = i * SPRITE_QUAD_INDICES;
        indexData[offset + 0] = vertexBase + 0;
        indexData[offset + 1] = vertexBase + 1;
        indexData[offset + 2] = vertexBase + 2;
        indexData[offset + 3] = vertexBase + 2;
        indexData[offset + 4] = vertexBase + 3;
        indexData[offset + 5] = vertexBase + 0;
      }
      device.writeBuffer(this.indexBuffer, indexData);
    } catch (error) {
      // 构造失败：显式销毁已创建的全部句柄，不依赖 GC；保留原始错误。
      for (let i = created.length - 1; i >= 0; i -= 1) {
        try {
          device.destroy(created[i]!);
        } catch {
          // 清理失败不覆盖原始构造错误。
        }
      }
      this.disposed = true;
      throw error;
    }
  }

  /**
   * 追加一个 Sprite。校验参数并立即计算顶点（锚点 / 旋转 / UV / tint），
   * 绘制顺序严格等于提交顺序。返回 this 便于链式调用。
   */
  add(sprite: Sprite): this {
    this.assertNotDisposed('add');
    const normalized = normalizeSprite(sprite);
    const quad = buildSpriteQuad(normalized, this.uvConvention);
    this.pending.push({ texture: normalized.texture, quad });
    return this;
  }

  /**
   * 渲染并清空 pending sprites。
   *
   * - 校验未 dispose 且 camera 是 `OrthographicCamera2D` 实例；
   * - pending 为空：不写 GPU、不发命令，返回全零统计；
   * - 写一次 UBO（相机 viewProjection；`wgsl` 变体翻转 clip.y 行）；按相邻同纹理 run 分组，按 `maxSpritesPerDraw` 拆块；
   *   每块写顶点（从 offset 0 开始）、取/建该纹理 BindGroup（缓存）、依次
   *   setPipeline / setVertexBuffer(0) / setIndexBuffer(uint32) / setBindGroup(0) / drawIndexed；
   * - 不设置 viewport / scissor（由 Pass 控制）；不吞掉设备抛出的资源失效错误。
   * - 无论成功或抛错，pending 都会被消费清空，避免下一帧重复绘制已提交部分。
   */
  render(pass: PassEncoder, camera: OrthographicCamera2D): SpriteBatchStats {
    this.assertNotDisposed('render');
    if (!(camera instanceof OrthographicCamera2D)) {
      invalidArgument(
        'SpriteBatch.render 的 camera 必须是 OrthographicCamera2D 实例',
        '传入 new OrthographicCamera2D({ viewportWidth, viewportHeight, ... })',
      );
    }
    if (pass === null || typeof pass !== 'object') {
      invalidArgument(
        'SpriteBatch.render 的 pass 必须是 PassEncoder',
        '在 RenderPass.execute 中调用 batch.render(context.passEncoder, camera)',
      );
    }
    if (this.pending.length === 0) {
      return zeroStats();
    }

    const pending = this.pending;
    const scratch = this.vertexScratch;
    let batches = 0;
    let drawCalls = 0;
    let vertices = 0;
    let indices = 0;
    let renderedSprites = 0;

    try {
      // 按提交顺序分组连续同纹理 run；不重排非相邻同纹理（保持 2D 叠放顺序）。
      const runs = buildTextureRuns(pending);
      batches = runs.length;
      const viewProjection = camera.getViewProjectionMatrix();
      this.device.writeBuffer(
        this.uniformBuffer,
        this.flipsClipY ? flipClipY(viewProjection) : viewProjection,
      );

      for (const run of runs) {
        const runLength = run.end - run.start;
        for (let blockStart = 0; blockStart < runLength; blockStart += this.maxSpritesPerDraw) {
          const blockCount = Math.min(this.maxSpritesPerDraw, runLength - blockStart);
          for (let i = 0; i < blockCount; i += 1) {
            const item = pending[run.start + blockStart + i]!;
            scratch.set(item.quad, i * SPRITE_QUAD_FLOATS);
          }
          this.device.writeBuffer(
            this.vertexBuffer,
            scratch.subarray(0, blockCount * SPRITE_QUAD_FLOATS),
          );

          const bindGroup = this.getBindGroup(run.texture);
          pass.setPipeline(this.pipeline);
          pass.setVertexBuffer(0, this.vertexBuffer);
          pass.setIndexBuffer(this.indexBuffer, 'uint32');
          pass.setBindGroup(0, bindGroup);
          pass.drawIndexed(blockCount * SPRITE_QUAD_INDICES, 1, 0, 0, 0);

          drawCalls += 1;
          vertices += blockCount * SPRITE_QUAD_VERTICES;
          indices += blockCount * SPRITE_QUAD_INDICES;
          renderedSprites += blockCount;
        }
      }
    } finally {
      // pending 是本次渲染的输入队列；失败时也消费掉，避免重复提交已发出的部分 draw。
      pending.length = 0;
    }

    const stats: SpriteBatchStats = {
      sprites: renderedSprites,
      batches,
      drawCalls,
      vertices,
      indices,
    };
    this.totals.sprites += stats.sprites;
    this.totals.batches += stats.batches;
    this.totals.drawCalls += stats.drawCalls;
    this.totals.vertices += stats.vertices;
    this.totals.indices += stats.indices;
    return stats;
  }

  /** 清空尚未渲染的 pending sprites（不影响已分配 GPU 资源与累计统计）。 */
  clear(): void {
    this.assertNotDisposed('clear');
    this.pending.length = 0;
  }

  /** 返回累计统计 + 当前 pending 数 + disposed 状态（只读快照）。dispose 后仍可查询。 */
  getStats(): SpriteBatchTotals {
    return {
      ...this.totals,
      pending: this.pending.length,
      disposed: this.disposed,
    };
  }

  /**
   * 幂等销毁全部自有句柄：pipeline、缓存的 BindGroup、shaders、layout、sampler、buffers。
   * 不销毁调用方纹理。重复调用无副作用；`device` 参数缺省为构造时的设备。
   */
  dispose(device: GraphicsDevice = this.device): void {
    if (this.disposed) return;
    this.disposed = true;
    this.pending.length = 0;

    const handles: ResourceHandle[] = [
      this.pipeline,
      this.vertexShader,
      this.fragmentShader,
      this.layout,
      this.sampler,
      ...this.bindGroups.values(),
      this.uniformBuffer,
      this.vertexBuffer,
      this.indexBuffer,
    ];
    this.bindGroups.clear();

    let firstError: unknown;
    let hasError = false;
    for (const handle of handles) {
      try {
        device.destroy(handle);
      } catch (error) {
        if (!hasError) {
          firstError = error;
          hasError = true;
        }
      }
    }
    if (hasError) {
      throw firstError;
    }
  }

  private assertNotDisposed(operation: string): void {
    if (this.disposed) {
      throw new EngineError('INVALID_STATE', `SpriteBatch 已 dispose，不能调用 ${operation}()`, {
        hint: DISPOSED_HINT,
      });
    }
  }

  private getBindGroup(texture: TextureHandle): BindGroupHandle {
    const key = texture as number;
    const cached = this.bindGroups.get(key);
    if (cached !== undefined) return cached;
    const handle = this.device.createBindGroup({
      label: `${this.label}:bind-group:${key}`,
      layout: this.layout,
      entries: [
        { binding: 0, buffer: this.uniformBuffer, offsetBytes: 0, sizeBytes: UNIFORM_BUFFER_BYTES },
        { binding: 1, texture },
        { binding: 2, sampler: this.sampler },
      ],
    });
    this.bindGroups.set(key, handle);
    return handle;
  }
}
