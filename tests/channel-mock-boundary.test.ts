/**
 * `@ventogame/channel-mock` 边界与纪律静态检查：
 * - 包依赖只允许 `@ventogame/platform-services`（接口类型包），不得依赖引擎 / 运行时 / 渠道 SDK；
 * - 源码只允许相对导入 + `@ventogame/platform-services`，契约文件额外允许 `bun:test`；
 * - 主入口不得依赖 `bun:test`；
 * - 不得出现 wall clock / 随机 / 计时器 / 网络 / DOM / Node 全局 API；
 * - 业务包源码、package.json、README 不得出现真实渠道名（红线 22）。
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_DIR = fileURLToPath(new URL('../packages/channel-mock/', import.meta.url));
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

const REAL_CHANNEL_NAMES = [
  'wechat',
  '微信',
  '抖音',
  'douyin',
  'poki',
  'adsense',
  'crazygames',
  'gamedistribution',
  'yandex',
  'admob',
  'playgama',
];

describe('包边界：依赖与导入', () => {
  test('package.json 只依赖 @ventogame/platform-services，且导出主入口 + ./contract', () => {
    const pkg = JSON.parse(readFileSync(join(PACKAGE_DIR, 'package.json'), 'utf8')) as Record<
      string,
      unknown
    >;
    expect(pkg['name']).toBe('@ventogame/channel-mock');
    expect(pkg['private']).toBe(true);
    expect(pkg['type']).toBe('module');
    expect(Object.keys(pkg['dependencies'] as Record<string, unknown>)).toEqual([
      '@ventogame/platform-services',
    ]);
    expect(pkg['devDependencies']).toBeUndefined();
    expect(pkg['peerDependencies']).toBeUndefined();
    const exportsField = pkg['exports'] as Record<string, unknown>;
    expect(exportsField['.']).toBe('./src/index.ts');
    expect(exportsField['./contract']).toBe('./src/contract.ts');
  });

  test('源码导入白名单：仅相对路径 + platform-services；contract 额外允许 bun:test', () => {
    expect(relSourceFiles).toContain('contract.ts');
    expect(relSourceFiles).toContain('index.ts');
    for (const file of sourceFiles) {
      const rel = relative(SRC_DIR, file).split(sep).join('/');
      const source = readFileSync(file, 'utf8');
      const allowed = new Set<string>(['@ventogame/platform-services']);
      if (rel === 'contract.ts') {
        allowed.add('bun:test');
      }
      for (const specifier of importedSpecifiers(source)) {
        if (specifier.startsWith('./') || specifier.startsWith('../')) {
          continue;
        }
        expect(allowed.has(specifier), `${rel} 导入了未允许的模块: ${specifier}`).toBe(true);
      }
    }
  });

  test('主入口不得依赖 bun:test；契约套件仅在 contract.ts 引入 bun:test', () => {
    for (const file of sourceFiles) {
      const rel = relative(SRC_DIR, file).split(sep).join('/');
      const source = readFileSync(file, 'utf8');
      const specifiers = importedSpecifiers(source);
      if (rel !== 'contract.ts') {
        expect(specifiers).not.toContain('bun:test');
      } else {
        expect(specifiers).toContain('bun:test');
      }
    }
    const indexSource = readFileSync(join(SRC_DIR, 'index.ts'), 'utf8');
    expect(importedSpecifiers(indexSource)).not.toContain('./contract');
    expect(importedSpecifiers(indexSource)).not.toContain('bun:test');
  });
});

describe('确定性：无 wall clock / 随机 / 计时器 / 网络 / DOM', () => {
  test('源码不得出现时间、随机、计时器、网络、DOM、Node 全局 API', () => {
    const forbidden: readonly [string, RegExp][] = [
      ['Date.now', /\bDate\.now\b/],
      ['new Date', /\bnew\s+Date\b/],
      ['Date 对象', /\bDate\b/],
      ['Math.random', /\bMath\.random\b/],
      ['setTimeout', /\bsetTimeout\b/],
      ['setInterval', /\bsetInterval\b/],
      ['setImmediate', /\bsetImmediate\b/],
      ['requestAnimationFrame', /\brequestAnimationFrame\b/],
      ['performance.now', /\bperformance\.now\b/],
      ['process.hrtime', /\bprocess\.hrtime\b/],
      ['crypto.randomUUID', /\bcrypto\.randomUUID\b/],
      ['randomUUID', /\brandomUUID\b/],
      ['fetch', /\bfetch\s*\(/],
      ['XMLHttpRequest', /\bXMLHttpRequest\b/],
      ['WebSocket', /\bWebSocket\b/],
      ['localStorage', /\blocalStorage\b/],
      ['sessionStorage', /\bsessionStorage\b/],
      ['document', /\bdocument\./],
      ['window', /\bwindow\./],
      ['navigator', /\bnavigator\./],
      ['globalThis', /\bglobalThis\b/],
    ];
    for (const file of sourceFiles) {
      const rel = relative(SRC_DIR, file).split(sep).join('/');
      const code = stripComments(readFileSync(file, 'utf8'));
      for (const [label, pattern] of forbidden) {
        expect(pattern.test(code), `${rel} 出现禁止 API：${label}`).toBe(false);
      }
    }
  });

  test('源码不得导入 node:* / 引擎 / 平台实现 / 图形 / 输入模块', () => {
    for (const file of sourceFiles) {
      const rel = relative(PACKAGE_DIR, file).split(sep).join('/');
      for (const specifier of importedSpecifiers(readFileSync(file, 'utf8'))) {
        expect(specifier.startsWith('node:'), `${rel} 导入 node 模块 ${specifier}`).toBe(false);
        expect(specifier.includes('packages/engine'), `${rel} 导入引擎 ${specifier}`).toBe(false);
        expect(specifier.includes('packages/core'), `${rel} 导入 core ${specifier}`).toBe(false);
        expect(specifier.includes('packages/agent-sdk'), `${rel} 导入 agent-sdk ${specifier}`).toBe(false);
      }
    }
  });
});

describe('红线 22：渠道无关（无真实渠道名）', () => {
  test('src、package.json、README 不出现真实渠道名', () => {
    const files = [
      ...sourceFiles,
      join(PACKAGE_DIR, 'package.json'),
      join(PACKAGE_DIR, 'tsconfig.json'),
      join(PACKAGE_DIR, 'README.md'),
    ];
    for (const file of files) {
      const rel = relative(PACKAGE_DIR, file).split(sep).join('/');
      const content = readFileSync(file, 'utf8');
      for (const name of REAL_CHANNEL_NAMES) {
        const pattern = new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
        expect(pattern.test(content), `${rel} 出现真实渠道名：${name}`).toBe(false);
      }
    }
  });

  test('README 存在并说明职责、能力诚实、四态、契约套件、限制与红线映射', () => {
    const readmePath = join(PACKAGE_DIR, 'README.md');
    expect(existsSync(readmePath)).toBe(true);
    const readme = readFileSync(readmePath, 'utf8');
    for (const keyword of [
      '职责',
      '非目标',
      '安装与导入',
      'MockAdsService',
      'MockGameplayStateService',
      '四态',
      'Capability',
      '契约测试',
      '@ventogame/channel-mock/contract',
      'ADR-0012',
      'ADR-0013',
      '已知限制',
    ]) {
      expect(readme.includes(keyword), `README 缺少关键内容：${keyword}`).toBe(true);
    }
  });
});
