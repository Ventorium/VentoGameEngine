/**
 * 双后端 golden image 一致性测试的纯模块层（后端无关、纯函数、无副作用）。
 *
 * 职责（P1 切片）：
 * - 逐像素比较两张 RGBA8 图像（行优先、左上原点），输出确定性统计与阈值判定；
 * - 可选生成每个像素 0/1 的 mismatch mask；
 * - 复用现有 `encodePngRgba8` 输出确定性 golden PNG；
 * - 提供确定性内容哈希与人可读的比对报告格式化；
 * - 所有输入校验失败一律抛 `EngineError('INVALID_ARGUMENT', ..., { hint })`。
 *
 * 边界：
 * - 本模块不接触任何渲染后端、DOM、平台 API 或 Node 内置模块；
 * - 不依赖 GC，不持有全局可变状态，不修改输入数组；
 * - 只提供后端无关的比对工具；接入真实双后端（WebGL2 / WebGPU）的 golden image
 *   属于后续 G4b+ 切片（WebGPU 完整后端尚未实现），不得把单后端测试称作双后端一致。
 *
 * 约定（与 ADR-0020 的 `ReadPixelsResult` 一致）：
 * `RgbaImage` 的 `data` 为 RGBA8、行优先、第一行是图像最上一行、通道顺序 R,G,B,A；
 * 结构上直接兼容 `ReadPixelsResult { width, height, data }`。
 */

import { assertArgument } from '@ventogame/core';

import { encodePngRgba8 } from '../api/png';

/** RGBA8 图像：行优先、左上原点、第一行是最上一行，通道顺序 R,G,B,A。兼容 `ReadPixelsResult`。 */
export interface RgbaImage {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

/** 像素坐标（左上原点）。 */
export interface GoldenImagePixelPosition {
  readonly x: number;
  readonly y: number;
}

/** 不一致像素的包围盒（坐标包含端点）。 */
export interface GoldenImageMismatchBounds {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

/** 规范化后的比对阈值。 */
export interface GoldenImageThresholds {
  /** 每通道允许的绝对差（整数 0..255），差 `> tolerance` 记为不一致。 */
  readonly tolerance: number;
  /** 允许的最大不一致像素数（非负安全整数），缺省 0。 */
  readonly maxMismatchPixels: number;
  /** 允许的最大不一致像素比例（0..1），缺省 1。与 maxMismatchPixels 同时生效。 */
  readonly maxMismatchRatio: number;
}

/** `compareRgbaImages` 的选项。未知字段、非法类型或越界值抛 `INVALID_ARGUMENT`。 */
export interface GoldenImageCompareOptions {
  /**
   * 每通道允许的绝对差，整数 0..255，缺省 0。
   * 判定规则：某被比较通道的绝对差 `> tolerance` 时该像素记为不一致；
   * 差恰好等于 `tolerance` 视为通过（`tolerance: 1` 允许差 1，差 2 失败）。
   */
  readonly tolerance?: number;
  /** 是否忽略 alpha 通道差异，缺省 false。为 true 时只比较 R/G/B（`comparedChannels = 3`）。 */
  readonly ignoreAlpha?: boolean;
  /** 允许的最大不一致像素数，非负安全整数，缺省 0。 */
  readonly maxMismatchPixels?: number;
  /**
   * 允许的最大不一致像素比例，0..1 的有限数字，缺省 1（不限制比例）。
   * 与 `maxMismatchPixels` 同时生效：`passed` 要求两者都满足。
   * 注意只设置本项而不同时放开 `maxMismatchPixels` 时，缺省的 0 仍会限制像素数。
   */
  readonly maxMismatchRatio?: number;
  /**
   * 是否在结果中返回 `mismatchMask`（长度 `totalPixels`，不一致为 1、其余为 0），
   * 缺省 false 以省内存。返回值是独立分配的 `Uint8Array`，不与输入共享内存。
   */
  readonly includeMismatchMask?: boolean;
}

/** `imagesEqual` 的选项：只允许容差与 alpha 忽略开关。 */
export type GoldenImageEqualityOptions = Pick<
  GoldenImageCompareOptions,
  'tolerance' | 'ignoreAlpha'
>;

/** `compareRgbaImages` 的结果（纯数据，确定性）。 */
export interface GoldenImageComparisonResult {
  /** 是否通过：尺寸一致，且 `mismatchPixels <= maxMismatchPixels` 与 `mismatchRatio <= maxMismatchRatio` 同时满足。 */
  readonly passed: boolean;
  /** 实际图像宽度（`actual.width`）。 */
  readonly width: number;
  /** 实际图像高度（`actual.height`）。 */
  readonly height: number;
  /** 期望图像宽度（`expected.width`）。 */
  readonly expectedWidth: number;
  /** 期望图像高度（`expected.height`）。 */
  readonly expectedHeight: number;
  /** 两张图像尺寸是否一致。为 false 时未做逐像素比较，结果恒为失败。 */
  readonly dimensionsMatch: boolean;
  /** 实际图像总像素数 `width * height`（尺寸不匹配时仍以实际图像计）。 */
  readonly totalPixels: number;
  /** 参与比较的通道数：忽略 alpha 时为 3，否则为 4。 */
  readonly comparedChannels: 3 | 4;
  /**
   * 不一致像素数：任一被比较通道绝对差 `> tolerance` 的像素数（同一像素多通道超差只计一次）。
   * 尺寸不匹配时未做逐像素比较，定义所有实际像素均不一致，等于 `totalPixels`。
   */
  readonly mismatchPixels: number;
  /** `mismatchPixels / totalPixels`；尺寸不匹配时为 1。 */
  readonly mismatchRatio: number;
  /**
   * 所有被比较通道对的最大绝对差（0..255），即使未超过 tolerance 也记录。
   * 尺寸一致且完全相同时为 0；尺寸不匹配时没有做通道比较，为 `null`。
   */
  readonly maxChannelDelta: number | null;
  /** 最大差首次出现的像素（按行优先扫描，只有严格更大时才更新）；无通道差或尺寸不匹配时为 `null`。 */
  readonly maxDeltaPixel: GoldenImagePixelPosition | null;
  /**
   * 不一致像素包围盒（包含端点）；无不一致像素时为 `null`。
   * 尺寸不匹配时所有实际像素均计为不一致，包围盒为实际图像完整范围。
   */
  readonly mismatchBounds: GoldenImageMismatchBounds | null;
  /** 规范化后的阈值（缺省值已补齐）。 */
  readonly thresholds: GoldenImageThresholds;
  /** 仅当 `includeMismatchMask: true` 时存在：长度 `totalPixels`，不一致为 1、其余为 0。 */
  readonly mismatchMask?: Uint8Array;
}

interface ResolvedCompareOptions {
  readonly tolerance: number;
  readonly ignoreAlpha: boolean;
  readonly maxMismatchPixels: number;
  readonly maxMismatchRatio: number;
  readonly includeMismatchMask: boolean;
}

const ALL_COMPARE_OPTION_KEYS: readonly string[] = [
  'tolerance',
  'ignoreAlpha',
  'maxMismatchPixels',
  'maxMismatchRatio',
  'includeMismatchMask',
];
const EQUALITY_OPTION_KEYS: readonly string[] = ['tolerance', 'ignoreAlpha'];

function assertImageObject(value: unknown, name: string): void {
  assertArgument(
    value !== null && typeof value === 'object' && !Array.isArray(value),
    `${name} 必须是 RgbaImage 对象，收到 ${String(value)}`,
    `结构形如 { width, height, data }（RGBA8 行优先、左上原点，兼容 ReadPixelsResult）`,
  );
}

/**
 * 校验 RgbaImage 结构：width / height 为正安全整数、宽度乘积安全、data 为
 * 长度恰好 `width * height * 4` 的 `Uint8Array`（Buffer 是 Uint8Array 子类，允许）。
 */
function assertRgbaImage(value: unknown, name: string): asserts value is RgbaImage {
  assertImageObject(value, name);
  const candidate = value as {
    readonly width?: unknown;
    readonly height?: unknown;
    readonly data?: unknown;
  };
  const width = candidate.width;
  assertArgument(
    typeof width === 'number' && Number.isSafeInteger(width) && width >= 1,
    `${name}.width 必须是正安全整数，收到 ${String(width)}`,
    'width 至少为 1（像素），不能是 0 / 负数 / 小数 / NaN / Infinity',
  );
  const height = candidate.height;
  assertArgument(
    typeof height === 'number' && Number.isSafeInteger(height) && height >= 1,
    `${name}.height 必须是正安全整数，收到 ${String(height)}`,
    'height 至少为 1（像素），不能是 0 / 负数 / 小数 / NaN / Infinity',
  );
  const totalPixels = width * height;
  assertArgument(
    Number.isSafeInteger(totalPixels) && Number.isSafeInteger(totalPixels * 4),
    `${name} 尺寸 ${width}×${height} 的像素字节数超出安全整数范围`,
    '减小图像尺寸；总字节数必须可安全表示为整数',
  );
  const data = candidate.data;
  assertArgument(
    data instanceof Uint8Array,
    `${name}.data 必须是 Uint8Array，收到 ${Object.prototype.toString.call(data)}`,
    '传入 RGBA8 字节数组（行优先、左上原点，长度 width * height * 4）',
  );
  const expectedBytes = totalPixels * 4;
  assertArgument(
    data.length === expectedBytes,
    `${name}.data 长度 ${data.length} 与尺寸 ${width}×${height} 不符（需要 ${expectedBytes} 字节）`,
    'data 长度必须恰好为 width * height * 4（RGBA8 行优先）',
  );
}

function validateOptionObject(
  raw: unknown,
  allowedKeys: readonly string[],
): Record<string, unknown> {
  if (raw === undefined) return {};
  assertArgument(
    raw !== null &&
      typeof raw === 'object' &&
      !Array.isArray(raw) &&
      Object.prototype.toString.call(raw) === '[object Object]',
    `选项必须是普通对象，收到 ${String(raw)}`,
    `可用字段：${allowedKeys.join(' / ')}`,
  );
  const record = raw as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    assertArgument(
      allowedKeys.includes(key),
      `未知选项字段：${key}`,
      `可用字段：${allowedKeys.join(' / ')}`,
    );
  }
  return record;
}

function resolveCompareOptions(
  raw: unknown,
  allowedKeys: readonly string[] = ALL_COMPARE_OPTION_KEYS,
): ResolvedCompareOptions {
  const record = validateOptionObject(raw, allowedKeys);

  let tolerance = 0;
  if (record.tolerance !== undefined) {
    const value = record.tolerance;
    assertArgument(
      typeof value === 'number' &&
        Number.isInteger(value) &&
        value >= 0 &&
        value <= 255,
      `tolerance 必须是 0–255 的整数，收到 ${String(value)}`,
      'tolerance 是每通道允许的绝对差（整数 0..255），缺省 0；不能是小数 / NaN / Infinity',
    );
    tolerance = value === 0 ? 0 : value;
  }

  let ignoreAlpha = false;
  if (record.ignoreAlpha !== undefined) {
    const value = record.ignoreAlpha;
    assertArgument(
      typeof value === 'boolean',
      `ignoreAlpha 必须是 boolean，收到 ${String(value)}`,
      'ignoreAlpha 缺省为 false；为 true 时只比较 R/G/B 通道',
    );
    ignoreAlpha = value;
  }

  let maxMismatchPixels = 0;
  if (record.maxMismatchPixels !== undefined) {
    const value = record.maxMismatchPixels;
    assertArgument(
      typeof value === 'number' &&
        Number.isSafeInteger(value) &&
        value >= 0,
      `maxMismatchPixels 必须是非负安全整数，收到 ${String(value)}`,
      'maxMismatchPixels 是允许的最大不一致像素数，缺省 0；不能是负数 / 小数 / NaN / Infinity',
    );
    maxMismatchPixels = value === 0 ? 0 : value;
  }

  let maxMismatchRatio = 1;
  if (record.maxMismatchRatio !== undefined) {
    const value = record.maxMismatchRatio;
    assertArgument(
      typeof value === 'number' &&
        Number.isFinite(value) &&
        value >= 0 &&
        value <= 1,
      `maxMismatchRatio 必须是 0..1 的有限数字，收到 ${String(value)}`,
      'maxMismatchRatio 是不一致像素比例上限（0..1 的有限数字），缺省 1（不限制比例）；不能是 NaN / Infinity',
    );
    maxMismatchRatio = value === 0 ? 0 : value;
  }

  let includeMismatchMask = false;
  if (record.includeMismatchMask !== undefined) {
    const value = record.includeMismatchMask;
    assertArgument(
      typeof value === 'boolean',
      `includeMismatchMask 必须是 boolean，收到 ${String(value)}`,
      'includeMismatchMask 缺省为 false；为 true 时结果附带长度 totalPixels 的 0/1 mask',
    );
    includeMismatchMask = value;
  }

  return {
    tolerance,
    ignoreAlpha,
    maxMismatchPixels,
    maxMismatchRatio,
    includeMismatchMask,
  };
}

function compareResolved(
  actual: RgbaImage,
  expected: RgbaImage,
  options: ResolvedCompareOptions,
): GoldenImageComparisonResult {
  const width = actual.width;
  const height = actual.height;
  const expectedWidth = expected.width;
  const expectedHeight = expected.height;
  const totalPixels = width * height;
  const comparedChannels: 3 | 4 = options.ignoreAlpha ? 3 : 4;
  const thresholds: GoldenImageThresholds = {
    tolerance: options.tolerance,
    maxMismatchPixels: options.maxMismatchPixels,
    maxMismatchRatio: options.maxMismatchRatio,
  };

  if (width !== expectedWidth || height !== expectedHeight) {
    // 尺寸不匹配：不做逐像素比较，所有实际像素计为不一致；通道差指标为 null（不伪造数值）。
    const mismatchMask = options.includeMismatchMask
      ? new Uint8Array(totalPixels).fill(1)
      : undefined;
    return {
      passed: false,
      width,
      height,
      expectedWidth,
      expectedHeight,
      dimensionsMatch: false,
      totalPixels,
      comparedChannels,
      mismatchPixels: totalPixels,
      mismatchRatio: 1,
      maxChannelDelta: null,
      maxDeltaPixel: null,
      mismatchBounds: {
        minX: 0,
        minY: 0,
        maxX: width - 1,
        maxY: height - 1,
      },
      thresholds,
      ...(mismatchMask === undefined ? {} : { mismatchMask }),
    };
  }

  const actualData = actual.data;
  const expectedData = expected.data;
  const tolerance = options.tolerance;
  const mask = options.includeMismatchMask ? new Uint8Array(totalPixels) : undefined;

  let mismatchPixels = 0;
  let maxChannelDelta = 0;
  let maxDeltaX = 0;
  let maxDeltaY = 0;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  let pixelIndex = 0;

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const base = pixelIndex * 4;
      let pixelMismatch = false;

      for (let channel = 0; channel < comparedChannels; channel += 1) {
        const actualByte = actualData[base + channel] as number;
        const expectedByte = expectedData[base + channel] as number;
        const delta = actualByte >= expectedByte ? actualByte - expectedByte : expectedByte - actualByte;

        if (delta > maxChannelDelta) {
          maxChannelDelta = delta;
          maxDeltaX = x;
          maxDeltaY = y;
        }
        if (delta > tolerance) {
          pixelMismatch = true;
        }
      }

      if (pixelMismatch) {
        mismatchPixels += 1;
        if (mask !== undefined) mask[pixelIndex] = 1;
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
      pixelIndex += 1;
    }
  }

  const mismatchRatio = mismatchPixels / totalPixels;
  const passed =
    mismatchPixels <= options.maxMismatchPixels &&
    mismatchRatio <= options.maxMismatchRatio;

  return {
    passed,
    width,
    height,
    expectedWidth,
    expectedHeight,
    dimensionsMatch: true,
    totalPixels,
    comparedChannels,
    mismatchPixels,
    mismatchRatio,
    maxChannelDelta,
    maxDeltaPixel:
      maxChannelDelta > 0 ? { x: maxDeltaX, y: maxDeltaY } : null,
    mismatchBounds:
      mismatchPixels > 0
        ? { minX, minY, maxX, maxY }
        : null,
    thresholds,
    ...(mask === undefined ? {} : { mismatchMask: mask }),
  };
}

/**
 * 逐像素比较两张 RGBA8 图像（行优先、左上原点）。
 *
 * 语义：
 * - 任一被比较通道绝对差 `> tolerance` 的像素记为不一致（恰好等于 tolerance 通过）；
 * - `ignoreAlpha: true` 只比较 R/G/B，通道差统计也只看 R/G/B；
 * - `mismatchPixels` 按像素计数（同一像素多通道超差只计一次）；
 * - `maxChannelDelta` 记录所有被比较通道对的最大绝对差（即使不超过 tolerance），
 *   `maxDeltaPixel` 是该最大差首次出现的像素（行优先扫描，严格更大才更新）；
 * - `mismatchBounds` 是所有不一致像素的包围盒（包含端点）；无不一致像素时为 `null`；
 * - `passed` 要求 `mismatchPixels <= maxMismatchPixels` 且
 *   `mismatchRatio <= maxMismatchRatio`（默认 0 与 1，两者同时生效）；
 * - 尺寸不一致时不做逐像素比较：`dimensionsMatch: false`、`passed: false`、
 *   `mismatchPixels = totalPixels`（全部实际像素计为不一致）、`mismatchRatio = 1`、
 *   `mismatchBounds` 为实际图像完整范围、`maxChannelDelta` / `maxDeltaPixel` 为 `null`
 *   （不伪造通道差）；若请求 mask 则全部为 1。
 *
 * 纯函数：不修改输入数组，不持有状态，只分配结果对象（以及请求时的 mask）。
 * 非法图像或非法选项抛 `EngineError('INVALID_ARGUMENT', ..., { hint })`。
 */
export function compareRgbaImages(
  actual: RgbaImage,
  expected: RgbaImage,
  options?: GoldenImageCompareOptions,
): GoldenImageComparisonResult {
  const resolved = resolveCompareOptions(options);
  assertRgbaImage(actual, 'actual');
  assertRgbaImage(expected, 'expected');
  return compareResolved(actual, expected, resolved);
}

/**
 * 便捷判断两张图像在给定 `tolerance` / `ignoreAlpha` 下是否完全一致。
 *
 * 等价于 `compareRgbaImages(actual, expected, { tolerance, ignoreAlpha }).passed`
 * （`maxMismatchPixels = 0`、`maxMismatchRatio = 1`）；不生成 mask。
 * 只接受 `tolerance` 与 `ignoreAlpha` 选项，其他字段抛 `INVALID_ARGUMENT`。
 * 尺寸不一致返回 `false`（不抛错）；非法图像或非法选项抛 `INVALID_ARGUMENT`。
 */
export function imagesEqual(
  actual: RgbaImage,
  expected: RgbaImage,
  options?: GoldenImageEqualityOptions,
): boolean {
  const resolved = resolveCompareOptions(options, EQUALITY_OPTION_KEYS);
  assertRgbaImage(actual, 'actual');
  assertRgbaImage(expected, 'expected');
  return compareResolved(actual, expected, resolved).passed;
}

/**
 * 把 RgbaImage 编码为 PNG 字节（复用 `encodePngRgba8`，确定性 stored deflate、零依赖）。
 *
 * 校验非法图像抛 `EngineError('INVALID_ARGUMENT', ..., { hint })`；输出可直接作为
 * golden baseline 或用于人工查看。不修改输入。
 */
export function encodeGoldenImagePng(image: RgbaImage): Uint8Array {
  assertRgbaImage(image, 'image');
  return encodePngRgba8(image.width, image.height, image.data);
}

/**
 * 把安全非负整数按 8 字节大端写入 FNV-1a 64 状态（仅用于尺寸参与哈希）。
 * 这里用两个 32 位字处理，避免 BigInt 的逐字节开销。
 */
function feedUint64BE(
  value: number,
  state: { hi: number; lo: number },
): void {
  const highWord = Math.floor(value / 0x100000000);
  const lowWord = value >>> 0;
  feedFnvByte(state, (highWord >>> 24) & 0xff);
  feedFnvByte(state, (highWord >>> 16) & 0xff);
  feedFnvByte(state, (highWord >>> 8) & 0xff);
  feedFnvByte(state, highWord & 0xff);
  feedFnvByte(state, (lowWord >>> 24) & 0xff);
  feedFnvByte(state, (lowWord >>> 16) & 0xff);
  feedFnvByte(state, (lowWord >>> 8) & 0xff);
  feedFnvByte(state, lowWord & 0xff);
}

const FNV_PRIME_LOW = 0x1b3; // 0x100000001b3 的低 32 位（高 32 位为 0x100 = 2^8）

/**
 * FNV-1a 64-bit 单字节更新（32 位双字实现）。
 *
 * 令 h = hi * 2^32 + lo，prime = 2^40 + 0x1b3：
 * h * prime mod 2^64
 *   = ((lo * 0x1b3) mod 2^32)
 *     + ((lo * 2^8 + hi * 0x1b3 + floor(lo * 0x1b3 / 2^32)) mod 2^32) * 2^32
 * （忽略 2^64 项，并把低 32 位乘积的进位并入高 32 位）。
 * 所有中间值 < 2^53，保持精确整数运算。
 */
function feedFnvByte(state: { hi: number; lo: number }, byte: number): void {
  const lo = (state.lo ^ byte) >>> 0;
  const product = lo * FNV_PRIME_LOW;
  const carry = Math.floor(product / 0x100000000);
  const nextLo = product >>> 0;
  const nextHi =
    (state.hi * FNV_PRIME_LOW + carry + (lo & 0xffffff) * 256) >>> 0;
  state.lo = nextLo;
  state.hi = nextHi;
}

/**
 * 计算 RgbaImage 的确定性内容哈希（FNV-1a 64-bit，16 位小写十六进制）。
 *
 * 算法：offset basis `0xcbf29ce484222325`、prime `0x100000001b3`；
 * 输入字节流 = `width`（8 字节大端）|| `height`（8 字节大端）|| `data` 全部字节（含 alpha）。
 * 尺寸参与哈希，因此相同像素字节但不同尺寸的图哈希不同。
 * 输出始终为 16 个字符 `[0-9a-f]`。仅用于基线识别 / 报告，不用于安全用途。
 * 非法图像抛 `EngineError('INVALID_ARGUMENT', ..., { hint })`。
 */
export function hashRgbaImage(image: RgbaImage): string {
  assertRgbaImage(image, 'image');
  const state = { hi: 0xcbf29ce4, lo: 0x84222325 };
  feedUint64BE(image.width, state);
  feedUint64BE(image.height, state);
  const data = image.data;
  for (let index = 0; index < data.length; index += 1) {
    feedFnvByte(state, data[index] as number);
  }
  return (
    state.hi.toString(16).padStart(8, '0') +
    state.lo.toString(16).padStart(8, '0')
  );
}

/**
 * 格式化比对结果为确定性的人可读多行文本（不含时间戳 / 临时路径 / 随机值）。
 * 用于测试日志与 golden 报告；相同结果对象产生相同文本。
 */
export function formatGoldenImageComparison(result: GoldenImageComparisonResult): string {
  const status = result.passed ? 'passed' : 'failed';
  const compared = `${result.width}x${result.height}`;
  const expected = `${result.expectedWidth}x${result.expectedHeight}`;
  const dimensionStatus = result.dimensionsMatch ? 'match' : 'mismatch';
  const maxDelta =
    result.maxChannelDelta === null
      ? 'none'
      : result.maxDeltaPixel === null
        ? String(result.maxChannelDelta)
        : `${result.maxChannelDelta} at (${result.maxDeltaPixel.x}, ${result.maxDeltaPixel.y})`;
  const bounds =
    result.mismatchBounds === null
      ? 'none'
      : `[${result.mismatchBounds.minX},${result.mismatchBounds.minY}]-[${result.mismatchBounds.maxX},${result.mismatchBounds.maxY}]`;
  const lines = [
    `golden-image comparison: ${status}`,
    `  dimensions: actual ${compared}, expected ${expected} (${dimensionStatus})`,
    `  channels: ${result.comparedChannels}, tolerance: ${result.thresholds.tolerance}`,
    `  mismatch: ${result.mismatchPixels}/${result.totalPixels} (ratio ${result.mismatchRatio}); thresholds: maxMismatchPixels=${result.thresholds.maxMismatchPixels}, maxMismatchRatio=${result.thresholds.maxMismatchRatio}`,
    `  maxChannelDelta: ${maxDelta}`,
    `  mismatchBounds: ${bounds}`,
  ];
  if (!result.dimensionsMatch) {
    lines.push(
      '  note: dimension mismatch; all actual pixels treated as mismatched, channel deltas not computed',
    );
  }
  return lines.join('\n');
}
