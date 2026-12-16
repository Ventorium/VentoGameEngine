/**
 * `GraphicsAssetUploader`：`@ventogame/assets` 的 `AssetUploader` 生产化适配器。
 *
 * 职责：
 * - 把 `DecodedPayload`（texture / buffer）通过 `@ventogame/graphics` 的 `GraphicsDevice`
 *   创建并上传为显式可释放的 GPU 资源；
 * - 失败/取消时清理半成品（`device.destroy`）并保留原始错误；
 * - `release` / `dispose` 显式销毁资源（幂等，不依赖 GC / 终结器）；
 * - 返回 `GpuUploadResult.resource` 与确定性字节估算，由 `AssetManager` 自动登记到
 *   `GpuResourceTable`（本适配器不持有/不注入资源表）。
 *
 * 不按后端或平台分支：只依赖后端无关的 `GraphicsDevice` 接口与 `AssetUploader` 契约。
 */

import { EngineError } from '@ventogame/core';
import { createCancelledError } from '@ventogame/assets';
import type {
  AssetId,
  AssetUploadContext,
  AssetUploader,
  CancellationSignal,
  DecodedPayload,
  GpuUploadResult,
} from '@ventogame/assets';
import type {
  BufferDesc,
  GraphicsDevice,
  ResourceHandle,
  TextureDesc,
} from '@ventogame/graphics';

import type {
  GraphicsAssetUploaderOptions,
  GraphicsAssetUploaderStats,
  GraphicsBufferResource,
  GraphicsTextureResource,
  GraphicsUploadedResource,
} from './types';
import { isGraphicsUploadedResource } from './types';
import { resolveGraphicsUploadPayload } from './validation';
import type { ResolvedBufferUpload, ResolvedTextureUpload } from './validation';

interface ResolvedUploaderOptions {
  readonly generateMipmaps: boolean;
  readonly gpuScope: string | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalidArgument(message: string, hint: string): EngineError {
  return new EngineError('INVALID_ARGUMENT', message, { hint });
}

function assertGraphicsDevice(device: unknown): asserts device is GraphicsDevice {
  if (!isRecord(device)) {
    throw invalidArgument(
      'createGraphicsAssetUploader 需要 GraphicsDevice',
      '传入实现 @ventogame/graphics GraphicsDevice 接口的设备（真实设备或 Null 设备）',
    );
  }
  for (const method of ['createTexture', 'createBuffer', 'writeTexture', 'writeBuffer', 'destroy'] as const) {
    if (typeof device[method] !== 'function') {
      throw invalidArgument(
        `GraphicsDevice 缺少方法 ${method}()`,
        'device 必须实现 @ventogame/graphics 的 GraphicsDevice 接口',
      );
    }
  }
  const limits = device.limits;
  if (
    !isRecord(limits) ||
    typeof limits.maxTextureDimension2D !== 'number' ||
    typeof limits.maxBufferSize !== 'number'
  ) {
    throw invalidArgument(
      'GraphicsDevice.limits 缺少 maxTextureDimension2D / maxBufferSize',
      'device.limits 必须提供 GraphicsLimits（纹理与缓冲尺寸上限校验依赖它）',
    );
  }
}

function resolveUploaderOptions(options: GraphicsAssetUploaderOptions | undefined): ResolvedUploaderOptions {
  if (options === undefined) {
    return { generateMipmaps: false, gpuScope: undefined };
  }
  if (!isRecord(options)) {
    throw invalidArgument(
      'GraphicsAssetUploader options 必须是对象',
      '传入 { generateMipmaps?, gpuScope? }',
    );
  }
  const generateMipmaps = options.generateMipmaps ?? false;
  if (typeof generateMipmaps !== 'boolean') {
    throw invalidArgument(
      'GraphicsAssetUploader.generateMipmaps 必须是布尔值',
      'generateMipmaps 只能为 true 或 false',
    );
  }
  let gpuScope: string | undefined;
  if (options.gpuScope !== undefined) {
    if (typeof options.gpuScope !== 'string' || options.gpuScope.trim().length === 0) {
      throw invalidArgument(
        'GraphicsAssetUploader.gpuScope 必须是非空字符串',
        'gpuScope 用于 GpuResourceTable.releaseScope 分组；省略表示不设置 scope',
      );
    }
    gpuScope = options.gpuScope;
  }
  return { generateMipmaps, gpuScope };
}

/**
 * 基于 `GraphicsDevice` 的 `AssetUploader` 实现。
 *
 * - `upload()` 支持 texture / buffer payload；其它 payload 抛 `CAPABILITY_UNAVAILABLE`；
 * - 参数/尺寸/字节长度/用途在创建 GPU 资源前校验（`INVALID_ARGUMENT`），失败不创建资源；
 * - 创建后写入失败或取消时销毁已创建资源并重抛原始错误 / 取消错误；
 * - `release(id, resource)` 幂等：只销毁本上传器创建且仍跟踪的资源；不抛错；
 * - `dispose()` 销毁仍跟踪的资源（兜底），幂等。
 */
export class GraphicsAssetUploader implements AssetUploader {
  private readonly device: GraphicsDevice;
  private readonly options: ResolvedUploaderOptions;
  /** 存活资源句柄 → 资源描述（release 幂等；不保留已释放句柄条目）。 */
  private readonly liveByHandle = new Map<number, GraphicsUploadedResource>();
  private uploadCount = 0;
  private releaseCount = 0;
  private destroyFailures = 0;

  constructor(device: GraphicsDevice, options?: GraphicsAssetUploaderOptions) {
    assertGraphicsDevice(device);
    this.options = resolveUploaderOptions(options);
    this.device = device;
  }

  async upload(
    id: AssetId,
    decoded: DecodedPayload,
    context: AssetUploadContext,
  ): Promise<GpuUploadResult> {
    const signal: CancellationSignal | undefined = context?.signal;
    if (signal !== undefined && this.isAborted(signal)) {
      throw this.cancelledError(id, signal.reason);
    }
    const resolved = resolveGraphicsUploadPayload(id, decoded, this.device.limits, {
      generateMipmaps: this.options.generateMipmaps,
    });
    if (signal !== undefined && this.isAborted(signal)) {
      throw this.cancelledError(id, signal.reason);
    }
    if (resolved.kind === 'texture') {
      return this.uploadTexture(id, resolved, signal);
    }
    return this.uploadBuffer(id, resolved, signal);
  }

  /**
   * 显式释放 GPU 资源（`AssetUploader.release` 契约：同步、幂等、不抛出）。
   *
   * 只销毁通过本上传器 `upload()` 创建且尚未释放的句柄；重复释放或未知 resource 为空操作。
   */
  release(_id: AssetId, resource: unknown): void {
    if (!isGraphicsUploadedResource(resource)) return;
    const handle = resource.handle as number;
    const tracked = this.liveByHandle.get(handle);
    if (tracked === undefined) return;
    this.liveByHandle.delete(handle);
    this.releaseCount += 1;
    this.destroyBestEffort(tracked.handle);
  }

  /** 销毁仍被本上传器跟踪的资源（`AssetManager.dispose()` 兜底调用；幂等）。 */
  dispose(): void {
    if (this.liveByHandle.size === 0) return;
    const resources = [...this.liveByHandle.values()];
    this.liveByHandle.clear();
    for (const resource of resources) {
      this.releaseCount += 1;
      this.destroyBestEffort(resource.handle);
    }
  }

  /** 当前仍被跟踪（未释放）的 GPU 资源快照。 */
  getTrackedResources(): readonly GraphicsUploadedResource[] {
    return Object.freeze([...this.liveByHandle.values()]);
  }

  /** 运行统计快照。 */
  getStats(): GraphicsAssetUploaderStats {
    return Object.freeze({
      uploads: this.uploadCount,
      releases: this.releaseCount,
      tracked: this.liveByHandle.size,
      destroyFailures: this.destroyFailures,
    });
  }

  private uploadTexture(
    assetId: AssetId,
    upload: ResolvedTextureUpload,
    signal: CancellationSignal | undefined,
  ): GpuUploadResult {
    const desc: TextureDesc = {
      label: upload.label,
      width: upload.width,
      height: upload.height,
      format: upload.format,
      usage: upload.usage,
      mipmaps: upload.mipmaps,
      sampleCount: 1,
    };
    const handle = this.device.createTexture(desc);
    if (this.isAborted(signal)) {
      this.destroyDuringCleanup(handle);
      throw this.cancelledError(assetId, signal?.reason);
    }
    try {
      this.device.writeTexture(handle, upload.data, upload.writeOptions);
    } catch (error) {
      this.destroyDuringCleanup(handle);
      throw error;
    }
    if (this.isAborted(signal)) {
      this.destroyDuringCleanup(handle);
      throw this.cancelledError(assetId, signal?.reason);
    }
    const resource: GraphicsTextureResource = Object.freeze({
      kind: 'texture',
      assetId,
      handle,
      width: upload.width,
      height: upload.height,
      format: upload.format,
      mipmaps: upload.mipmaps,
      usage: upload.usage,
      bytes: upload.estimatedBytes,
    });
    this.trackResource(resource);
    return this.buildUploadResult(resource, upload.label, upload.estimatedBytes);
  }

  private uploadBuffer(
    assetId: AssetId,
    upload: ResolvedBufferUpload,
    signal: CancellationSignal | undefined,
  ): GpuUploadResult {
    const desc: BufferDesc = {
      label: upload.label,
      size: upload.size,
      usage: upload.usage,
    };
    const handle = this.device.createBuffer(desc);
    if (this.isAborted(signal)) {
      this.destroyDuringCleanup(handle);
      throw this.cancelledError(assetId, signal?.reason);
    }
    try {
      this.device.writeBuffer(handle, upload.data);
    } catch (error) {
      this.destroyDuringCleanup(handle);
      throw error;
    }
    if (this.isAborted(signal)) {
      this.destroyDuringCleanup(handle);
      throw this.cancelledError(assetId, signal?.reason);
    }
    const resource: GraphicsBufferResource = Object.freeze({
      kind: 'buffer',
      assetId,
      handle,
      size: upload.size,
      usage: upload.usage,
      bytes: upload.estimatedBytes,
    });
    this.trackResource(resource);
    return this.buildUploadResult(resource, upload.label, upload.estimatedBytes);
  }

  private trackResource(resource: GraphicsUploadedResource): void {
    this.liveByHandle.set(resource.handle as number, resource);
    this.uploadCount += 1;
  }

  private buildUploadResult(
    resource: GraphicsUploadedResource,
    label: string,
    estimatedBytes: number,
  ): GpuUploadResult {
    return {
      resource,
      estimatedBytes,
      confidence: 'high',
      gpuResourceType: resource.kind,
      label,
      ...(this.options.gpuScope === undefined ? {} : { gpuScope: this.options.gpuScope }),
    };
  }

  private isAborted(signal: CancellationSignal | undefined): boolean {
    return signal !== undefined && signal.aborted === true;
  }

  private cancelledError(assetId: AssetId, reason: unknown): EngineError {
    return createCancelledError(assetId, reason === undefined ? {} : { cause: reason });
  }

  /** 上传失败/取消清理：尽力销毁半成品，失败只计数，不覆盖原始错误。 */
  private destroyDuringCleanup(handle: ResourceHandle): void {
    try {
      this.device.destroy(handle);
    } catch {
      this.destroyFailures += 1;
    }
  }

  /** 显式释放/兜底销毁：失败计数但不抛出（`AssetUploader.release` 约定不抛错）。 */
  private destroyBestEffort(handle: ResourceHandle): void {
    try {
      this.device.destroy(handle);
    } catch {
      this.destroyFailures += 1;
    }
  }
}

/** 创建 `GraphicsAssetUploader` 实例（实现 `AssetUploader` 接口）。 */
export function createGraphicsAssetUploader(
  device: GraphicsDevice,
  options?: GraphicsAssetUploaderOptions,
): GraphicsAssetUploader {
  return new GraphicsAssetUploader(device, options);
}
