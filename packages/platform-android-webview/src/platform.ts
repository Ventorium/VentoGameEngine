/**
 * `@ventogame/platform-android-webview` 平台适配器入口。
 *
 * 组合注入式 Android WebView 运行时边界（原生 `bridge` + 页面 `page`）与各子平台
 * （图形 / 帧 / 时钟 / 生命周期 / 存储 / 文件 / 网络 / 输入 / 音频）。所有平台
 * 调用只经过构造时注入的 `AndroidWebViewRuntime`；不读取宿主全局对象，不依赖
 * DOM / Node / 第三方库，不依赖图形 / 引擎 / 渠道 / 平台服务。
 *
 * 图形上下文按调用方传入的 `preferred` 提供原生 raw 上下文；WebGPU 优先 /
 * WebGL2 降级的顺序由上层按 ADR-0011 与能力探测决定，适配器不自动降级。
 *
 * 证据等级：等级 1（fake runtime 单测）；未在 Android 真机 / Android SDK 构建验证。
 */

import { EngineError } from '@ventogame/core';

import type { Platform, PlatformCapabilities, PlatformInfo, ScreenInfo } from '@ventogame/platform';

import { AndroidWebViewAudioPlatform } from './audio';
import { AndroidWebViewFilePlatform } from './fs';
import { AndroidWebViewClock, AndroidWebViewFramePlatform } from './frame';
import {
  AndroidWebViewGraphicsPlatform,
  resolveAndroidWebViewScreenInfo,
} from './graphics';
import { AndroidWebViewInputPlatform } from './input';
import {
  describeValue,
  invalidArgument,
  isRecord,
  validateOptionalPositiveInteger,
  validateRuntime,
  wrapRuntimeError,
} from './internal';
import { AndroidWebViewLifecyclePlatform } from './lifecycle';
import { AndroidWebViewNetworkPlatform } from './network';
import { AndroidWebViewStoragePlatform } from './storage';

import type { AndroidWebViewPlatformOptions, AndroidWebViewRuntime } from './runtime';

interface ResolvedAndroidWebViewPlatformOptions {
  readonly maxConcurrentVoices: number | undefined;
}

function resolveOptions(options: unknown): ResolvedAndroidWebViewPlatformOptions {
  if (options === undefined) return { maxConcurrentVoices: undefined };
  if (!isRecord(options)) {
    throw invalidArgument(
      'android webview platform options must be an object when provided',
      { path: 'options', received: describeValue(options) },
      '传入 AndroidWebViewPlatformOptions（可省略），不要传 null / 数组 / 原始值',
    );
  }
  const maxConcurrentVoices = validateOptionalPositiveInteger(
    options.maxConcurrentVoices,
    'options.maxConcurrentVoices',
  );
  return { maxConcurrentVoices };
}

export class AndroidWebViewPlatform implements Platform {
  readonly type = 'android-webview' as const;
  readonly info: PlatformInfo = { name: 'android-webview', headless: false };
  readonly capabilities: PlatformCapabilities;

  readonly graphics: AndroidWebViewGraphicsPlatform;
  readonly frame: AndroidWebViewFramePlatform;
  readonly clock: AndroidWebViewClock;
  readonly lifecycle: AndroidWebViewLifecyclePlatform;
  readonly storage: AndroidWebViewStoragePlatform;
  readonly fs: AndroidWebViewFilePlatform;
  readonly net: AndroidWebViewNetworkPlatform;
  readonly audio: AndroidWebViewAudioPlatform;
  readonly input: AndroidWebViewInputPlatform;

  private disposedFlag = false;

  constructor(runtime: AndroidWebViewRuntime, options?: AndroidWebViewPlatformOptions) {
    validateRuntime(runtime);
    const resolved = resolveOptions(options);
    const page = runtime.page ?? null;

    const getScreenInfo = (): ScreenInfo => resolveAndroidWebViewScreenInfo(runtime);

    this.clock = new AndroidWebViewClock(runtime);
    this.graphics = new AndroidWebViewGraphicsPlatform({ runtime, getScreenInfo });
    this.frame = new AndroidWebViewFramePlatform(runtime, this.clock);
    this.lifecycle = new AndroidWebViewLifecyclePlatform(runtime, () => this.graphics.getScreenInfo());
    this.storage = new AndroidWebViewStoragePlatform(runtime);
    this.fs = new AndroidWebViewFilePlatform(runtime);
    this.net = new AndroidWebViewNetworkPlatform(runtime);
    this.audio = new AndroidWebViewAudioPlatform(runtime, resolved.maxConcurrentVoices);
    this.input = new AndroidWebViewInputPlatform(
      runtime,
      () => this.graphics.peekScreenCanvas(),
      () => this.graphics.getScreenInfo(),
    );

    this.capabilities = Object.freeze({
      packageFiles: this.fs.packageFilesAvailable,
      userFileSystem: this.fs.userFileSystemAvailable,
      persistentStorage: this.storage.available,
      network: this.net.available,
      subpackages: false,
      worker: page !== null && typeof page.createWorker === 'function',
      accurateProcessMemory: false,
      accurateGpuMemory: false,
    });
  }

  get disposed(): boolean {
    return this.disposedFlag;
  }

  /**
   * 幂等释放：取消待处理帧、注销生命周期 / 输入监听、释放音频播放器并关闭共享
   * 音频上下文。不销毁上层拥有的 WebGL2 / WebGPU 资源与上下文（由渲染层显式释放）。
   */
  dispose(): void {
    if (this.disposedFlag) return;
    this.disposedFlag = true;
    const errors: EngineError[] = [];
    const run = (label: string, fn: () => void): void => {
      try {
        fn();
      } catch (err) {
        errors.push(err instanceof EngineError ? err : wrapRuntimeError(label, err));
      }
    };
    run('frame dispose', () => this.frame.dispose());
    run('lifecycle dispose', () => this.lifecycle.dispose());
    run('input dispose', () => this.input.dispose());
    run('audio dispose', () => this.audio.dispose());
    if (errors.length > 0) throw errors[0];
  }
}

/** 创建 Android WebView 平台适配器（注入式运行时边界）。 */
export function createAndroidWebViewPlatform(
  runtime: AndroidWebViewRuntime,
  options?: AndroidWebViewPlatformOptions,
): AndroidWebViewPlatform {
  return new AndroidWebViewPlatform(runtime, options);
}
