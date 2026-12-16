/**
 * 截图辅助（ADR-0020 §2）。
 *
 * `captureScreenshot` 是同步纯辅助：缺省读取屏幕 RenderTarget 并编码 PNG。
 * `game.screenshot` 的异步封装、小游戏 Canvas `toDataURL` 路径与 JPEG 编码在后续
 * Agent API / 平台切片中实现，不改变本辅助的语义。
 */

import { EngineError } from '@ventogame/core';

import type { GraphicsDevice } from './device';
import { encodePngRgba8 } from './png';
import type { RenderTargetId } from './render-target';

export interface ScreenshotOptions {
  /** 截图目标；缺省为 `device.getScreenRenderTarget().id`。 */
  readonly target?: RenderTargetId;
  /** 编码格式；缺省 `'png'`。L0 仅支持 PNG。 */
  readonly format?: 'png' | 'jpeg';
}

/**
 * 从设备回读像素并编码为截图字节。
 *
 * - 缺省目标为屏幕 RenderTarget，缺省格式为 `'png'`；
 * - `'jpeg'` 在 L0 返回 `CAPABILITY_UNAVAILABLE`（不内置 JPEG 编码器，hint 改用 png）；
 * - 未知格式返回 `INVALID_ARGUMENT`；
 * - Headless（Null）设备由 `device.readPixels` 自然得到 `CAPABILITY_UNAVAILABLE`，不返回空图。
 */
export function captureScreenshot(
  device: GraphicsDevice,
  options: ScreenshotOptions = {},
): Uint8Array {
  const format = options.format ?? 'png';
  if (format === 'jpeg') {
    throw new EngineError('CAPABILITY_UNAVAILABLE', 'L0 截图不支持 JPEG 编码，当前仅支持 PNG', {
      details: { requested: format, supported: ['png'] },
      hint: "改用 format: 'png'；JPEG 编码不在 L0 范围内",
    });
  }
  if (format !== 'png') {
    throw new EngineError('INVALID_ARGUMENT', `不支持的截图格式: ${String(format)}`, {
      details: { requested: format },
      hint: "可用格式：'png' / 'jpeg'（L0 仅实现 'png'）",
    });
  }
  const targetId = options.target ?? device.getScreenRenderTarget().id;
  const result = device.readPixels(targetId);
  return encodePngRgba8(result.width, result.height, result.data);
}
