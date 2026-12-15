/**
 * 违规脚本夹具：四类违规各一处（平台专有 API / 动态代码 / 直接读写项目文件）。
 *
 * `require(` 与 `module.exports` 在夹具文件里不便通过类型检查，改由测试里的内联源码覆盖。
 */

import { readFileSync } from 'node:fs';

declare const wx: { getStorageSync(key: string): unknown };

export function loadProjectFile(path: string): string {
  return readFileSync(path, 'utf8');
}

export function readStorage(): unknown {
  return wx.getStorageSync('token');
}

export function dynamic(): unknown {
  return eval('1 + 1');
}

export function build(): unknown {
  return new Function('return 1');
}
