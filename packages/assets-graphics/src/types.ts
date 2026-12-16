/**
 * `@ventogame/assets-graphics` 公共类型。
 *
 * 本包实现 `@ventogame/assets` 的 `AssetUploader` 接口，把 `AssetDecoder` 产出的
 * 纹理 / 缓冲 payload 通过后端无关的 `@ventogame/graphics` `GraphicsDevice` 上传为显式
 * 可释放的 GPU 资源。类型只描述数据与句柄，不携带任何平台对象。
 */

import type { AssetId } from '@ventogame/assets';
import type {
  BufferHandle,
  BufferUsage,
  PixelFormat,
  TextureHandle,
  TextureUsage,
} from '@ventogame/graphics';

/** 纹理 payload 携带的像素字节数据（ArrayBuffer 或任意 ArrayBufferView）。 */
export type GraphicsTextureDataSource = ArrayBuffer | ArrayBufferView;

interface GraphicsTexturePayloadBase {
  readonly kind: 'texture';
  readonly width: number;
  readonly height: number;
  /** 像素格式；缺省 `'RGBA8'`。 */
  readonly format?: PixelFormat;
  /** 是否让设备在完整 mip 0 上传后生成 mip 链；缺省取 uploader 选项 `generateMipmaps`（再缺省 `false`）。 */
  readonly mipmaps?: boolean;
  /**
   * 行步进（字节）；缺省 `width * bytesPerPixel`。
   * 必须 >= `width * bytesPerPixel` 且是 `bytesPerPixel` 的整数倍（整像素行步进）。
   */
  readonly bytesPerRow?: number;
  /** 纹理用途；缺省 `['sampled', 'copy-dst']`。 */
  readonly usage?: readonly TextureUsage[];
  /** 诊断 label；缺省使用 assetId。 */
  readonly label?: string;
}

/**
 * 纹理 decoded payload（规范形状）。
 *
 * `data` 是完整 mip 0 的像素数据，采用引擎逻辑行序：第 0 行 = v=0（由设备层按各后端
 * 约定处理物理行序，上传器不翻转行）。
 */
export interface GraphicsTexturePayload extends GraphicsTexturePayloadBase {
  readonly data: GraphicsTextureDataSource;
  readonly pixels?: never;
}

/**
 * 纹理 decoded payload 的兼容形状：用 `pixels` 代替 `data`。
 *
 * 与既有测试辅助 `DecodedTextureValue` 的字段名保持一致，便于替换旧 helper 的简化上传器。
 */
export interface GraphicsTexturePixelsPayload extends GraphicsTexturePayloadBase {
  readonly pixels: GraphicsTextureDataSource;
  readonly data?: never;
}

/** 上传器接受的纹理 payload 联合。 */
export type GraphicsTexturePayloadInput = GraphicsTexturePayload | GraphicsTexturePixelsPayload;

/** 缓冲 decoded payload。 */
export interface GraphicsBufferPayload {
  readonly kind: 'buffer';
  /** 缓冲内容字节；非空且字节数为 4 的倍数（跨后端 `writeBuffer` 公共子集）。 */
  readonly data: ArrayBuffer | ArrayBufferView;
  /** 缓冲用途；传入单个用途或非空用途数组。 */
  readonly usage: BufferUsage | readonly BufferUsage[];
  /** 诊断 label；缺省使用 assetId。 */
  readonly label?: string;
}

/** 上传器支持的 decoded payload 值（`DecodedPayload.value`）联合。 */
export type GraphicsAssetPayload = GraphicsTexturePayloadInput | GraphicsBufferPayload;

/** 上传成功后返回给 `AssetManager` 的纹理 GPU 资源描述（`GpuUploadResult.resource`）。 */
export interface GraphicsTextureResource {
  readonly kind: 'texture';
  readonly assetId: AssetId;
  readonly handle: TextureHandle;
  readonly width: number;
  readonly height: number;
  readonly format: PixelFormat;
  readonly mipmaps: boolean;
  readonly usage: readonly TextureUsage[];
  /** 按描述符尺寸/格式/mip 链计算的确定性 GPU 字节估算。 */
  readonly bytes: number;
}

/** 上传成功后返回给 `AssetManager` 的缓冲 GPU 资源描述（`GpuUploadResult.resource`）。 */
export interface GraphicsBufferResource {
  readonly kind: 'buffer';
  readonly assetId: AssetId;
  readonly handle: BufferHandle;
  readonly size: number;
  readonly usage: readonly BufferUsage[];
  /** 缓冲字节数（等于 `size`）。 */
  readonly bytes: number;
}

/** 上传器返回的 GPU 资源句柄包装。 */
export type GraphicsUploadedResource = GraphicsTextureResource | GraphicsBufferResource;

/** 上传器选项。 */
export interface GraphicsAssetUploaderOptions {
  /** payload 未显式给出 `mipmaps` 时的缺省值；缺省 `false`。 */
  readonly generateMipmaps?: boolean;
  /** 写入 `GpuUploadResult.gpuScope` 的 scope（供 `GpuResourceTable.releaseScope` 使用）。 */
  readonly gpuScope?: string;
}

/** 上传器运行统计（诊断用）。 */
export interface GraphicsAssetUploaderStats {
  /** 成功返回的上传数。 */
  readonly uploads: number;
  /** 通过 `release()` / `dispose()` 实际销毁的已跟踪资源数。 */
  readonly releases: number;
  /** 当前仍被本上传器跟踪（未释放）的资源数。 */
  readonly tracked: number;
  /** 调用 `device.destroy` 时的失败次数（失败被记录且不抛出）。 */
  readonly destroyFailures: number;
}

/** 判断任意值是否是本上传器返回的 GPU 资源描述。 */
export function isGraphicsUploadedResource(value: unknown): value is GraphicsUploadedResource {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  if (record.kind !== 'texture' && record.kind !== 'buffer') return false;
  if (typeof record.handle !== 'number' || !Number.isInteger(record.handle)) return false;
  if (typeof record.assetId !== 'string' || typeof record.bytes !== 'number') return false;
  if (!Array.isArray(record.usage)) return false;
  if (record.kind === 'texture') {
    return (
      typeof record.width === 'number' &&
      typeof record.height === 'number' &&
      typeof record.format === 'string' &&
      typeof record.mipmaps === 'boolean'
    );
  }
  return typeof record.size === 'number';
}
