/**
 * 字形图集 GPU 上传与显式生命周期（后端无关，只经 `GraphicsDevice`）。
 *
 * 约定：
 * - 只调用统一 Renderer API：`createTexture` / `writeTexture` / `destroy`；
 *   不直接调用图形 API、不按后端名分支、不拥有设备；
 * - 纹理描述：RGBA8、sampleCount 1、mipmaps false（缺省）、usage 缺省
 *   `['sampled', 'copy-dst']`（与 `@ventogame/assets-graphics` 的纹理上传一致；
 *   设备若拒绝会抛 `EngineError` 并原样透传）；
 * - `writeTexture` 显式传 `{ mipLevel: 0, width, height, bytesPerRow: width * 4 }`，
 *   上传 `atlas.data` 原字节（数据第 0 行 = v=0，遵循 ADR-0026；不做行翻转、
 *   不伪造填充，设备按自己的上传契约处理行序）；
 * - 失败清理：`writeTexture` 失败时先 `device.destroy(handle)` 释放刚创建的纹理再重抛
 *   原始错误；清理失败不覆盖原始错误；`createTexture` 失败时无资源可清理；
 * - 显式释放：`dispose()` 幂等，仅第一次调用 `device.destroy(texture)`；释放后
 *   `texture` / `uvRectOf` / `glyph` 抛 `INVALID_STATE`；`atlas` / `width` / `height` /
 *   `label` / `disposed` 仍可读取；不依赖 GC。
 */

import type { GraphicsDevice, TextureHandle, TextureUsage } from '@ventogame/graphics';

import { assertFontAtlas, uvRectOfGlyph, type FontAtlas, type GlyphMetrics } from './atlas';
import type { SpriteUvRect } from '@ventogame/renderer-2d';
import {
  invalidArgument,
  invalidState,
  isRecord,
} from './validation';

export interface UploadFontAtlasOptions {
  /** 调试标签；缺省 `'font-atlas'`。 */
  readonly label?: string;
  /**
   * 纹理 usage；缺省 `['sampled', 'copy-dst']`。
   * 实际合法值由 `GraphicsDevice.createTexture` 按统一资源校验判定。
   */
  readonly usage?: readonly TextureUsage[];
}

const DEFAULT_LABEL = 'font-atlas';
const DEFAULT_USAGE: readonly TextureUsage[] = Object.freeze(['sampled', 'copy-dst']);

const DEVICE_HINT =
  '传入符合 GraphicsDevice 接口的设备实例（至少提供 createTexture / writeTexture / destroy）';
const OPTIONS_HINT =
  '传入 { label?: string, usage?: readonly TextureUsage[] }，或省略使用缺省值';
const DISPOSED_HINT =
  'FontAtlasTexture 已 dispose；释放后不能继续使用其 TextureHandle；重新 uploadFontAtlas 创建新纹理';

function assertDevice(value: unknown): GraphicsDevice {
  if (
    !isRecord(value) ||
    typeof value['createTexture'] !== 'function' ||
    typeof value['writeTexture'] !== 'function' ||
    typeof value['destroy'] !== 'function'
  ) {
    invalidArgument('uploadFontAtlas 的 device 必须是 GraphicsDevice', DEVICE_HINT);
  }
  return value as unknown as GraphicsDevice;
}

function resolveOptions(options: unknown): { readonly label: string; readonly usage: readonly TextureUsage[] } {
  if (!isRecord(options)) {
    invalidArgument('uploadFontAtlas 的 options 必须是对象', OPTIONS_HINT);
  }
  const raw = options as Readonly<Record<string, unknown>>;
  const rawLabel = raw['label'];
  let label = DEFAULT_LABEL;
  if (rawLabel !== undefined) {
    if (typeof rawLabel !== 'string') {
      invalidArgument('options.label 必须是字符串', OPTIONS_HINT);
    }
    if (rawLabel.length > 0) label = rawLabel;
  }
  const rawUsage = raw['usage'];
  let usage: readonly TextureUsage[] = DEFAULT_USAGE;
  if (rawUsage !== undefined) {
    if (!Array.isArray(rawUsage)) {
      invalidArgument('options.usage 必须是 TextureUsage 数组', OPTIONS_HINT);
    }
    for (let i = 0; i < rawUsage.length; i += 1) {
      if (typeof rawUsage[i] !== 'string') {
        invalidArgument(`options.usage[${i}] 必须是字符串`, OPTIONS_HINT);
      }
    }
    usage = [...(rawUsage as readonly TextureUsage[])];
  }
  return { label, usage };
}

/**
 * 上传后的字形图集纹理资源：持有 `TextureHandle`、图集元数据与字形 UV；
 * 显式 `dispose()` 释放纹理（幂等）。
 *
 * 通常通过 `uploadFontAtlas(device, atlas, options)` 构造，也可直接 `new`（同样校验）。
 */
export class FontAtlasTexture {
  private readonly device: GraphicsDevice;
  private readonly handle: TextureHandle;
  private readonly atlasValue: FontAtlas;
  private readonly labelValue: string;
  private readonly widthValue: number;
  private readonly heightValue: number;
  private disposedFlag = false;

  constructor(device: GraphicsDevice, atlas: FontAtlas, options: UploadFontAtlasOptions = {}) {
    const validatedDevice = assertDevice(device);
    const validatedAtlas = assertFontAtlas(atlas);
    const resolved = resolveOptions(options);

    const limits = (validatedDevice as unknown as { readonly limits?: unknown }).limits;
    if (isRecord(limits)) {
      const maxDim = limits['maxTextureDimension2D'];
      if (typeof maxDim === 'number' && Number.isFinite(maxDim) && maxDim > 0) {
        if (validatedAtlas.width > maxDim || validatedAtlas.height > maxDim) {
          invalidArgument(
            `图集尺寸 ${validatedAtlas.width}×${validatedAtlas.height} 超过设备 maxTextureDimension2D=${maxDim}`,
            '减小 buildGlyphAtlas 的 maxWidth / maxHeight 或字符子集',
          );
        }
      }
    }

    const handle = validatedDevice.createTexture({
      label: resolved.label,
      width: validatedAtlas.width,
      height: validatedAtlas.height,
      format: 'RGBA8',
      sampleCount: 1,
      usage: resolved.usage,
    });

    try {
      validatedDevice.writeTexture(handle, validatedAtlas.data, {
        mipLevel: 0,
        width: validatedAtlas.width,
        height: validatedAtlas.height,
        bytesPerRow: validatedAtlas.width * 4,
      });
    } catch (error) {
      // 上传失败：先释放刚创建的纹理，再重抛原始错误；清理失败不覆盖原始错误。
      try {
        validatedDevice.destroy(handle);
      } catch {
        // 保留原始上传错误。
      }
      throw error;
    }

    this.device = validatedDevice;
    this.handle = handle;
    this.atlasValue = validatedAtlas;
    this.labelValue = resolved.label;
    this.widthValue = validatedAtlas.width;
    this.heightValue = validatedAtlas.height;
  }

  /** 纹理句柄；dispose 后访问抛 `INVALID_STATE`。 */
  get texture(): TextureHandle {
    this.assertAlive();
    return this.handle;
  }

  get atlas(): FontAtlas {
    return this.atlasValue;
  }

  get width(): number {
    return this.widthValue;
  }

  get height(): number {
    return this.heightValue;
  }

  get label(): string {
    return this.labelValue;
  }

  get disposed(): boolean {
    return this.disposedFlag;
  }

  /** 若已 dispose 抛 `INVALID_STATE`，否则无操作。 */
  assertAlive(): void {
    if (this.disposedFlag) {
      invalidState('FontAtlasTexture 已 dispose，纹理句柄已释放', DISPOSED_HINT);
    }
  }

  /** 取字符的引擎 UV `uvRect`；已 dispose 抛 `INVALID_STATE`，字符缺失抛 `INVALID_ARGUMENT`。 */
  uvRectOf(char: string): SpriteUvRect {
    this.assertAlive();
    return uvRectOfGlyph(this.atlasValue, char);
  }

  /** 取字符的图集度量；已 dispose 抛 `INVALID_STATE`，字符缺失抛 `INVALID_ARGUMENT`。 */
  glyph(char: string): GlyphMetrics {
    this.assertAlive();
    if (typeof char !== 'string' || Array.from(char).length !== 1) {
      invalidArgument('glyph 的 char 必须是单字符字符串', '传入图集 glyphs 中的单个可打印字符');
    }
    const metrics = this.atlasValue.glyphs.get(char);
    if (metrics === undefined) {
      invalidArgument(
        `字符 ${JSON.stringify(char)} 不在图集子集中`,
        '先用包含该字符的字符子集重新 buildGlyphAtlas / uploadFontAtlas',
      );
    }
    return metrics;
  }

  /**
   * 显式销毁自有纹理（幂等）：第一次调用 `device.destroy(handle)`，重复调用无副作用。
   * 不拥有设备；destroy 抛错时向上传播，但 disposed 已置位（避免重复销毁）。
   */
  dispose(): void {
    if (this.disposedFlag) return;
    this.disposedFlag = true;
    this.device.destroy(this.handle);
  }
}

/**
 * 上传字形图集到 GPU，返回持有 `TextureHandle` 的 `FontAtlasTexture`。
 *
 * 失败语义：`writeTexture` 失败会先销毁已创建纹理再重抛原始错误；
 * `createTexture` / 参数校验失败不留下资源。
 */
export function uploadFontAtlas(
  device: GraphicsDevice,
  atlas: FontAtlas,
  options: UploadFontAtlasOptions = {},
): FontAtlasTexture {
  return new FontAtlasTexture(device, atlas, options);
}
