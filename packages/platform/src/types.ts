/**
 * 平台适配层接口。
 *
 * 原则（`docs/architecture/02-platform-adapter.md` §1）：
 * - 不把 DOM 当作平台通用能力（小游戏没有 DOM/BOM）。
 * - 不为了接口统一而伪造平台不具备的能力，缺失用 Capability 表达。
 * - 输入、音频、文件、网络、图形上下文分别抽象。
 * - 本层只管运行时基础设施；商业化能力属于 Platform Services。
 *
 * **当前切片范围**：帧调度 / 时钟 / 生命周期 / 存储 / 文件 / 网络。
 * 图形、音频、输入的接口在 P1（渲染）与 P2 引入——它们的形状取决于
 * Renderer API 与资源管理器的最终形态，先定义会产生返工。
 */

import type { Clock, Unsubscribe } from '@ventogame/core';

export type PlatformType = 'browser' | 'android-webview' | 'wechat' | 'douyin' | 'headless';

export interface ScreenInfo {
  readonly width: number;
  readonly height: number;
  readonly dpr: number;
  readonly orientation: 'portrait' | 'landscape';
  /** 安全区内边距（刘海 / 圆角 / 手势条），单位为逻辑像素。 */
  readonly safeArea: { readonly top: number; readonly right: number; readonly bottom: number; readonly left: number };
}

export interface PlatformInfo {
  readonly name: string;
  /** 是否为无显示、无 GPU 的模拟环境。 */
  readonly headless: boolean;
}

/**
 * 运行时基础设施能力。
 *
 * 规则：Capability 为 `false` 时调用对应能力必须返回 `CAPABILITY_UNAVAILABLE`，
 * **不得静默降级，也不得提供假实现**。
 */
export interface PlatformCapabilities {
  /** 能否读取代码包内文件。 */
  readonly packageFiles: boolean;
  /** 能否读写本地用户文件。 */
  readonly userFileSystem: boolean;
  /** 存储是否跨会话持久。Headless 为 false。 */
  readonly persistentStorage: boolean;
  readonly network: boolean;
  readonly subpackages: boolean;
  readonly worker: boolean;
  /** 是否能提供准确的进程内存数据（几乎所有平台都为 false）。 */
  readonly accurateProcessMemory: boolean;
  readonly accurateGpuMemory: boolean;
}

export interface FramePlatform {
  /** 请求下一帧。回调参数为平台时间戳（毫秒）。 */
  requestFrame(callback: (timeMs: number) => void): number;
  cancelFrame(id: number): void;
  /** 可选：锁帧（微信 `wx.setPreferredFramesPerSecond`）。 */
  setPreferredFPS?(fps: number): void;
}

export type MemoryWarningLevel = 'moderate' | 'critical';

export interface LifecyclePlatform {
  onShow(callback: () => void): Unsubscribe;
  onHide(callback: () => void): Unsubscribe;
  onResize(callback: (info: ScreenInfo) => void): Unsubscribe;
  onMemoryWarning?(callback: (level: MemoryWarningLevel) => void): Unsubscribe;
}

export interface StoragePlatform {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  remove(key: string): Promise<void>;
  keys(): Promise<string[]>;
}

export type FileScope = 'package' | 'user';

export interface FilePlatform {
  /** 代码包内文件：只读。 */
  readPackageFile(path: string): Promise<ArrayBuffer>;
  /** 本地用户文件：可读写。 */
  readUserFile(path: string): Promise<ArrayBuffer>;
  writeUserFile(path: string, data: ArrayBuffer): Promise<void>;
  removeUserFile(path: string): Promise<void>;
  /** 判断文件是否存在。默认查用户文件空间。 */
  exists(path: string, scope?: FileScope): Promise<boolean>;
  /** 用户文件根目录。禁止硬编码平台路径协议，一律用它拼接。 */
  readonly userDataPath: string;
  /** 存储配额（字节）与已用估算。 */
  getQuota(): Promise<{ total: number; used: number }>;
}

export interface RequestOptions {
  readonly url: string;
  readonly method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: ArrayBuffer | string;
  readonly timeoutMs?: number;
}

export interface ResponseLike {
  readonly status: number;
  readonly ok: boolean;
  readonly headers: Readonly<Record<string, string>>;
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
  json(): Promise<unknown>;
}

export interface Progress {
  readonly loaded: number;
  readonly total: number;
}

export interface NetworkPlatform {
  request(options: RequestOptions): Promise<ResponseLike>;
  /** 分包下载（小游戏）。Web / Headless 返回 `CAPABILITY_UNAVAILABLE`。 */
  loadPackage?(name: string, onProgress?: (p: Progress) => void): Promise<void>;
  /** 分包预下载（仅下载不执行）。 */
  preDownloadPackage?(name: string, onProgress?: (p: Progress) => void): Promise<void>;
}

export interface Platform {
  readonly type: PlatformType;
  readonly info: PlatformInfo;
  readonly capabilities: PlatformCapabilities;

  readonly frame: FramePlatform;
  readonly clock: Clock;
  readonly lifecycle: LifecyclePlatform;
  readonly storage: StoragePlatform;
  readonly fs: FilePlatform;
  readonly net: NetworkPlatform;
}
