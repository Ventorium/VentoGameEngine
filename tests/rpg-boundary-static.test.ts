import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..');
const PKG_DIR = join(ROOT, 'packages', 'rpg');
const SRC_DIR = join(PKG_DIR, 'src');
const EXAMPLE_DIR = join(ROOT, 'examples', 'rpg-headless');

function read(path: string): string {
  return readFileSync(path, 'utf8');
}

function srcFiles(): string[] {
  return readdirSync(SRC_DIR)
    .filter((name) => name.endsWith('.ts'))
    .sort();
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
}

function importSpecifiers(source: string): string[] {
  const withoutComments = stripComments(source);
  const specs: string[] = [];
  const fromRe = /\bfrom\s+['"]([^'"]+)['"]/g;
  let match = fromRe.exec(withoutComments);
  while (match !== null) {
    specs.push(match[1] ?? '');
    match = fromRe.exec(withoutComments);
  }
  const sideEffectRe = /^\s*import\s+['"]([^'"]+)['"]\s*;?/gm;
  let side = sideEffectRe.exec(withoutComments);
  while (side !== null) {
    specs.push(side[1] ?? '');
    side = sideEffectRe.exec(withoutComments);
  }
  return specs;
}

const EXPECTED_SRC_FILES = [
  'character.ts',
  'combat.ts',
  'data.ts',
  'dialogue.ts',
  'game.ts',
  'index.ts',
  'inventory.ts',
  'quest.ts',
  'save.ts',
  'skill.ts',
  'tilemap.ts',
  'types.ts',
  'validate.ts',
];

const REQUIRED_EXPORTS = [
  'TileMap',
  'createTileMap',
  'PathWalker',
  'createCharacter',
  'deriveCharacterStats',
  'validateItemCatalog',
  'createInventory',
  'DialogueSession',
  'validateDialogueGraph',
  'evaluateDialogueCondition',
  'createQuestLog',
  'acceptQuest',
  'applyQuestEvent',
  'CombatEngine',
  'nextRandom',
  'RPG_SAVE_VERSION',
  'createSave',
  'loadSave',
  'MemorySaveStorage',
  'RpgGame',
  'createWuxiaSampleDefs',
  'WUXIA_SAMPLE_POINTS',
];

describe('RPG 包静态边界：包清单与配置', () => {
  test('package.json 只依赖 @ventogame/core，无第三方/宿主依赖', () => {
    const pkg = JSON.parse(read(join(PKG_DIR, 'package.json'))) as Record<string, unknown>;
    expect(pkg['name']).toBe('@ventogame/rpg');
    expect(pkg['private']).toBe(true);
    expect(pkg['type']).toBe('module');
    expect(pkg['main']).toBe('./src/index.ts');
    expect(pkg['types']).toBe('./src/index.ts');
    const deps = pkg['dependencies'] as Record<string, string>;
    expect(Object.keys(deps)).toEqual(['@ventogame/core']);
    expect(deps['@ventogame/core']).toBe('workspace:*');
    expect(pkg['devDependencies']).toBeUndefined();
    expect(pkg['peerDependencies']).toBeUndefined();
    expect(pkg['optionalDependencies']).toBeUndefined();
  });

  test('tsconfig 仅映射 @ventogame/core，不启用 DOM', () => {
    const tsconfig = JSON.parse(read(join(PKG_DIR, 'tsconfig.json'))) as {
      extends: string;
      compilerOptions: Record<string, unknown> & { paths?: Record<string, string[]> };
      include: string[];
    };
    expect(tsconfig.extends).toBe('../../tsconfig.base.json');
    expect(Object.keys(tsconfig.compilerOptions.paths ?? {})).toEqual(['@ventogame/core']);
    expect(tsconfig.compilerOptions.paths?.['@ventogame/core']).toEqual(['../core/src/index.ts']);
    expect(tsconfig.compilerOptions['lib']).toBeUndefined();
    expect(tsconfig.include).toEqual(['src/**/*.ts']);
    const lib = tsconfig.compilerOptions['lib'];
    expect(String(lib ?? '')).not.toContain('DOM');
  });

  test('目录与文件齐全，README 具备交付信息', () => {
    expect(srcFiles()).toEqual(EXPECTED_SRC_FILES);
    expect(existsSync(join(PKG_DIR, 'README.md'))).toBe(true);
    expect(existsSync(join(EXAMPLE_DIR, 'README.md'))).toBe(true);
    expect(existsSync(join(EXAMPLE_DIR, 'main.ts'))).toBe(true);
    const readme = read(join(PKG_DIR, 'README.md'));
    expect(readme).toContain('@ventogame/rpg');
    expect(readme).toContain('证据级别');
    expect(readme).toContain('纯逻辑');
    expect(readme).toContain('Headless');
    expect(readme).toContain('已知限制');
    for (const name of ['tilemap', 'character', 'inventory', 'dialogue', 'quest', 'combat', 'save', 'game']) {
      expect(readme.toLowerCase()).toContain(name);
    }
    const exampleReadme = read(join(EXAMPLE_DIR, 'README.md'));
    expect(exampleReadme).toContain('--json');
    expect(exampleReadme).toContain('证据级别');
    expect(exampleReadme).toContain('Headless');
    expect(exampleReadme).toContain('runScenario');
  });
});

describe('RPG 包静态边界：源码导入与依赖方向', () => {
  test('只允许 @ventogame/core 与 src 内相对路径导入', () => {
    const violations: string[] = [];
    for (const file of srcFiles()) {
      const source = read(join(SRC_DIR, file));
      for (const spec of importSpecifiers(source)) {
        const allowedRelative = /^\.\/[A-Za-z0-9_-]+$/.test(spec);
        if (spec !== '@ventogame/core' && !allowedRelative) {
          violations.push(`${file}: ${spec}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  test('禁止动态导入、require、node: 内置模块与跨包导入', () => {
    const violations: string[] = [];
    for (const file of srcFiles()) {
      const code = stripComments(read(join(SRC_DIR, file)));
      const checks: [RegExp, string][] = [
        [/\bimport\s*\(/, 'dynamic import'],
        [/\brequire\s*\(/, 'require call'],
        [/from\s+['"]node:/, 'node builtin import'],
        [/from\s+['"]@ventogame\/(?!core['"])/, 'non-core ventogame package'],
        [/from\s+['"]\.\.\//, 'parent-relative import'],
        [/from\s+['"][a-z0-9][^'"]*['"]/, 'external package import'],
      ];
      for (const [re, label] of checks) {
        if (re.test(code)) violations.push(`${file}: ${label}`);
      }
    }
    expect(violations).toEqual([]);
  });

  test('入口导出关键 API', () => {
    const index = read(join(SRC_DIR, 'index.ts'));
    for (const name of REQUIRED_EXPORTS) {
      expect(index).toContain(name);
    }
  });
});

describe('RPG 包静态边界：禁止宿主 / 平台 / 非确定性 API', () => {
  const forbidden: [string, RegExp][] = [
    ['window', /\bwindow\b/],
    ['document', /\bdocument\b/],
    ['console', /\bconsole\b/],
    ['process', /\bprocess\b/],
    ['Bun', /\bBun\b/],
    ['Deno', /\bDeno\b/],
    ['globalThis', /\bglobalThis\b/],
    ['require', /\brequire\b/],
    ['localStorage', /\blocalStorage\b/],
    ['sessionStorage', /\bsessionStorage\b/],
    ['navigator', /\bnavigator\b/],
    ['XMLHttpRequest', /\bXMLHttpRequest\b/],
    ['WebSocket', /\bWebSocket\b/],
    ['fetch', /\bfetch\b/],
    ['Worker', /\bWorker\b/],
    ['OffscreenCanvas', /\bOffscreenCanvas\b/],
    ['HTMLCanvasElement', /\bHTMLCanvasElement\b/],
    ['Image', /\bImage\b/],
    ['Audio', /\bAudio\b/],
    ['requestAnimationFrame', /\brequestAnimationFrame\b/],
    ['setTimeout', /\bsetTimeout\b/],
    ['setInterval', /\bsetInterval\b/],
    ['setImmediate', /\bsetImmediate\b/],
    ['queueMicrotask', /\bqueueMicrotask\b/],
    ['performance', /\bperformance\b/],
    ['Date', /\bDate\b/],
    ['Math.random', /Math\s*\.\s*random/],
    ['eval', /\beval\s*\(/],
    ['new Function', /\bnew\s+Function\b/],
    ['crypto', /\bcrypto\b/],
  ];

  test('源码（含注释与字符串）不出现宿主/平台/非确定性标识', () => {
    const violations: string[] = [];
    for (const file of srcFiles()) {
      const lines = read(join(SRC_DIR, file)).split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i] ?? '';
        for (const [label, re] of forbidden) {
          if (re.test(line)) violations.push(`${file}:${i + 1}: ${label}: ${line.trim().slice(0, 120)}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  test('不出现 any / ts 忽略指令 / 双重断言逃逸', () => {
    const violations: string[] = [];
    for (const file of srcFiles()) {
      const lines = read(join(SRC_DIR, file)).split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i] ?? '';
        if (/@ts-(ignore|expect-error|nocheck)/.test(line)) violations.push(`${file}:${i + 1}: ts directive`);
        if (/\bany\b/.test(line)) violations.push(`${file}:${i + 1}: any token: ${line.trim().slice(0, 120)}`);
        if (/\bas\s+any\b/.test(line)) violations.push(`${file}:${i + 1}: as any`);
      }
    }
    expect(violations).toEqual([]);
  });

  test('无渠道名 / 后端名 / 图形 API 字符串与分支', () => {
    const forbiddenNames: [string, RegExp][] = [
      ['wechat', /wechat/i],
      ['poki', /\bpoki\b/i],
      ['adsense', /adsense/i],
      ['crazygames', /crazygames/i],
      ['yandex', /\byandex\b/i],
      ['webgpu', /webgpu/i],
      ['webgl', /webgl/i],
      ['canvas', /\bcanvas\b/i],
      ['DOM', /\bDOM\b/],
    ];
    const violations: string[] = [];
    for (const file of srcFiles()) {
      const lines = read(join(SRC_DIR, file)).split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i] ?? '';
        for (const [label, re] of forbiddenNames) {
          if (re.test(line)) violations.push(`${file}:${i + 1}: ${label}: ${line.trim().slice(0, 120)}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  test('源码与示例不含敏感绝对路径 / URL', () => {
    const files = [
      ...srcFiles().map((file) => join(SRC_DIR, file)),
      join(EXAMPLE_DIR, 'main.ts'),
      join(PKG_DIR, 'README.md'),
      join(EXAMPLE_DIR, 'README.md'),
    ];
    for (const path of files) {
      const content = read(path);
      expect(content).not.toContain('/Users/');
      expect(content).not.toContain('/home/');
      expect(content).not.toMatch(/https?:\/\//);
      expect(content).not.toContain('localhost');
    }
  });
});

describe('Headless 示例静态边界', () => {
  test('示例只导入包入口，宿主全局仅在 main 入口使用', () => {
    const source = read(join(EXAMPLE_DIR, 'main.ts'));
    const specs = importSpecifiers(source);
    expect(specs.length).toBeGreaterThan(0);
    for (const spec of specs) {
      expect(spec).toBe('../../packages/rpg/src/index');
    }
    const lines = source.split('\n');
    const mainIndex = lines.findIndex((line) => line.includes('import.meta.main'));
    expect(mainIndex).toBeGreaterThan(0);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? '';
      if (/\b(console|process)\b/.test(line)) {
        expect(i).toBeGreaterThan(mainIndex);
      }
    }
  });

  test('示例不使用文件/网络/定时器/随机/系统时间 API', () => {
    const code = stripComments(read(join(EXAMPLE_DIR, 'main.ts')));
    const forbiddenPatterns: [string, RegExp][] = [
      ['node fs', /from\s+['"]node:fs/],
      ['fs import', /from\s+['"]fs['"]/],
      ['http import', /from\s+['"]node:http/],
      ['readFile', /\breadFile/],
      ['writeFile', /\bwriteFile/],
      ['Math.random', /Math\s*\.\s*random/],
      ['Date', /\bDate\b/],
      ['performance', /\bperformance\b/],
      ['setTimeout', /\bsetTimeout\b/],
      ['setInterval', /\bsetInterval\b/],
      ['fetch', /\bfetch\s*\(/],
      ['require', /\brequire\s*\(/],
      ['eval', /\beval\s*\(/],
      ['webgpu', /webgpu/i],
      ['webgl', /webgl/i],
      ['wechat', /wechat/i],
    ];
    for (const [label, re] of forbiddenPatterns) {
      expect(re.test(code), label).toBe(false);
    }
  });
});
