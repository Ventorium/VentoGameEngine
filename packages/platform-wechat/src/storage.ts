/**
 * WeChat 存储实现（StoragePlatform）。
 *
 * 映射镜像核实的同步存储 API：
 * - `getStorageSync` / `setStorageSync` / `removeStorageSync`
 * - `getStorageInfoSync`（keys）
 * - `clearStorageSync`（额外 clear 方法）
 *
 * 语义与 Headless `MemoryStorage` 与浏览器存储语义对齐：
 * - 适配器把值 `JSON.stringify` 后写入微信存储（字符串命名空间），读取时 `JSON.parse`；
 * - `undefined` / 不可序列化值：`undefined` 等同删除；不可序列化抛 `INVALID_ARGUMENT`；
 * - 微信 `getStorageSync` 对不存在的 key 返回空字符串 `''`，适配器映射为 `undefined`
 *   （由于值以 JSON 字符串保存，合法空字符串的存储内容是 `'""'`，不会与缺失混淆）。
 */

import { EngineError } from '@ventogame/core';

import type { StoragePlatform } from '@ventogame/platform';

import {
  capabilityUnavailable,
  errorMessage,
  invalidArgument,
  isRecord,
  wrapRuntimeError,
} from './internal';

import type { WeChatRuntime } from './runtime';

export class WeChatStoragePlatform implements StoragePlatform {
  constructor(private readonly runtime: WeChatRuntime) {}

  async get(key: string): Promise<unknown> {
    this.requireStorage('get', this.runtime.getStorageSync, this.runtime.setStorageSync, this.runtime.removeStorageSync);
    this.validateKey(key);
    const getStorageSync = this.runtime.getStorageSync;
    if (typeof getStorageSync !== 'function') {
      throw this.unavailable('get');
    }

    let raw: unknown;
    try {
      raw = getStorageSync.call(this.runtime, key);
    } catch (err) {
      throw wrapRuntimeError('getStorageSync', err, { key });
    }

    if (raw === undefined || raw === null || raw === '') return undefined;
    if (typeof raw !== 'string') return raw;
    try {
      return JSON.parse(raw) as unknown;
    } catch (err) {
      throw new EngineError('INTERNAL', `stored value for key "${key}" is not valid JSON`, {
        cause: err,
        details: { key },
        hint: '微信存储中的该 key 可能由非本适配器写入；检查存储命名空间或清理该 key 后重试',
      });
    }
  }

  async set(key: string, value: unknown): Promise<void> {
    this.requireStorage('set', this.runtime.setStorageSync, this.runtime.removeStorageSync, this.runtime.getStorageSync);
    this.validateKey(key);
    const setStorageSync = this.runtime.setStorageSync;
    const removeStorageSync = this.runtime.removeStorageSync;
    if (typeof setStorageSync !== 'function' || typeof removeStorageSync !== 'function') {
      throw this.unavailable('set');
    }

    let raw: string | undefined;
    try {
      raw = JSON.stringify(value);
    } catch (err) {
      throw new EngineError(
        'INVALID_ARGUMENT',
        `storage value for key "${key}" is not JSON-serializable: ${errorMessage(err)}`,
        {
          cause: err,
          details: { key },
          hint: '仅支持 JSON 可序列化值（与 MemoryStorage 语义一致）',
        },
      );
    }

    try {
      if (raw === undefined) {
        removeStorageSync.call(this.runtime, key);
        return;
      }
      setStorageSync.call(this.runtime, key, raw);
    } catch (err) {
      throw wrapRuntimeError(raw === undefined ? 'removeStorageSync' : 'setStorageSync', err, { key });
    }
  }

  async remove(key: string): Promise<void> {
    this.requireStorage('remove', this.runtime.removeStorageSync, this.runtime.getStorageSync, this.runtime.setStorageSync);
    this.validateKey(key);
    const removeStorageSync = this.runtime.removeStorageSync;
    if (typeof removeStorageSync !== 'function') {
      throw this.unavailable('remove');
    }
    try {
      removeStorageSync.call(this.runtime, key);
    } catch (err) {
      throw wrapRuntimeError('removeStorageSync', err, { key });
    }
  }

  async keys(): Promise<string[]> {
    this.requireStorage('keys', this.runtime.getStorageSync, this.runtime.setStorageSync, this.runtime.removeStorageSync);
    const getStorageInfoSync = this.runtime.getStorageInfoSync;
    if (typeof getStorageInfoSync !== 'function') {
      throw capabilityUnavailable(
        'storage.keys',
        'wechat runtime does not provide getStorageInfoSync',
        '注入提供 getStorageInfoSync 的 WeChatRuntime（真实接入映射 getStorageInfoSync）',
      );
    }

    let info: unknown;
    try {
      info = getStorageInfoSync.call(this.runtime);
    } catch (err) {
      throw wrapRuntimeError('getStorageInfoSync', err);
    }
    if (!isRecord(info) || !Array.isArray(info.keys)) {
      throw new EngineError('INTERNAL', 'wechat runtime.getStorageInfoSync() did not return a keys array', {
        details: { received: typeof info },
        hint: 'getStorageInfoSync 应返回 { keys: string[], currentSize?, limitSize? }',
      });
    }
    const result: string[] = [];
    for (const key of info.keys) {
      if (typeof key === 'string') result.push(key);
    }
    return result;
  }

  /** 平台扩展（不在 StoragePlatform 接口内）：清空微信存储（`clearStorageSync`）。 */
  async clear(): Promise<void> {
    this.requireStorage('clear', this.runtime.getStorageSync, this.runtime.setStorageSync, this.runtime.removeStorageSync);
    const clearStorageSync = this.runtime.clearStorageSync;
    if (typeof clearStorageSync !== 'function') {
      throw capabilityUnavailable(
        'storage.clear',
        'wechat runtime does not provide clearStorageSync',
        '注入提供 clearStorageSync 的 WeChatRuntime（真实接入映射 clearStorageSync）',
      );
    }
    try {
      clearStorageSync.call(this.runtime);
    } catch (err) {
      throw wrapRuntimeError('clearStorageSync', err);
    }
  }

  private requireStorage(operation: string, ...methods: readonly unknown[]): void {
    for (const method of methods) {
      if (typeof method !== 'function') {
        throw this.unavailable(operation);
      }
    }
  }

  private unavailable(operation: string): EngineError {
    return capabilityUnavailable(
      'storage',
      `wechat runtime does not provide storage capability for ${operation}`,
      '注入提供 getStorageSync / setStorageSync / removeStorageSync 的 WeChatRuntime（真实接入映射微信同步存储 API）',
    );
  }

  private validateKey(key: unknown): asserts key is string {
    if (typeof key !== 'string' || key.length === 0) {
      throw invalidArgument('storage key must be a non-empty string', {
        path: 'key',
        received: typeof key,
      });
    }
  }
}
