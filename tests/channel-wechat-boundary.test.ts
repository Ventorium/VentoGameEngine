/**
 * `@ventogame/channel-wechat` 静态边界与纪律检查：
 * - 包依赖只允许 `@ventogame/platform-services`；不得依赖 engine / core / agent-sdk /
 *   测试工具包 channel-contract / 图形 / 输入等；
 * - 源码只允许相对导入 + `@ventogame/platform-services`；不得出现 `bun:test`；
 * - 不访问全局 `wx` / `tt` / `globalThis`，不直接使用 DOM / Node / 计时器 / 随机 / wall clock / 网络；
 * - 渠道名只允许出现在本适配器包 / README / 测试中（业务 / 共享测试包不得出现）；
 * - README 记录平台事实来源、核验日期、能力、错误映射、证据等级与已知限制。
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_DIR = fileURLToPath(new URL('../', import.meta.url));
const PACKAGE_DIR = join(REPO_DIR, 'packages/channel-wechat');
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
      if (specifier !== undefined) {
        specifiers.push(specifier);
      }
    }
  }
  return specifiers;
}

const sourceFiles = listTsFiles(SRC_DIR);
const relSourceFiles = sourceFiles.map((file) => relative(SRC_DIR, file).split(sep).join('/'));

describe('包边界：依赖与导入', () => {
  test('package.json 只依赖 @ventogame/platform-services，仅导出主入口', () => {
    const pkg = JSON.parse(readFileSync(join(PACKAGE_DIR, 'package.json'), 'utf8')) as Record<string, unknown>;
    expect(pkg['name']).toBe('@ventogame/channel-wechat');
    expect(pkg['private']).toBe(true);
    expect(pkg['type']).toBe('module');
    expect(Object.keys(pkg['dependencies'] as Record<string, unknown>)).toEqual([
      '@ventogame/platform-services',
    ]);
    expect(pkg['devDependencies']).toBeUndefined();
    expect(pkg['peerDependencies']).toBeUndefined();
    const exportsField = pkg['exports'] as Record<string, unknown>;
    expect(exportsField['.']).toBe('./src/index.ts');
    expect(Object.keys(exportsField)).toEqual(['.']);
  });

  test('源码导入白名单：仅相对路径 + platform-services；不导入 bun:test / engine / core / agent-sdk / channel-contract', () => {
    expect(relSourceFiles).toContain('index.ts');
    expect(relSourceFiles).toContain('ads.ts');
    for (const file of sourceFiles) {
      const rel = relative(SRC_DIR, file).split(sep).join('/');
      const source = readFileSync(file, 'utf8');
      for (const specifier of importedSpecifiers(source)) {
        if (specifier.startsWith('./') || specifier.startsWith('../')) {
          continue;
        }
        expect(
          specifier === '@ventogame/platform-services',
          `${rel} 导入了未允许的模块: ${specifier}`,
        ).toBe(true);
      }
      for (const forbidden of [
        'bun:test',
        'node:',
        'packages/engine',
        'packages/core',
        'packages/agent-sdk',
        'packages/channel-contract',
        'packages/channel-mock',
        '@ventogame/channel-contract',
        '@ventogame/channel-mock',
        '@ventogame/engine',
        '@ventogame/core',
      ]) {
        expect(source.includes(forbidden), `${rel} 不得包含 ${forbidden}`).toBe(false);
      }
    }
  });
});

describe('SDK 注入边界：不访问全局 wx / tt / DOM / Node', () => {
  test('源码不得出现全局 wx / tt / globalThis / DOM / 计时器 / 随机 / wall clock / 网络', () => {
    const forbidden: readonly [string, RegExp][] = [
      ['globalThis', /\bglobalThis\b/],
      ['wx 全局访问', /\bwx\s*[.[]/],
      ['wx 类型探测', /\btypeof\s+wx\b/],
      ['tt 全局访问', /\btt\s*[.[]/],
      ['tt 类型探测', /\btypeof\s+tt\b/],
      ['Date', /\bDate\b/],
      ['Math.random', /\bMath\.random\b/],
      ['setTimeout', /\bsetTimeout\b/],
      ['setInterval', /\bsetInterval\b/],
      ['setImmediate', /\bsetImmediate\b/],
      ['requestAnimationFrame', /\brequestAnimationFrame\b/],
      ['performance.now', /\bperformance\.now\b/],
      ['process', /\bprocess\./],
      ['crypto.randomUUID', /\bcrypto\.randomUUID\b/],
      ['randomUUID', /\brandomUUID\b/],
      ['fetch(', /\bfetch\s*\(/],
      ['XMLHttpRequest', /\bXMLHttpRequest\b/],
      ['WebSocket', /\bWebSocket\b/],
      ['localStorage', /\blocalStorage\b/],
      ['sessionStorage', /\bsessionStorage\b/],
      ['document.', /\bdocument\./],
      ['window.', /\bwindow\./],
      ['navigator.', /\bnavigator\./],
    ];
    for (const file of sourceFiles) {
      const rel = relative(SRC_DIR, file).split(sep).join('/');
      const code = stripComments(readFileSync(file, 'utf8'));
      for (const [label, pattern] of forbidden) {
        expect(pattern.test(code), `${rel} 出现禁止 API：${label}`).toBe(false);
      }
    }
  });

  test('不读取文件系统 / 环境变量 / 全局对象；仅通过注入的 sdk 对象调用工厂', () => {
    for (const file of sourceFiles) {
      const rel = relative(SRC_DIR, file).split(sep).join('/');
      const code = stripComments(readFileSync(file, 'utf8'));
      for (const forbidden of ['process.env', 'JSON.parse', 'require(', 'import(', 'fs.', '__dirname']) {
        expect(code.includes(forbidden), `${rel} 不得使用 ${forbidden}`).toBe(false);
      }
    }
  });
});

describe('红线 22：渠道名隔离', () => {
  test('platform-services 与共享契约测试包源码 / README 不出现渠道名', () => {
    const files = [
      join(REPO_DIR, 'packages/platform-services/src/ads.ts'),
      join(REPO_DIR, 'packages/platform-services/src/capability.ts'),
      join(REPO_DIR, 'packages/platform-services/src/errors.ts'),
      join(REPO_DIR, 'packages/platform-services/src/registry.ts'),
      join(REPO_DIR, 'packages/channel-contract/src/contract.ts'),
      join(REPO_DIR, 'packages/channel-contract/src/index.ts'),
      join(REPO_DIR, 'packages/channel-contract/README.md'),
    ];
    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      for (const name of ['wechat', '微信', 'douyin', '抖音', 'poki', 'adsense', 'crazygames', 'admob']) {
        const pattern = new RegExp(name, 'i');
        expect(pattern.test(content), `${relative(REPO_DIR, file)} 出现渠道名：${name}`).toBe(false);
      }
    }
  });

  test('渠道名只出现在适配器包 / README / 测试；capability detail 保持渠道中性', () => {
    const capabilitySource = readFileSync(join(SRC_DIR, 'ads.ts'), 'utf8');
    const capsBlock = capabilitySource.slice(
      capabilitySource.indexOf('const REWARD_CONFIRM_UI_CAPABILITY'),
      capabilitySource.indexOf('function adErrorFromServiceError'),
    );
    expect(/wechat|微信/i.test(capsBlock)).toBe(false);
  });
});

describe('README 记录平台事实来源、能力、映射与限制', () => {
  test('README 存在并包含关键章节 / 事实来源 / 核验日期 / 证据等级', () => {
    const readmePath = join(PACKAGE_DIR, 'README.md');
    expect(existsSync(readmePath)).toBe(true);
    const readme = readFileSync(readmePath, 'utf8');
    const keywords = [
      '职责',
      '非目标',
      '安装与导入',
      'SDK 注入边界',
      '能力',
      '四态',
      'serverVerifiedReward',
      'tokenProvider',
      '错误码映射',
      '监听器',
      '契约测试',
      '平台事实来源',
      '证据等级',
      '已知限制',
      '红线',
      '1004',
      '2001',
      'isEnded',
      'onResize',
      'setServerSideVerificationData',
      'docs/vendor/wechat-minigame/',
      'docs/platform/wechat-minigame.md',
      '2026-12-15',
      '真机',
      'dispose',
      'server-required',
      'server-verified',
    ];
    for (const keyword of keywords) {
      expect(readme.includes(keyword), `README 缺少关键内容：${keyword}`).toBe(true);
    }
  });
});
