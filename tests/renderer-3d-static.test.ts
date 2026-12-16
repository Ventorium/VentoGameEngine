/**
 * renderer-3d：包边界 / 依赖方向 / 源码禁项 / README 交付信息静态测试。
 * 不运行渲染，只证明包清单、tsconfig、导入图、源码文本与文档边界符合约束。
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..');
const PKG_DIR = join(ROOT, 'packages', 'renderer-3d');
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

function parseImports(source: string): ImportRecord[] {
  const withoutComments = stripComments(source);
  const records: ImportRecord[] = [];
  const importRe = /import\s+(?:type\s+)?(?:[\s\S]*?)\s+from\s+['"]([^'"]+)['"]/g;
  let match = importRe.exec(withoutComments);
  while (match !== null) {
    records.push({
      specifier: match[1] ?? '',
      typeOnly: /^import\s+type\b/.test(match[0]),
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

const ALLOWED_DEPS = ['@ventogame/core', '@ventogame/graphics'] as const;

const EXPECTED_SRC_FILES = [
  'gltf.ts',
  'index.ts',
  'material.ts',
  'math3d.ts',
  'mesh.ts',
  'renderer.ts',
  'shader.ts',
  'validation.ts',
];

describe('renderer-3d 包清单与配置边界', () => {
  test('package.json 只依赖 core / graphics，无第三方 / 宿主 / 构建依赖', () => {
    const pkg = JSON.parse(read(join(PKG_DIR, 'package.json'))) as Record<string, unknown>;
    expect(pkg['name']).toBe('@ventogame/renderer-3d');
    expect(pkg['private']).toBe(true);
    expect(pkg['type']).toBe('module');
    expect(pkg['main']).toBe('./src/index.ts');
    expect(pkg['module']).toBe('./src/index.ts');
    expect(pkg['types']).toBe('./src/index.ts');
    expect(pkg['exports']).toEqual({ '.': './src/index.ts' });
    const deps = pkg['dependencies'] as Record<string, string>;
    expect(Object.keys(deps).sort()).toEqual([...ALLOWED_DEPS].sort());
    for (const name of ALLOWED_DEPS) {
      expect(deps[name]).toBe('workspace:*');
    }
    expect(pkg['devDependencies']).toBeUndefined();
    expect(pkg['peerDependencies']).toBeUndefined();
    expect(pkg['optionalDependencies']).toBeUndefined();
    expect(pkg['scripts']).toBeUndefined();
    expect(String(pkg['description'])).toContain('3D');
  });

  test('tsconfig 仅映射 core / graphics，不启用 DOM / Node 类型', () => {
    const tsconfig = JSON.parse(read(join(PKG_DIR, 'tsconfig.json'))) as {
      extends: string;
      compilerOptions: Record<string, unknown> & { paths?: Record<string, string[]> };
      include: string[];
    };
    expect(tsconfig.extends).toBe('../../tsconfig.base.json');
    expect(Object.keys(tsconfig.compilerOptions.paths ?? {}).sort()).toEqual([...ALLOWED_DEPS].sort());
    expect(tsconfig.compilerOptions.paths?.['@ventogame/core']).toEqual(['../core/src/index.ts']);
    expect(tsconfig.compilerOptions.paths?.['@ventogame/graphics']).toEqual(['../graphics/src/index.ts']);
    expect(tsconfig.compilerOptions['lib']).toBeUndefined();
    expect(tsconfig.compilerOptions['types']).toBeUndefined();
    expect(String(tsconfig.compilerOptions['lib'] ?? '')).not.toContain('DOM');
    expect(tsconfig.include).toEqual(['src/**/*.ts']);
  });

  test('目录与文件齐全：src 仅预期 TS 文件，README / 测试 / 示例存在', () => {
    expect(srcFiles()).toEqual(EXPECTED_SRC_FILES);
    const nonTs = readdirSync(SRC_DIR).filter((name) => !name.endsWith('.ts'));
    expect(nonTs).toEqual([]);
    expect(existsSync(join(PKG_DIR, 'README.md'))).toBe(true);
    for (const file of [
      'renderer-3d-math.test.ts',
      'renderer-3d-mesh.test.ts',
      'renderer-3d-material.test.ts',
      'renderer-3d-renderer.test.ts',
      'renderer-3d-static.test.ts',
      'gltf-loader.test.ts',
    ]) {
      expect(existsSync(join(TESTS_DIR, file))).toBe(true);
    }
    expect(existsSync(join(ROOT, 'examples', 'mesh3d-null', 'main.ts'))).toBe(true);
    expect(existsSync(join(ROOT, 'examples', 'mesh3d-null', 'README.md'))).toBe(true);
    // 资产目录仍只含 WGSL（WGSL 单一事实来源）
    const shaderFiles = readdirSync(join(ROOT, 'assets', 'shaders')).sort();
    expect(shaderFiles.every((name) => name.endsWith('.wgsl'))).toBe(true);
    expect(shaderFiles).toContain('mesh-lit.wgsl');
  });
});

describe('renderer-3d 源码导入与依赖方向', () => {
  test('只允许 core / graphics 与 src 内相对导入；无 node: / 动态导入 / require / 跨包导入', () => {
    const violations: string[] = [];
    for (const file of srcFiles()) {
      const source = read(join(SRC_DIR, file));
      for (const record of parseImports(source)) {
        const spec = record.specifier;
        const allowedRelative = /^\.\/[A-Za-z0-9_-]+$/.test(spec);
        const allowedPackage = (ALLOWED_DEPS as readonly string[]).includes(spec);
        if (!allowedPackage && !allowedRelative) {
          violations.push(`${file}: import ${spec}`);
        }
      }
      for (const spec of allModuleSpecifiers(source)) {
        const allowedRelative = /^\.\/[A-Za-z0-9_-]+$/.test(spec);
        if (!(ALLOWED_DEPS as readonly string[]).includes(spec) && !allowedRelative) {
          violations.push(`${file}: module ${spec}`);
        }
      }
      const code = stripComments(source);
      const checks: readonly (readonly [RegExp, string])[] = [
        [/\bimport\s*\(/, 'dynamic import'],
        [/\brequire\s*\(/, 'require call'],
        [/\bfrom\s+['"]node:/, 'node builtin import'],
        [/['"]node:/, 'node specifier'],
        [/\bfrom\s+['"]\.\.\//, 'parent-relative import'],
        [/\bimport\s+\.meta\b/, 'import.meta host path'],
      ];
      for (const [pattern, label] of checks) {
        if (pattern.test(code)) violations.push(`${file}: ${label}`);
      }
    }
    expect(violations).toEqual([]);
  });

  test('源码不含 DOM / Node / fs / 网络 / 时钟 / 随机 / 定时器 / 后端名分支 / 渠道 / 业务 / any / 手写 shader', () => {
    const violations: string[] = [];
    const forbidden: readonly (readonly [RegExp, string])[] = [
      [/@ventogame\/rpg/, '@ventogame/rpg'],
      [/@ventogame\/(?:platform|engine|scene|environment|assets|channel-mock|input)\b/, 'other ventogame package'],
      [/wechat|poki|adsense|crazygames|playgama|gamedistribution|douyin/i, 'channel name'],
      [/\bnavigator\b|\bdocument\b|\bwindow\b|\blocalStorage\b|\bsessionStorage\b|\bOffscreenCanvas\b/, 'DOM API'],
      [/\bHTMLCanvasElement\b|\bCanvasRenderingContext2D\b|\bWebGL2RenderingContext\b|\bGPUDevice\b/, 'host graphics type'],
      [/\bfetch\s*\(|\bXMLHttpRequest\b|\bWebSocket\b/, 'network API'],
      [/\bprocess\b|\bBuffer\b|\bglobalThis\b|\bmodule\.exports\b|\brequire\b/, 'Node / CJS host global'],
      [/\bsetTimeout\b|\bsetInterval\b|\bclearTimeout\b|\bclearInterval\b|\brequestAnimationFrame\b/, 'timer API'],
      [/\bDate\b|\bMath\.random\b|\bperformance\.now\b/, 'wall clock / random'],
      [/\bbackend\s*===?|\bBackend\s*===?|['"`](?:webgpu|webgl2|null)['"`]\s*===?/i, 'backend-name branch'],
      [/\bwebgpu\b|\bwebgl\b/i, 'backend name token in code'],
      [/#version\b|@vertex\b|@fragment\b|\bgl_Position\b|\bvoid\s+main\s*\(/, 'handwritten shader token'],
      [/\bany\b/, 'explicit any'],
      [/\bTextDecoder\b|\batob\b|\bbtoa\b/, 'host encoding shortcut'],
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

describe('renderer-3d README 交付信息', () => {
  test('README 包含职责 / API / 坐标与矩阵约定 / 顶点与 UBO 布局 / 光照 / glTF 范围 / 所有权 / 证据与限制', () => {
    const readme = read(join(PKG_DIR, 'README.md'));
    const required = [
      '# `@ventogame/renderer-3d`',
      '@ventogame/core',
      '@ventogame/graphics',
      'PerspectiveCamera3D',
      'mat4Perspective',
      'mat4LookAt',
      'computeNormalMatrix',
      'MeshGpuResource',
      'uploadMesh',
      'MESH_VERTEX_LAYOUT',
      'MeshLitRenderer',
      'MeshLitMaterial',
      'MeshLitScene',
      'SceneGlobals',
      'ObjectUniforms',
      'meshLitShaderFromGenerated',
      'meshLitShaderFromWgsl',
      'parseGltfJson',
      'parseGlb',
      'loadGltf',
      'MeshLitShader',
      'Lambert',
      '列主序',
      '右手系',
      'Y 向上',
      'z ∈ [0,1]',
      'WebGL2 / GLSL ES 3.00 限制（未真实验证）',
      'stride **32 字节**',
      '128 字节',
      '160 字节',
      '顶点格式与布局',
      'Uniform 布局',
      '最小 glTF 2.0 / GLB 支持范围',
      '明确不支持',
      '资源所有权',
      '证据等级 1',
      '未在真实浏览器',
      '已知限制',
    ];
    for (const token of required) {
      expect({ token, present: readme.includes(token) }).toEqual({ token, present: true });
    }
  });
});
