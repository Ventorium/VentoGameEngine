/**
 * `@ventogame/platform-wechat` 平台适配器入口。
 *
 * 组合注入式运行时边界与各子平台（图形 / 帧 / 生命周期 / 存储 / 文件 / 网络 /
 * 输入 / 音频）。所有平台 API 调用只经过构造时注入的 `WeChatRuntime`；不读取
 * 宿主全局对象，不依赖 DOM / Node / 第三方库，不依赖图形 / 引擎 / 渠道 / 平台服务。
 *
 * 证据等级：等级 1（fake runtime 单测）；未在微信开发者工具 / 真机验证。
 */

import { EngineError } from '@ventogame/core';

import type {
  Platform,
  PlatformCapabilities,
  PlatformInfo,
} from '@ventogame/platform';

import { WeChatAudioPlatform } from './audio';
import { WeChatFilePlatform } from './fs';
import { WeChatFramePlatform, WeChatClock } from './frame';
import { WeChatGraphicsPlatform } from './graphics';
import { WeChatInputPlatform } from './input';
import {
  describeValue,
  invalidArgument,
  isRecord,
  validateRuntime,
  wrapRuntimeError,
} from './internal';
import { WeChatLifecyclePlatform } from './lifecycle';
import { WeChatNetworkPlatform } from './network';
import { WeChatStoragePlatform } from './storage';

import type { WeChatPlatformOptions, WeChatRuntime } from './runtime';

interface ResolvedWeChatPlatformOptions {
  readonly enableExperimentalWebGPU: boolean;
  readonly maxConcurrentVoices: number | undefined;
  readonly userFileQuotaBytes: number | undefined;
}

function resolveOptions(options: unknown): ResolvedWeChatPlatformOptions {
  if (options === undefined) {
    return {
      enableExperimentalWebGPU: false,
      maxConcurrentVoices: undefined,
      userFileQuotaBytes: undefined,
    };
  }
  if (!isRecord(options)) {
    throw invalidArgument(
      'wechat platform options must be an object when provided',
      { path: 'options', received: describeValue(options) },
      '传入 WeChatPlatformOptions（可省略），不要传 null / 数组 / 原始值',
    );
  }

  const rawWebGPU = options.enableExperimentalWebGPU;
  if (rawWebGPU !== undefined && typeof rawWebGPU !== 'boolean') {
    throw invalidArgument(
      'options.enableExperimentalWebGPU must be a boolean',
      { path: 'options.enableExperimentalWebGPU', enableExperimentalWebGPU: describeValue(rawWebGPU) },
      '省略（默认 false）或传 true 显式启用 WebGPU 实验路径',
    );
  }

  const rawVoices = options.maxConcurrentVoices;
  if (
    rawVoices !== undefined &&
    (typeof rawVoices !== 'number' || !Number.isSafeInteger(rawVoices) || rawVoices < 1)
  ) {
    throw invalidArgument(
      'options.maxConcurrentVoices must be a positive integer',
      { path: 'options.maxConcurrentVoices', maxConcurrentVoices: rawVoices },
      '省略以在缓冲播放可用时使用默认值 10，或传入 >= 1 的安全整数',
    );
  }

  const rawQuota = options.userFileQuotaBytes;
  if (
    rawQuota !== undefined &&
    (typeof rawQuota !== 'number' || !Number.isSafeInteger(rawQuota) || rawQuota < 1)
  ) {
    throw invalidArgument(
      'options.userFileQuotaBytes must be a positive safe integer',
      { path: 'options.userFileQuotaBytes', userFileQuotaBytes: rawQuota },
      '省略使用镜像文档默认 200MB，或传入实际可用配额字节数',
    );
  }

  return {
    enableExperimentalWebGPU: rawWebGPU === true,
    maxConcurrentVoices: rawVoices,
    userFileQuotaBytes: rawQuota,
  };
}

export class WeChatPlatform implements Platform {
  readonly type = 'wechat' as const;
  readonly info: PlatformInfo = { name: 'wechat', headless: false };
  readonly capabilities: PlatformCapabilities;

  readonly graphics: WeChatGraphicsPlatform;
  readonly frame: WeChatFramePlatform;
  readonly clock: WeChatClock;
  readonly lifecycle: WeChatLifecyclePlatform;
  readonly storage: WeChatStoragePlatform;
  readonly fs: WeChatFilePlatform;
  readonly net: WeChatNetworkPlatform;
  readonly audio: WeChatAudioPlatform;
  readonly input: WeChatInputPlatform;

  private disposedFlag = false;

  constructor(runtime: WeChatRuntime, options?: WeChatPlatformOptions) {
    validateRuntime(runtime);
    const resolved = resolveOptions(options);

    this.clock = new WeChatClock(runtime);
    this.graphics = new WeChatGraphicsPlatform({
      runtime,
      enableExperimentalWebGPU: resolved.enableExperimentalWebGPU,
    });
    this.frame = new WeChatFramePlatform(runtime, this.clock, () =>
      this.graphics.getScreenCanvas(),
    );
    this.lifecycle = new WeChatLifecyclePlatform(runtime, () => this.graphics.getScreenInfo());
    this.storage = new WeChatStoragePlatform(runtime);
    this.fs = new WeChatFilePlatform(runtime, resolved.userFileQuotaBytes);
    this.net = new WeChatNetworkPlatform(runtime);
    this.audio = new WeChatAudioPlatform(runtime, resolved.maxConcurrentVoices);
    this.input = new WeChatInputPlatform(
      runtime,
      () => this.graphics.peekScreenCanvas(),
      () => this.graphics.getScreenInfo(),
    );

    this.capabilities = Object.freeze({
      packageFiles: this.fs.packageFilesAvailable,
      userFileSystem: this.fs.userFileSystemAvailable,
      persistentStorage:
        typeof runtime.getStorageSync === 'function' &&
        typeof runtime.setStorageSync === 'function' &&
        typeof runtime.removeStorageSync === 'function',
      network: typeof runtime.request === 'function',
      subpackages: typeof runtime.loadSubpackage === 'function',
      worker: typeof runtime.createWorker === 'function',
      accurateProcessMemory: false,
      accurateGpuMemory: false,
    });
  }

  get disposed(): boolean {
    return this.disposedFlag;
  }

  /**
   * 幂等释放：取消待处理帧、注销生命周期 / 输入监听、销毁音频播放器并关闭共享
   * WebAudioContext。不销毁上层拥有的 WebGL2 / WebGPU 资源（由渲染层显式释放）。
   */
  dispose(): void {
    if (this.disposedFlag) return;
    this.disposedFlag = true;
    const errors: EngineError[] = [];
    const run = (label: string, fn: () => void): void => {
      try {
        fn();
      } catch (err) {
        errors.push(
          err instanceof EngineError ? err : wrapRuntimeError(label, err),
        );
      }
    };
    run('frame dispose', () => this.frame.dispose());
    run('lifecycle dispose', () => this.lifecycle.dispose());
    run('input dispose', () => this.input.dispose());
    run('audio dispose', () => this.audio.dispose());
    if (errors.length > 0) throw errors[0];
  }
}

/** 创建微信小游戏平台适配器（注入式运行时边界）。 */
export function createWeChatPlatform(
  runtime: WeChatRuntime,
  options?: WeChatPlatformOptions,
): WeChatPlatform {
  return new WeChatPlatform(runtime, options);
}
