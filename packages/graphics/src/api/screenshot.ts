/**
 * 截图辅助（ADR-0020 §2；异步截图见 ADR-0025 §2）。
 *
 * `captureScreenshot` 是同步纯辅助：缺省读取屏幕 RenderTarget 并编码 PNG。
 * `captureScreenshotAsync` 复用同一选项规范化 / 错误校验 / PNG 编码，通过
 * `device.readPixelsAsync` 异步回读（WebGPU 的唯一合法路径）；错误一律以
 * rejected Promise 返回。`game.screenshot` 的异步封装、小游戏 Canvas `toDataURL`
 * 路径与 JPEG 编码在后续 Agent API / 平台切片中实现，不改变本辅助的语义。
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
 * 校验并规范化截图格式（同步 / 异步共用）。
 *
 * - 缺省 `'png'`；
 * - `'jpeg'` 在 L0 返回 `CAPABILITY_UNAVAILABLE`（不内置 JPEG 编码器，hint 改用 png）；
 * - 未知格式返回 `INVALID_ARGUMENT`；
 * - 格式校验先于读取屏幕目标与像素回读，避免不支持的格式浪费读回。
 */
function resolveScreenshotFormat(options: ScreenshotOptions): void {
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
}

/** 解析截图目标 id：缺省取屏幕 RenderTarget（同步 / 异步共用）。 */
function resolveScreenshotTargetId(
  device: GraphicsDevice,
  options: ScreenshotOptions,
): RenderTargetId {
  return options.target ?? device.getScreenRenderTarget().id;
}

/**
 * 从设备同步回读像素并编码为截图字节。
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
  resolveScreenshotFormat(options);
  const targetId = resolveScreenshotTargetId(device, options);
  const result = device.readPixels(targetId);
  return encodePngRgba8(result.width, result.height, result.data);
}

/**
 * 从设备异步回读像素并编码为截图字节（ADR-0025 §2）。
 *
 * - 选项规范化、格式校验、默认目标与 PNG 编码均与同步 `captureScreenshot` 共用，
 *   同一像素字节的输出与同步路径完全一致（确定性 PNG）；
 * - 调用 `device.readPixelsAsync(targetId)` 读取整图（无区域选项）；
 * - 参数/格式错误、`getScreenRenderTarget()` 失败、`readPixelsAsync` rejection
 *   （包括 Null 设备的 `CAPABILITY_UNAVAILABLE`）一律以 rejected Promise 返回，
 *   原样传播 `EngineError`，不返回空图或降级结果。
 */
export async function captureScreenshotAsync(
  device: GraphicsDevice,
  options: ScreenshotOptions = {},
): Promise<Uint8Array> {
  resolveScreenshotFormat(options);
  const targetId = resolveScreenshotTargetId(device, options);
  const result = await device.readPixelsAsync(targetId);
  return encodePngRgba8(result.width, result.height, result.data);
}
