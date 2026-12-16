/**
 * decoded payload 校验与解析（不接触设备/GPU 资源）。
 *
 * 所有校验在 `device.createTexture` / `device.createBuffer` 之前完成：非法 payload 直接抛
 * `EngineError('INVALID_ARGUMENT')`（未知/未支持 kind 为 `CAPABILITY_UNAVAILABLE`），
 * 不会创建任何 GPU 资源。纹理布局复用 `@ventogame/graphics` 的后端无关解析器
 * （`resolveTextureWriteLayout`），避免上传器与设备层对行步进 / 字节数给出不同结论。
 */

import { EngineError } from '@ventogame/core';
import type { AssetId, DecodedPayload } from '@ventogame/assets';
import {
  formatBytesPerPixel,
  resolveTextureWriteLayout,
} from '@ventogame/graphics';
import type {
  BufferUsage,
  GraphicsLimits,
  PixelFormat,
  ResolvedTextureWriteLayout,
  TextureUsage,
  TextureWriteOptions,
} from '@ventogame/graphics';

import type { GraphicsTextureDataSource } from './types';

const PIXEL_FORMATS: readonly PixelFormat[] = ['R8', 'RG8', 'RGBA8', 'RGBA16F'];

/** 用 Record 保证联合类型新增成员时编译期报错，避免允许列表漂移。 */
const TEXTURE_USAGE_FLAGS: Readonly<Record<TextureUsage, true>> = {
  sampled: true,
  'render-target': true,
  storage: true,
  'copy-src': true,
  'copy-dst': true,
};
const BUFFER_USAGE_FLAGS: Readonly<Record<BufferUsage, true>> = {
  vertex: true,
  index: true,
  uniform: true,
  storage: true,
  'copy-src': true,
  'copy-dst': true,
};
const TEXTURE_USAGE_SET: ReadonlySet<string> = new Set(Object.keys(TEXTURE_USAGE_FLAGS));
const BUFFER_USAGE_SET: ReadonlySet<string> = new Set(Object.keys(BUFFER_USAGE_FLAGS));
const PIXEL_FORMAT_SET: ReadonlySet<string> = new Set(PIXEL_FORMATS);

const DEFAULT_TEXTURE_USAGE: readonly TextureUsage[] = Object.freeze([
  'sampled',
  'copy-dst',
] as const);

/** 解析后的纹理上传计划。 */
export interface ResolvedTextureUpload {
  readonly kind: 'texture';
  readonly label: string;
  readonly width: number;
  readonly height: number;
  readonly format: PixelFormat;
  readonly mipmaps: boolean;
  readonly usage: readonly TextureUsage[];
  readonly data: GraphicsTextureDataSource;
  readonly writeOptions: TextureWriteOptions;
  readonly estimatedBytes: number;
}

/** 解析后的缓冲上传计划。 */
export interface ResolvedBufferUpload {
  readonly kind: 'buffer';
  readonly label: string;
  readonly size: number;
  readonly usage: readonly BufferUsage[];
  readonly data: ArrayBuffer | ArrayBufferView;
  readonly estimatedBytes: number;
}

export type ResolvedGraphicsUpload = ResolvedTextureUpload | ResolvedBufferUpload;

export interface ResolveGraphicsUploadOptions {
  readonly generateMipmaps: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isArrayBufferValue(value: unknown): value is ArrayBuffer {
  return (
    value instanceof ArrayBuffer ||
    Object.prototype.toString.call(value) === '[object ArrayBuffer]'
  );
}

function byteLengthOfDataSource(value: unknown): number | undefined {
  if (isArrayBufferValue(value)) return value.byteLength;
  if (ArrayBuffer.isView(value)) return value.byteLength;
  return undefined;
}

function invalidPayload(
  assetId: AssetId,
  message: string,
  details: Readonly<Record<string, unknown>>,
  hint: string,
  cause?: unknown,
): EngineError {
  return new EngineError('INVALID_ARGUMENT', message, {
    details: { assetId, ...details },
    hint,
    ...(cause === undefined ? {} : { cause }),
  });
}

function readPositiveIntegerField(value: unknown, field: string, assetId: AssetId): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw invalidPayload(
      assetId,
      `texture payload.${field} 必须是正整数，收到 ${String(value)}`,
      { field, received: typeof value === 'number' && Number.isFinite(value) ? value : typeof value },
      `${field} 必须是 >= 1 的安全整数`,
    );
  }
  return value;
}

function readOptionalBoolean(
  value: unknown,
  field: string,
  fallback: boolean,
  assetId: AssetId,
): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') {
    throw invalidPayload(
      assetId,
      `payload.${field} 必须是布尔值，收到 ${String(value)}`,
      { field, received: typeof value },
      `${field} 只能为 true 或 false`,
    );
  }
  return value;
}

function readOptionalLabel(value: unknown, assetId: AssetId): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw invalidPayload(
      assetId,
      'payload.label 必须是非空字符串',
      { field: 'label', received: typeof value },
      'label 用于诊断，省略时使用 assetId',
    );
  }
  return value;
}

function readFormat(value: unknown, assetId: AssetId): PixelFormat {
  if (value === undefined) return 'RGBA8';
  if (typeof value !== 'string' || !PIXEL_FORMAT_SET.has(value)) {
    throw invalidPayload(
      assetId,
      `texture payload.format 不受支持：${String(value)}`,
      { field: 'format', received: typeof value === 'string' ? value : typeof value },
      `可用格式：${PIXEL_FORMATS.join(' / ')}`,
    );
  }
  return value as PixelFormat;
}

function readTextureUsage(value: unknown, assetId: AssetId): readonly TextureUsage[] {
  if (value === undefined) return DEFAULT_TEXTURE_USAGE;
  if (!Array.isArray(value) || value.length === 0) {
    throw invalidPayload(
      assetId,
      'texture payload.usage 必须是非空数组',
      { field: 'usage', received: Array.isArray(value) ? value.length : typeof value },
      `usage 可用值：${Object.keys(TEXTURE_USAGE_FLAGS).join(' / ')}`,
    );
  }
  const usage: TextureUsage[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !TEXTURE_USAGE_SET.has(item)) {
      throw invalidPayload(
        assetId,
        `texture payload.usage 包含不支持的用途：${String(item)}`,
        { field: 'usage', item: typeof item === 'string' ? item : typeof item },
        `usage 可用值：${Object.keys(TEXTURE_USAGE_FLAGS).join(' / ')}`,
      );
    }
    usage.push(item as TextureUsage);
  }
  return Object.freeze(usage);
}

function readBufferUsage(value: unknown, assetId: AssetId): readonly BufferUsage[] {
  if (value === undefined) {
    throw invalidPayload(
      assetId,
      'buffer payload 缺少 usage',
      { field: 'usage' },
      `usage 必须声明缓冲用途：${Object.keys(BUFFER_USAGE_FLAGS).join(' / ')}`,
    );
  }
  let rawList: readonly unknown[];
  if (typeof value === 'string') {
    rawList = [value];
  } else if (Array.isArray(value)) {
    rawList = value;
  } else {
    throw invalidPayload(
      assetId,
      'buffer payload.usage 必须是用途字符串或非空数组',
      { field: 'usage', received: typeof value },
      `usage 可用值：${Object.keys(BUFFER_USAGE_FLAGS).join(' / ')}`,
    );
  }
  if (rawList.length === 0) {
    throw invalidPayload(
      assetId,
      'buffer payload.usage 不能为空数组',
      { field: 'usage' },
      `usage 可用值：${Object.keys(BUFFER_USAGE_FLAGS).join(' / ')}`,
    );
  }
  const usage: BufferUsage[] = [];
  for (const item of rawList) {
    if (typeof item !== 'string' || !BUFFER_USAGE_SET.has(item)) {
      throw invalidPayload(
        assetId,
        `buffer payload.usage 包含不支持的用途：${String(item)}`,
        { field: 'usage', item: typeof item === 'string' ? item : typeof item },
        `usage 可用值：${Object.keys(BUFFER_USAGE_FLAGS).join(' / ')}`,
      );
    }
    usage.push(item as BufferUsage);
  }
  return Object.freeze(usage);
}

function readTextureData(value: Record<string, unknown>, assetId: AssetId): GraphicsTextureDataSource {
  const hasData = 'data' in value && value.data !== undefined;
  const hasPixels = 'pixels' in value && value.pixels !== undefined;
  if (hasData && hasPixels) {
    throw invalidPayload(
      assetId,
      'texture payload 不能同时提供 data 与 pixels',
      { fields: ['data', 'pixels'] },
      '只提供 data（规范字段）或 pixels（兼容字段）之一',
    );
  }
  if (!hasData && !hasPixels) {
    throw invalidPayload(
      assetId,
      'texture payload 缺少像素数据',
      { field: 'data' },
      '使用 data（或兼容字段 pixels）携带像素字节（TypedArray / DataView / ArrayBuffer）',
    );
  }
  const field = hasData ? 'data' : 'pixels';
  const raw = hasData ? value.data : value.pixels;
  if (byteLengthOfDataSource(raw) === undefined) {
    throw invalidPayload(
      assetId,
      `texture payload.${field} 必须是 ArrayBuffer 或 ArrayBufferView`,
      { field, received: typeof raw },
      '传入 Uint8Array / Uint16Array / DataView / ArrayBuffer',
    );
  }
  return raw as GraphicsTextureDataSource;
}

/** 估算纹理整块 GPU 占用（含完整 mip 链；按尺寸与格式确定性计算，不是驱动实测）。 */
export function estimateTextureAllocationBytes(
  width: number,
  height: number,
  bytesPerPixel: number,
  mipmaps: boolean,
): number {
  let levelWidth = width;
  let levelHeight = height;
  let total = 0;
  for (;;) {
    total += levelWidth * levelHeight * bytesPerPixel;
    if (!mipmaps || (levelWidth === 1 && levelHeight === 1)) break;
    levelWidth = Math.max(1, Math.floor(levelWidth / 2));
    levelHeight = Math.max(1, Math.floor(levelHeight / 2));
  }
  return total;
}

function resolveTexture(
  assetId: AssetId,
  value: Record<string, unknown>,
  limits: GraphicsLimits,
  generateMipmaps: boolean,
): ResolvedTextureUpload {
  const width = readPositiveIntegerField(value.width, 'width', assetId);
  const height = readPositiveIntegerField(value.height, 'height', assetId);
  const maxDimension = limits.maxTextureDimension2D;
  if (width > maxDimension || height > maxDimension) {
    throw invalidPayload(
      assetId,
      `texture 尺寸 ${width}×${height} 超过设备上限 ${maxDimension}`,
      { width, height, maxTextureDimension2D: maxDimension },
      `width 与 height 都必须 <= device.limits.maxTextureDimension2D (${maxDimension})`,
    );
  }
  const format = readFormat(value.format, assetId);
  const mipmaps = readOptionalBoolean(value.mipmaps, 'mipmaps', generateMipmaps, assetId);
  const usage = readTextureUsage(value.usage, assetId);
  const label = readOptionalLabel(value.label, assetId) ?? assetId;
  const data = readTextureData(value, assetId);
  const dataBytes = byteLengthOfDataSource(data);
  if (dataBytes === undefined) {
    // readTextureData 已保证类型；保留防御分支避免类型窄化丢失。
    throw invalidPayload(assetId, 'texture payload 像素数据类型非法', { field: 'data' }, '传入 ArrayBuffer 或 ArrayBufferView');
  }

  let layoutInput: TextureWriteOptions;
  if (value.bytesPerRow === undefined) {
    layoutInput = { width, height };
  } else {
    if (
      typeof value.bytesPerRow !== 'number' ||
      !Number.isInteger(value.bytesPerRow) ||
      value.bytesPerRow < 0
    ) {
      throw invalidPayload(
        assetId,
        `texture payload.bytesPerRow 必须是非负整数，收到 ${String(value.bytesPerRow)}`,
        { field: 'bytesPerRow', received: typeof value.bytesPerRow },
        'bytesPerRow 是每行字节数，必须为整像素且 >= width * bytesPerPixel',
      );
    }
    layoutInput = { width, height, bytesPerRow: value.bytesPerRow };
  }

  let layout: ResolvedTextureWriteLayout;
  try {
    layout = resolveTextureWriteLayout(
      { width, height, format, mipmaps, sampleCount: 1 },
      layoutInput,
    );
  } catch (error) {
    if (error instanceof EngineError) {
      throw invalidPayload(
        assetId,
        `texture payload 写入布局非法：${error.message}`,
        {
          width,
          height,
          format,
          ...(value.bytesPerRow === undefined ? {} : { bytesPerRow: value.bytesPerRow }),
        },
        error.hint ??
          '检查 bytesPerRow：必须 >= width * bytesPerPixel 且是 bytesPerPixel 的整数倍',
        error,
      );
    }
    throw error;
  }

  const requiredBytes = layout.requiredBytes;
  const fullPaddedBytes = layout.bytesPerRow * layout.height;
  const lengthMatches =
    dataBytes === requiredBytes ||
    (layout.hasRowPadding && dataBytes === fullPaddedBytes);
  if (!lengthMatches) {
    throw invalidPayload(
      assetId,
      `texture payload 像素字节数 ${dataBytes} 与 ${width}×${height} ${format} 不匹配`,
      {
        width,
        height,
        format,
        bytesPerRow: layout.bytesPerRow,
        widthBytes: layout.width * layout.bytesPerPixel,
        expectedBytes: requiredBytes,
        fullPaddedBytes: layout.hasRowPadding ? fullPaddedBytes : requiredBytes,
        actualBytes: dataBytes,
      },
      '像素数据长度必须等于 bytesPerRow * (height - 1) + width * bytesPerPixel；提供 bytesPerRow 时也可补齐整行 padding',
    );
  }

  const bytesPerPixel = formatBytesPerPixel(format);
  const estimatedBytes = estimateTextureAllocationBytes(width, height, bytesPerPixel, mipmaps);
  const writeOptions: TextureWriteOptions = Object.freeze({
    mipLevel: 0,
    width: layout.width,
    height: layout.height,
    bytesPerRow: layout.bytesPerRow,
  });

  return {
    kind: 'texture',
    label,
    width,
    height,
    format,
    mipmaps,
    usage,
    data,
    writeOptions,
    estimatedBytes,
  };
}

function resolveBuffer(
  assetId: AssetId,
  value: Record<string, unknown>,
  limits: GraphicsLimits,
): ResolvedBufferUpload {
  if (!('data' in value) || value.data === undefined) {
    throw invalidPayload(
      assetId,
      'buffer payload 缺少 data',
      { field: 'data' },
      '使用 data 携带缓冲字节（TypedArray / DataView / ArrayBuffer）',
    );
  }
  const rawData = value.data;
  const size = byteLengthOfDataSource(rawData);
  if (size === undefined) {
    throw invalidPayload(
      assetId,
      'buffer payload.data 必须是 ArrayBuffer 或 ArrayBufferView',
      { field: 'data', received: typeof rawData },
      '传入 Uint8Array / Uint16Array / DataView / ArrayBuffer',
    );
  }
  if (size === 0) {
    throw invalidPayload(
      assetId,
      'buffer payload.data 不能为空（0 字节缓冲非法）',
      { field: 'data', size },
      'Buffer 至少需要 1 字节；按实际数据长度创建',
    );
  }
  if (size % 4 !== 0) {
    throw invalidPayload(
      assetId,
      `buffer payload.data 字节数 ${size} 不是 4 的倍数`,
      { field: 'data', size },
      '跨后端 writeBuffer 要求写入字节数为 4 的倍数；将数据补齐到 4 字节边界',
    );
  }
  const maxBufferSize = limits.maxBufferSize;
  if (size > maxBufferSize) {
    throw invalidPayload(
      assetId,
      `buffer 大小 ${size} 超过设备上限 ${maxBufferSize}`,
      { size, maxBufferSize },
      '拆分 Buffer 或使用 <= device.limits.maxBufferSize 的数据',
    );
  }
  const usage = readBufferUsage(value.usage, assetId);
  const label = readOptionalLabel(value.label, assetId) ?? assetId;
  const data = rawData as ArrayBuffer | ArrayBufferView;
  return {
    kind: 'buffer',
    label,
    size,
    usage,
    data,
    estimatedBytes: size,
  };
}

/**
 * 校验并解析 `DecodedPayload`（按 `decoded.value.kind` 分派）。
 *
 * - `kind: 'texture'` → 纹理上传计划（完整 mip 0）；
 * - `kind: 'buffer'` → 缓冲上传计划；
 * - 其它 kind → `CAPABILITY_UNAVAILABLE`（本上传器不伪造无 GPU 资产的上传结果）。
 */
export function resolveGraphicsUploadPayload(
  assetId: AssetId,
  decoded: DecodedPayload,
  limits: GraphicsLimits,
  options: ResolveGraphicsUploadOptions,
): ResolvedGraphicsUpload {
  const rawDecoded: unknown = decoded;
  if (!isRecord(rawDecoded) || !('value' in rawDecoded)) {
    throw invalidPayload(
      assetId,
      'decoded 必须是包含 value 的 DecodedPayload 对象',
      { received: typeof decoded },
      'decoder.decode 必须返回 { value, bytes?, estimatedBytes?, confidence? }',
    );
  }
  const rawValue: unknown = rawDecoded.value;
  if (!isRecord(rawValue)) {
    throw invalidPayload(
      assetId,
      'decoded.value 必须是带 kind 的对象（texture / buffer）',
      { received: rawValue === null ? 'null' : typeof rawValue },
      '使用 { kind: "texture", ... } 或 { kind: "buffer", ... } 形状的 decoded payload',
    );
  }
  const kind = rawValue.kind;
  if (typeof kind !== 'string' || kind.length === 0) {
    throw invalidPayload(
      assetId,
      'decoded payload 缺少非空字符串 kind',
      { kind: typeof kind === 'string' ? kind : typeof kind },
      '指定 kind: "texture" 或 "buffer"',
    );
  }
  if (kind === 'texture') {
    return resolveTexture(assetId, rawValue, limits, options.generateMipmaps);
  }
  if (kind === 'buffer') {
    return resolveBuffer(assetId, rawValue, limits);
  }
  throw new EngineError(
    'CAPABILITY_UNAVAILABLE',
    `GraphicsAssetUploader 不支持 decoded payload kind "${kind}"`,
    {
      details: { assetId, kind },
      hint: '仅支持 texture 与 buffer；无 GPU 资源资产（json / audio 等）请省略 uploader 使用默认 no-op 上传器，或注入自定义 AssetUploader',
    },
  );
}
