/**
 * renderer-tilemap：包边界 / 依赖方向 / 源码禁项 / README 交付信息静态测试。
 *
 * 这些检查不运行渲染，只证明包清单、tsconfig、导入图、源码文本与文档边界符合约束。
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..');
const PKG_DIR = join(ROOT, 'packages', 'renderer-tilemap');
const SRC_DIR = join(PKG_DIR, 'src');
const TESTS_DIR = join(ROOT, 'tests');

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

interface ImportRecord {
  readonly specifier: string;
  readonly typeOnly: boolean;
}

function parseValueImports(source: string): ImportRecord[] {
  const withoutComments = stripComments(source);
  const records: ImportRecord[] = [];
  const importRe = /import\s+(?:type\s+)?(?:[\s\S]*?)\s+from\s+['"]([^'"]+)['"]/g;
  let match = importRe.exec(withoutComments);
  while (match !== null) {
    const statement = match[0];
    records.push({
      specifier: match[1] ?? '',
      typeOnly: /^import\s+type\b/.test(statement),
    });
    match = importRe.exec(withoutComments);
  }
  const sideEffectRe = /^\s*import\s+['"]([^'"]+)['"]\s*;?/gm;
  let side = sideEffectRe.exec(withoutComments);
  while (side !== null) {
    records.push({ specifier: side[1] ?? '', typeOnly: false });
    side = sideEffectRe.exec(withoutComments);
  }
  return records;
}

function allModuleSpecifiers(source: string): string[] {
  const withoutComments = stripComments(source);
  const specs: string[] = [];
  const fromRe = /\bfrom\s+['"]([^'"]+)['"]/g;
  let match = fromRe.exec(withoutComments);
  while (match !== null) {
    specs.push(match[1] ?? '');
    match = fromRe.exec(withoutComments);
  }
  return specs;
}

const ALLOWED_DEPS = ['@ventogame/core', '@ventogame/graphics', '@ventogame/renderer-2d'] as const;

const EXPECTED_SRC_FILES = [
  'atlas.ts',
  'index.ts',
  'projection.ts',
  'tilemap-renderer.ts',
  'validation.ts',
];

describe('renderer-tilemap 包清单与配置边界', () => {
  test('package.json 只依赖 core / graphics / renderer-2d，无第三方 / 宿主依赖', () => {
    const pkg = JSON.parse(read(join(PKG_DIR, 'package.json'))) as Record<string, unknown>;
    expect(pkg['name']).toBe('@ventogame/renderer-tilemap');
    expect(pkg['private']).toBe(true);
    expect(pkg['type']).toBe('module');
    expect(pkg['main']).toBe('./src/index.ts');
    expect(pkg['module']).toBe('./src/index.ts');
    expect(pkg['types']).toBe('./src/index.ts');
    expect(pkg['exports']).toEqual({ '.': './src/index.ts' });
    const deps = pkg['dependencies'] as Record<string, string>;
    expect(Object.keys(deps).sort()).toEqual([...ALLOWED_DEPS]);
    for (const name of ALLOWED_DEPS) {
      expect(deps[name]).toBe('workspace:*');
    }
    expect(pkg['devDependencies']).toBeUndefined();
    expect(pkg['peerDependencies']).toBeUndefined();
    expect(pkg['optionalDependencies']).toBeUndefined();
    expect(pkg['scripts']).toBeUndefined();
    expect(pkg['description']).toContain('瓦片');
  });

  test('tsconfig 仅映射 core / graphics / renderer-2d，不启用 DOM / Node 类型', () => {
    const tsconfig = JSON.parse(read(join(PKG_DIR, 'tsconfig.json'))) as {
      extends: string;
      compilerOptions: Record<string, unknown> & { paths?: Record<string, string[]> };
      include: string[];
    };
    expect(tsconfig.extends).toBe('../../tsconfig.base.json');
    expect(Object.keys(tsconfig.compilerOptions.paths ?? {}).sort()).toEqual([...ALLOWED_DEPS]);
    expect(tsconfig.compilerOptions.paths?.['@ventogame/core']).toEqual(['../core/src/index.ts']);
    expect(tsconfig.compilerOptions.paths?.['@ventogame/graphics']).toEqual(['../graphics/src/index.ts']);
    expect(tsconfig.compilerOptions.paths?.['@ventogame/renderer-2d']).toEqual([
      '../renderer-2d/src/index.ts',
    ]);
    expect(tsconfig.compilerOptions['lib']).toBeUndefined();
    expect(tsconfig.compilerOptions['types']).toBeUndefined();
    expect(String(tsconfig.compilerOptions['lib'] ?? '')).not.toContain('DOM');
    expect(tsconfig.include).toEqual(['src/**/*.ts']);
  });

  test('目录与文件齐全：src 仅预期 TS 文件，README 与测试文件存在', () => {
    expect(srcFiles()).toEqual(EXPECTED_SRC_FILES);
    const nonTs = readdirSync(SRC_DIR).filter((name) => !name.endsWith('.ts'));
    expect(nonTs).toEqual([]);
    expect(existsSync(join(PKG_DIR, 'README.md'))).toBe(true);
    for (const file of [
      'renderer-tilemap-projection.test.ts',
      'renderer-tilemap-render.test.ts',
      'renderer-tilemap-static.test.ts',
    ]) {
      expect(existsSync(join(TESTS_DIR, file))).toBe(true);
    }
  });
});

describe('renderer-tilemap 源码导入与依赖方向', () => {
  test('只允许 core / graphics / renderer-2d 与 src 内相对路径导入；运行时仅 core + 相对路径', () => {
    const violations: string[] = [];
    const runtimeViolations: string[] = [];
    for (const file of srcFiles()) {
      const source = read(join(SRC_DIR, file));
      for (const record of parseValueImports(source)) {
        const spec = record.specifier;
        const allowedRelative = /^\.\/[A-Za-z0-9_-]+$/.test(spec);
        const allowedPackage = (ALLOWED_DEPS as readonly string[]).includes(spec);
        if (!allowedPackage && !allowedRelative) {
          violations.push(`${file}: ${spec}`);
        }
        if (!record.typeOnly && spec !== '@ventogame/core' && !allowedRelative) {
          runtimeViolations.push(`${file}: ${spec}`);
        }
      }
      for (const spec of allModuleSpecifiers(source)) {
        const allowedRelative = /^\.\/[A-Za-z0-9_-]+$/.test(spec);
        if (!(ALLOWED_DEPS as readonly string[]).includes(spec) && !allowedRelative) {
          violations.push(`${file}: ${spec}`);
        }
      }
      // `export ... from` 仅允许相对路径（入口 barrel 重导出内部模块）。
      const exportFromRe = /export\s+(?:type\s+)?(?:\{[\s\S]*?\}|\*)\s+from\s+['"]([^'"]+)['"]/g;
      const stripped = stripComments(source);
      let match = exportFromRe.exec(stripped);
      while (match !== null) {
        const spec = match[1] ?? '';
        if (!/^\.\/[A-Za-z0-9_-]+$/.test(spec)) {
          violations.push(`${file}: export from ${spec}`);
        }
        match = exportFromRe.exec(stripped);
      }
    }
    expect(violations).toEqual([]);
    expect(runtimeViolations).toEqual([]);
  });

  test('禁止动态导入 / require / node: 内置模块 / 跨包导入', () => {
    const violations: string[] = [];
    for (const file of srcFiles()) {
      const code = stripComments(read(join(SRC_DIR, file)));
      const checks: readonly (readonly [RegExp, string])[] = [
        [/\bimport\s*\(/, 'dynamic import'],
        [/\brequire\s*\(/, 'require call'],
        [/\bfrom\s+['"]node:/, 'node builtin import'],
        [/['"]node:/, 'node specifier'],
        [/\bfrom\s+['"]@ventogame\/(?!core['"]|graphics['"]|renderer-2d['"])/, 'disallowed ventogame package'],
        [/\bfrom\s+['"]\.\.\//, 'parent-relative import'],
        [/^\s*import\s*\(/m, 'side-effect dynamic import'],
      ];
      for (const [pattern, label] of checks) {
        if (pattern.test(code)) violations.push(`${file}: ${label}`);
      }
    }
    expect(violations).toEqual([]);
  });

  test('源码不含业务 / 渠道 / 平台 / DOM / Node / 时钟 / 随机 / 定时器 / 后端名分支 / 手写 shader / any', () => {
    const violations: string[] = [];
    const forbidden: readonly (readonly [RegExp, string])[] = [
      [/@ventogame\/rpg/, '@ventogame/rpg'],
      [/@ventogame\/(?:platform|engine|scene|environment|assets|channel-mock|input)\b/, 'other ventogame package'],
      [/wechat|poki|adsense|crazygames|playgama|gamedistribution/i, 'channel name'],
      [/\bnavigator\b|\bdocument\b|\bwindow\b|\blocalStorage\b|\bsessionStorage\b|\bOffscreenCanvas\b/, 'DOM API'],
      [/\bHTMLCanvasElement\b|\bCanvasRenderingContext2D\b|\bWebGL2RenderingContext\b|\bGPUDevice\b/, 'host graphics type'],
      [/\bprocess\b|\bBuffer\b|\bglobalThis\b|\bmodule\.exports\b/, 'Node / CJS host global'],
      [/\bsetTimeout\b|\bsetInterval\b|\bclearTimeout\b|\bclearInterval\b|\brequestAnimationFrame\b/, 'timer API'],
      [/\bDate\b|\bMath\.random\b|\bperformance\.now\b/, 'wall clock / random'],
      [/\bbackend\s*===?|\bBackend\s*===?|['"`](?:webgpu|webgl2|null)['"`]\s*===?/i, 'backend-name branch'],
      [/webgpu|webgl/i, 'backend name token'],
      [/#version\b|@vertex\b|@fragment\b|\bgl_Position\b|\bfn\s+[A-Za-z_]\w*\s*\(/, 'shader source literal'],
      [/\bany\b/, 'explicit any'],
      [/\bimport\s*\.meta\b/, 'import.meta host path'],
    ];
    for (const file of srcFiles()) {
      const code = stripComments(read(join(SRC_DIR, file)));
      for (const [pattern, label] of forbidden) {
        if (pattern.test(code)) violations.push(`${file}: ${label}`);
      }
    }
    expect(violations).toEqual([]);
  });
});

describe('renderer-tilemap README 交付信息', () => {
  test('README 包含职责 / API / 投影 / UV / 排序 / 裁剪 / 所有权 / 证据等级 / 限制', () => {
    const readme = read(join(PKG_DIR, 'README.md'));
    const required = [
      '@ventogame/renderer-tilemap',
      '@ventogame/core',
      '@ventogame/graphics',
      '@ventogame/renderer-2d',
      '@ventogame/rpg',
      'TileMapRenderer',
      'buildTileMapSprites',
      'submitTileMapSprites',
      'drawTileMap',
      'gridToWorld',
      'worldToGrid',
      'atlasPixelsToUvRect',
      '投影',
      '正交',
      '等距',
      'UV',
      'v 向上',
      '排序',
      '裁剪',
      '动画帧',
      '不拥有',
      '证据等级',
      '等级 1',
      '纯 TypeScript',
      'fake',
      'SpriteBatch',
      'INVALID_ARGUMENT',
      'INVALID_STATE',
      'details.path',
      '已知限制',
      'Tiled',
      '实例化',
      '等距菱形',
      '未验证',
      '真实浏览器',
    ];
    for (const needle of required) {
      expect(readme, `README missing: ${needle}`).toContain(needle);
    }
    expect(readme).toContain('不依赖');
    expect(readme).toContain('不销毁纹理');
    expect(readme).toContain('后续');
  });
});
