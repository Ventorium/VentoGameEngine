/**
 * `@ventogame/platform-wechat` 静态边界与纪律检查：
 * - 包依赖只允许 `@ventogame/core` + `@ventogame/platform`，无 dev / peer / 第三方依赖；
 * - tsconfig 不引入 DOM lib，仅包含 src；
 * - 源码只允许相对导入（本包内）与 `@ventogame/core` / `@ventogame/platform`；
 * - 源码不访问 `wx` / `tt` / 宿主全局（window / document / navigator / globalThis），
 *   不使用 Node 内置、计时器、Date、随机数、网络 / 存储全局、TextEncoder / TextDecoder；
 * - 裸 requestAnimationFrame 调用不允许（必须通过注入的 runtime 或 Canvas 实例）；
 * - README 记录平台事实来源、核验日期、证据等级、WebGL2 默认 / WebGPU 实验开关、
 *   错误映射、dispose 与已知限制 / 后续事项。
 */

import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_DIR = fileURLToPath(new URL('../', import.meta.url));
const PACKAGE_DIR = join(REPO_DIR, 'packages/platform-wechat');
const SRC_DIR = join(PACKAGE_DIR, 'src');

function listTsFiles(dir: string): string[] {
  const output: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      output.push(...listTsFiles(full));
    } else if (entry.endsWith('.ts')) {
      output.push(full);
    }
  }
  return output.sort();
}

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function importedSpecifiers(source: string): string[] {
  const specifiers: string[] = [];
  const fromPattern = /\bfrom\s+['"]([^'"]+)['"]/g;
  const sideEffectPattern = /\bimport\s+['"]([^'"]+)['"]/g;
  for (const pattern of [fromPattern, sideEffectPattern]) {
    for (const match of source.matchAll(pattern)) {
      const specifier = match[1];
      if (specifier !== undefined) specifiers.push(specifier);
    }
  }
  return specifiers;
}

const sourceFiles = listTsFiles(SRC_DIR);
const relSourceFiles = sourceFiles.map((file) => relative(SRC_DIR, file).split(sep).join('/'));
const readme = readFileSync(join(PACKAGE_DIR, 'README.md'), 'utf8');

describe('包边界：依赖与配置', () => {
  test('package.json 只依赖 @ventogame/core + @ventogame/platform，无 dev / peer / 第三方依赖', () => {
    const pkg = JSON.parse(readFileSync(join(PACKAGE_DIR, 'package.json'), 'utf8')) as Record<
      string,
      unknown
    >;
    expect(pkg['name']).toBe('@ventogame/platform-wechat');
    expect(pkg['private']).toBe(true);
    expect(pkg['type']).toBe('module');
    expect(pkg['main']).toBe('./src/index.ts');
    expect(pkg['module']).toBe('./src/index.ts');
    expect(pkg['types']).toBe('./src/index.ts');
    expect(pkg['exports']).toEqual({ '.': './src/index.ts' });
    expect(pkg['dependencies']).toEqual({
      '@ventogame/core': 'workspace:*',
      '@ventogame/platform': 'workspace:*',
    });
    for (const field of ['devDependencies', 'peerDependencies', 'optionalDependencies']) {
      expect(pkg[field]).toBeUndefined();
    }
  });

  test('tsconfig 继承基础配置、无 DOM lib、仅包含 src', () => {
    const raw = readFileSync(join(PACKAGE_DIR, 'tsconfig.json'), 'utf8');
    const tsconfig = JSON.parse(raw) as {
      extends?: string;
      compilerOptions?: Record<string, unknown>;
      include?: string[];
    };
    expect(tsconfig.extends).toBe('../../tsconfig.base.json');
    expect(tsconfig.include).toEqual(['src/**/*.ts']);
    const lib = tsconfig.compilerOptions?.['lib'];
    if (Array.isArray(lib)) {
      expect(lib.some((item) => String(item).toLowerCase().includes('dom'))).toBe(false);
    }
    expect(raw.toLowerCase()).not.toContain('"dom"');
    const paths = tsconfig.compilerOptions?.['paths'] as Record<string, string[]> | undefined;
    expect(paths?.['@ventogame/core']).toEqual(['../core/src/index.ts']);
    expect(paths?.['@ventogame/platform']).toEqual(['../platform/src/index.ts']);
  });

  test('源码文件集合固定，不包含测试 / 构建产物 / 额外模块', () => {
    expect(relSourceFiles).toEqual([
      'audio.ts',
      'frame.ts',
      'fs.ts',
      'graphics.ts',
      'index.ts',
      'input.ts',
      'internal.ts',
      'lifecycle.ts',
      'network.ts',
      'platform.ts',
      'runtime.ts',
      'storage.ts',
    ]);
  });
});

describe('包边界：导入与全局访问', () => {
  test('源码只导入本包相对模块 + @ventogame/core / @ventogame/platform', () => {
    const allowedBare = new Set(['@ventogame/core', '@ventogame/platform']);
    for (const file of sourceFiles) {
      const rel = relative(SRC_DIR, file).split(sep).join('/');
      const code = stripComments(readFileSync(file, 'utf8'));
      for (const specifier of importedSpecifiers(code)) {
        if (specifier.startsWith('./')) {
          expect(specifier.includes('..'), `${rel} 不得跨目录相对导入：${specifier}`).toBe(false);
          expect(specifier.endsWith('.ts'), `${rel} 相对导入不带扩展名：${specifier}`).toBe(false);
          continue;
        }
        expect(allowedBare.has(specifier), `${rel} 出现未允许导入：${specifier}`).toBe(true);
      }
    }
    for (const file of sourceFiles) {
      const code = stripComments(readFileSync(file, 'utf8'));
      expect(code.includes('bun:test')).toBe(false);
      expect(code.includes('node:')).toBe(false);
      expect(code.includes('@ventogame/graphics')).toBe(false);
      expect(code.includes('@ventogame/engine')).toBe(false);
      expect(code.includes('@ventogame/rpg')).toBe(false);
      expect(code.includes('@ventogame/channel')).toBe(false);
      expect(code.includes('@ventogame/platform-services')).toBe(false);
    }
  });

  test('源码无 wx / tt 全局访问、无宿主 DOM / Node 全局、无 Date / 计时器 / 随机数', () => {
    const forbidden: Array<[string, RegExp]> = [
      ['wx 访问', /\bwx\b/],
      ['wx 属性', /\bwx\s*[.[]/],
      ['tt 访问', /\btt\b/],
      ['tt 属性', /\btt\s*[.[]/],
      ['window', /\bwindow\b/],
      ['document', /\bdocument\b/],
      ['navigator', /\bnavigator\b/],
      ['globalThis', /\bglobalThis\b/],
      ['GameGlobal', /\bGameGlobal\b/],
      ['Date', /\bDate\b/],
      ['Math.random', /\bMath\.random\b/],
      ['setTimeout', /\bsetTimeout\b/],
      ['setInterval', /\bsetInterval\b/],
      ['setImmediate', /\bsetImmediate\b/],
      ['process', /\bprocess\b/],
      ['require', /\brequire\s*\(/],
      ['Buffer', /\bBuffer\b/],
      ['console', /\bconsole\b/],
      ['fetch(', /\bfetch\s*\(/],
      ['XMLHttpRequest', /\bXMLHttpRequest\b/],
      ['WebSocket', /\bWebSocket\b/],
      ['localStorage', /\blocalStorage\b/],
      ['sessionStorage', /\bsessionStorage\b/],
      ['performance.now', /\bperformance\.now\b/],
      ['crypto.randomUUID', /\bcrypto\.randomUUID\b/],
      ['TextEncoder', /\bTextEncoder\b/],
      ['TextDecoder', /\bTextDecoder\b/],
      ['wxfile 协议硬编码', /wxfile:\/\//],
    ];
    for (const file of sourceFiles) {
      const rel = relative(SRC_DIR, file).split(sep).join('/');
      // 包括注释与字符串在内都做检查，避免任何形式的宿主耦合。
      const raw = readFileSync(file, 'utf8');
      for (const [label, pattern] of forbidden) {
        expect(pattern.test(raw), `${rel} 出现禁止内容：${label}`).toBe(false);
      }
    }
  });

  test('帧调度只通过注入 runtime / Canvas 实例，不裸调用全局 requestAnimationFrame', () => {
    for (const file of sourceFiles) {
      const rel = relative(SRC_DIR, file).split(sep).join('/');
      const code = stripComments(readFileSync(file, 'utf8'));
      // 裸调用（前面不是 `.` 或标识符字符）不允许；属性访问 / 类型字段声明允许。
      expect(/(^|[^.\w])requestAnimationFrame\s*\(/.test(code), `${rel} 裸调用 requestAnimationFrame`).toBe(
        false,
      );
      expect(/(^|[^.\w])cancelAnimationFrame\s*\(/.test(code), `${rel} 裸调用 cancelAnimationFrame`).toBe(
        false,
      );
    }
  });
});

describe('README 事实与交付检查', () => {
  test('记录事实来源、核验日期、证据等级与未真机验证声明', () => {
    for (const required of [
      'docs/vendor/wechat-minigame',
      '2026-12-15',
      '2026-12-16',
      'docs/platform/wechat-minigame.md',
      '证据等级：等级 1',
      'fake runtime',
      '未在微信开发者工具 / 真机验证',
      '模拟器 / fake 通过 ≠ 真机通过',
    ]) {
      expect(readme.includes(required), `README 缺少：${required}`).toBe(true);
    }
  });

  test('记录注入边界、WebGL2 默认与 WebGPU 实验开关语义', () => {
    for (const required of [
      'WeChatRuntime',
      'enableExperimentalWebGPU',
      '默认关闭',
      '第一阶段默认',
      'WebGL2',
      'WebGPU',
      'probeGPU',
      'createGraphicsContext',
      'configure',
      'getPreferredCanvasFormat',
      '不自动降级',
      '同一 Canvas 互斥',
      '重建 Canvas',
      'wx.getGPU',
      'wx.createCanvas',
      'unwrapWeChatCanvas',
      'safeArea',
      'getWindowInfo',
      'getSystemInfoSync',
    ]) {
      expect(readme.includes(required), `README 缺少：${required}`).toBe(true);
    }
  });

  test('记录能力事实、错误映射、dispose、已知限制与后续事项', () => {
    for (const required of [
      'CAPABILITY_UNAVAILABLE',
      'INVALID_ARGUMENT',
      'INVALID_STATE',
      'NOT_FOUND',
      'OUT_OF_MEMORY',
      'INTERNAL',
      'USER_DATA_PATH',
      '200MB',
      '200MiB',
      'maxConcurrentVoices',
      'userFileQuotaBytes',
      'createInnerAudioContext',
      'createWebAudioContext',
      'loadSubpackage',
      'preDownloadPackage',
      'onMemoryWarning',
      'onAudioInterruptionEnd',
      'dispose',
      '已知限制',
      '待真机验证',
      '根 `tsconfig.json`',
      'preDownloadPackage',
      '不硬编码',
    ]) {
      expect(readme.includes(required), `README 缺少：${required}`).toBe(true);
    }
    // 错误码映射表必须覆盖全部 core 错误码出现（UNKNOWN_COMPONENT / DUPLICATE_ID / SCHEMA_VIOLATION 不属于本适配器场景，不强制）。
    expect(readme).toContain('Node');
  });
});
