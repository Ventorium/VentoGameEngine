/**
 * `@ventogame/platform-android-webview` 静态边界与纪律检查：
 * - 包依赖只允许 `@ventogame/core` + `@ventogame/platform`，无 dev / peer / 第三方依赖；
 * - tsconfig 不引入 DOM lib，仅包含 src，路径映射指向 core / platform；
 * - 源码文件集合固定，只导入本包相对模块与 core / platform；
 * - 源码不访问宿主 DOM / Node 全局、渠道名、`fetch`、`Date`、计时器、随机数、
 *   TextEncoder / TextDecoder、DOM 图形类型，且不出现 `any`；
 * - 裸 `requestAnimationFrame` / `cancelAnimationFrame` 调用不允许；
 * - README 记录事实来源、核验日期、证据等级、注入边界、WebGPU/WebGL2 顺序、
 *   能力表、错误映射、dispose、未构建 / 未真机声明与后续待办。
 */

import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_DIR = fileURLToPath(new URL('../', import.meta.url));
const PACKAGE_DIR = join(REPO_DIR, 'packages/platform-android-webview');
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
    expect(pkg['name']).toBe('@ventogame/platform-android-webview');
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

  test('index 导出平台类、工厂、映射函数与默认常量', () => {
    const indexSource = readFileSync(join(SRC_DIR, 'index.ts'), 'utf8');
    for (const exported of [
      'AndroidWebViewPlatform',
      'createAndroidWebViewPlatform',
      'AndroidWebViewGraphicsPlatform',
      'AndroidWebViewFramePlatform',
      'AndroidWebViewLifecyclePlatform',
      'AndroidWebViewStoragePlatform',
      'AndroidWebViewFilePlatform',
      'AndroidWebViewNetworkPlatform',
      'AndroidWebViewInputPlatform',
      'AndroidWebViewAudioPlatform',
      'mapAndroidWebViewScreenInfo',
      'resolveAndroidWebViewScreenInfo',
      'mapAndroidWebViewMemoryWarningLevel',
      'DEFAULT_ANDROID_WEBVIEW_MAX_CONCURRENT_VOICES',
    ]) {
      expect(indexSource.includes(exported), `index.ts 缺少导出：${exported}`).toBe(true);
    }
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

  test('源码无宿主 DOM / 浏览器 / Node 全局、渠道名、网络 / 存储全局、Date / 计时器 / 随机数', () => {
    const forbidden: Array<[string, RegExp]> = [
      ['window', /\bwindow\b/i],
      ['document', /\bdocument\b/i],
      ['navigator', /\bnavigator\b/i],
      ['globalThis', /\bglobalThis\b/i],
      ['localStorage', /\blocalStorage\b/i],
      ['sessionStorage', /\bsessionStorage\b/i],
      ['fetch', /fetch/i],
      ['wx 访问', /\bwx\b/i],
      ['tt 访问', /\btt\b/i],
      ['wechat 渠道名', /wechat/i],
      ['douyin 渠道名', /douyin/i],
      ['Date', /\bDate\b/],
      ['performance', /\bperformance\b/i],
      ['setTimeout', /\bsetTimeout\b/],
      ['setInterval', /\bsetInterval\b/],
      ['setImmediate', /\bsetImmediate\b/],
      ['queueMicrotask', /\bqueueMicrotask\b/],
      ['Math.random', /\bMath\.random\b/],
      ['crypto.randomUUID', /\bcrypto\.randomUUID\b/],
      ['btoa', /\bbtoa\b/],
      ['atob', /\batob\b/],
      ['process', /\bprocess\b/],
      ['require', /\brequire\s*\(/],
      ['Buffer', /\bBuffer\b/],
      ['console', /\bconsole\b/],
      ['XMLHttpRequest', /\bXMLHttpRequest\b/],
      ['WebSocket', /\bWebSocket\b/],
      ['TextEncoder', /\bTextEncoder\b/],
      ['TextDecoder', /\bTextDecoder\b/],
      ['GPUDevice', /\bGPUDevice\b/],
      ['GPUAdapter', /\bGPUAdapter\b/],
      ['GPUQueue', /\bGPUQueue\b/],
      ['GPUCanvasContext', /\bGPUCanvasContext\b/],
      ['HTMLCanvasElement', /\bHTMLCanvasElement\b/],
      ['OffscreenCanvas', /\bOffscreenCanvas\b/],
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

  test('源码不使用 any 类型、不包含测试框架或工具链泄漏', () => {
    for (const file of sourceFiles) {
      const rel = relative(SRC_DIR, file).split(sep).join('/');
      const raw = readFileSync(file, 'utf8');
      expect(/\bany\b/.test(raw), `${rel} 出现 any`).toBe(false);
      expect(raw.includes('@ts-ignore'), `${rel} 出现 @ts-ignore`).toBe(false);
      expect(raw.includes('@ts-expect-error'), `${rel} 出现 @ts-expect-error`).toBe(false);
      expect(raw.includes('eslint-disable'), `${rel} 出现 eslint-disable`).toBe(false);
    }
  });

  test('帧调度只通过注入的 runtime / Canvas 实例，不裸调用全局 requestAnimationFrame', () => {
    for (const file of sourceFiles) {
      const rel = relative(SRC_DIR, file).split(sep).join('/');
      const code = stripComments(readFileSync(file, 'utf8'));
      // 裸调用（前面不是 `.` 或标识符字符）不允许；属性访问 / 类型字段声明允许。
      expect(
        /(^|[^.\w])requestAnimationFrame\s*\(/.test(code),
        `${rel} 裸调用 requestAnimationFrame`,
      ).toBe(false);
      expect(
        /(^|[^.\w])cancelAnimationFrame\s*\(/.test(code),
        `${rel} 裸调用 cancelAnimationFrame`,
      ).toBe(false);
    }
  });
});

describe('README 事实与交付检查', () => {
  test('记录事实来源、核验日期、证据等级与未构建 / 未真机验证声明', () => {
    for (const required of [
      'docs/adr/0011-android-native-render-escalation.md',
      'docs/architecture/02-platform-adapter.md',
      'docs/platform/web-and-android.md',
      'AGENTS.md',
      '2026-12-16',
      '证据等级：等级 1',
      'fake runtime',
      '未在 Android SDK 构建、未在 Android 模拟器、未在 Android 真机验证',
      '模拟器 / fake 通过 ≠ 真机通过',
    ]) {
      expect(readme.includes(required), `README 缺少：${required}`).toBe(true);
    }
  });

  test('记录注入边界、桥映射、能力表与 WebGPU/WebGL2 顺序', () => {
    for (const required of [
      'AndroidWebViewRuntime',
      'bridge',
      'page',
      'window.__ventoAndroid',
      '@JavascriptInterface',
      'window.__ventoHost',
      'page.httpRequest',
      'WebGPU 优先',
      'WebGL2 降级',
      '不自动降级',
      'ADR-0011',
      '同 Canvas 互斥',
      '同一 Canvas',
      'getScreenInfo',
      'safeArea',
      'insets',
      'CAPABILITY_UNAVAILABLE',
      'INVALID_ARGUMENT',
      'INVALID_STATE',
      'NOT_FOUND',
      'OUT_OF_MEMORY',
      'DEFAULT_ANDROID_WEBVIEW_MAX_CONCURRENT_VOICES',
      'persistentStorage',
      'userFileSystem',
      'packageFiles',
      'subpackages',
      'accurateProcessMemory',
      'accurateGpuMemory',
      'platforms/android-webview',
    ]) {
      expect(readme.includes(required), `README 缺少：${required}`).toBe(true);
    }
  });

  test('记录 dispose 语义、已知限制、真机验证清单与根配置待办', () => {
    for (const required of [
      'dispose 语义',
      '不销毁图形上下文',
      '已知限制',
      '真机验证清单',
      '未构建',
      '根 `tsconfig.json` 尚未登记',
      '性能基线',
      'getQuota',
      'SharedPreferences',
    ]) {
      expect(readme.includes(required), `README 缺少：${required}`).toBe(true);
    }
  });
});
