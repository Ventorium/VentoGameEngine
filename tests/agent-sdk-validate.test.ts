/**
 * P0 切片 D2：Project Validator 测试。
 *
 * 覆盖：每一类检查的正例与反例、skipped 项确实出现在结果里、**零写入**断言、
 * 错误 path / pointer / hint 的正确性、多个错误同时存在时全部报告、
 * 较大的合成项目（几十个实体）能正常跑完。
 *
 * 约定：所有项目文件都经 `canonicalStringify` 写出（与 Project API 同一个序列化器），
 * 需要制造「非规范化 / Schema 违规 / 语法错误」时才用 `fs.seed` 直接投放原文。
 */

import { describe, expect, test } from 'bun:test';
import { fileURLToPath } from 'node:url';

import {
  MemoryProjectFs,
  Project,
  type ProjectError,
  type ProjectFs,
} from '../packages/agent-sdk/src/project/index';
import { canonicalOptionsOf, schemaRootOf } from '../packages/agent-sdk/src/project/schema-utils';
import { canonicalStringify, parseJsonStrict } from '../packages/agent-sdk/src/json';
import { SchemaRegistry } from '../packages/agent-sdk/src/schema';
import {
  createComponentCatalog,
  type ComponentCatalog,
  type ComponentDefinition,
} from '../packages/agent-sdk/src/components';
import {
  ALWAYS_SKIPPED_CHECKS,
  CHECKS,
  validateProject,
  type ValidationIssue,
  type ValidationResult,
} from '../packages/agent-sdk/src/validate';

const SPECS_DIR = fileURLToPath(new URL('../specs/', import.meta.url));

let cachedRegistry: SchemaRegistry | undefined;

async function registry(): Promise<SchemaRegistry> {
  cachedRegistry ??= await SchemaRegistry.load(SPECS_DIR);
  return cachedRegistry;
}

/** 用与 Project API 同一个序列化器写规范化 JSON。 */
function writeJson(
  fs: MemoryProjectFs,
  reg: SchemaRegistry,
  path: string,
  value: unknown,
  schemaId?: string,
): void {
  fs.seed(path, canonicalStringify(value, schemaRootOf(reg, schemaId), canonicalOptionsOf(reg, schemaId)));
}

function readUidEntries(fs: MemoryProjectFs): { uid: string; path: string }[] {
  const text = fs.snapshot()['.vento/uids.json'];
  if (text === undefined) {
    throw new Error('missing .vento/uids.json');
  }
  const parsed = parseJsonStrict(text);
  if (!parsed.ok) {
    throw new Error('uids.json not parseable');
  }
  return (parsed.value as { entries: { uid: string; path: string }[] }).entries;
}

function setUidEntries(fs: MemoryProjectFs, reg: SchemaRegistry, entries: { uid: string; path: string }[]): void {
  const sorted = [...entries].sort((a, b) => (a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0));
  writeJson(fs, reg, '.vento/uids.json', { version: 1, entries: sorted }, 'uids.schema.json');
}

function readManifest(fs: MemoryProjectFs): Record<string, unknown> {
  const text = fs.snapshot()['vento.project.json'];
  if (text === undefined) {
    throw new Error('missing vento.project.json');
  }
  const parsed = parseJsonStrict(text);
  if (!parsed.ok) {
    throw new Error('manifest not parseable');
  }
  return parsed.value as Record<string, unknown>;
}

async function catalogOf(definitions: readonly ComponentDefinition[]): Promise<ComponentCatalog> {
  const reg = await registry();
  return createComponentCatalog(
    definitions.map((definition, index) => ({ file: `scripts/components/mem-${index}.ts`, definition })),
    { metaSchema: reg.getDocument('component-schema.schema.json') },
  ).catalog;
}

async function emptyCatalog(): Promise<ComponentCatalog> {
  return catalogOf([]);
}

const HEALTH: ComponentDefinition = {
  type: 'health',
  schema: {
    type: 'object',
    properties: {
      max: { type: 'number', minimum: 1, default: 100 },
      regen: { type: 'number', default: 0 },
    },
    required: ['max'],
  },
  defaults: { max: 100, regen: 0 },
};

interface Fixture {
  readonly fs: MemoryProjectFs;
  readonly reg: SchemaRegistry;
}

/** `vento init` 生成的干净项目（全部强制目录 + 入口场景 + UID 表）。 */
async function baseProject(): Promise<Fixture> {
  const fs = new MemoryProjectFs();
  const result = await Project.init(fs, { id: 'demo', name: 'Demo' });
  if (!result.ok) {
    throw new Error(`init failed: ${JSON.stringify(result.errors as readonly ProjectError[])}`);
  }
  return { fs, reg: await registry() };
}

/** 只含清单 / UID 表 / 一个场景的最小项目（用于目录结构反例）。 */
async function minimalProject(): Promise<Fixture> {
  const reg = await registry();
  const fs = new MemoryProjectFs();
  writeJson(
    fs,
    reg,
    'vento.project.json',
    {
      vento: '0.1',
      id: 'demo',
      name: 'Demo',
      entry: { uid: 'aaaaaaaa', path: 'scenes/main.scene.json' },
    },
    'project.schema.json',
  );
  writeJson(fs, reg, '.vento/uids.json', { version: 1, entries: [{ uid: 'aaaaaaaa', path: 'scenes/main.scene.json' }] }, 'uids.schema.json');
  writeJson(fs, reg, 'scenes/main.scene.json', { version: 1, id: 'main', entities: [] }, 'scene.schema.json');
  return { fs, reg };
}

async function validate(fs: ProjectFs, catalog?: ComponentCatalog): Promise<ValidationResult> {
  return validateProject(fs, {
    registry: await registry(),
    ...(catalog === undefined ? {} : { componentCatalog: catalog }),
  });
}

function find(result: ValidationResult, check: string, path: string): ValidationIssue | undefined {
  return [...result.errors, ...result.warnings].find((issue) => issue.check === check && issue.path === path);
}

function skippedIds(result: ValidationResult): string[] {
  return result.skipped.map((item) => item.check);
}

describe('CHECKS 表', () => {
  test('每个检查项都有 id / title / status，skipped 项必须带原因', () => {
    expect(CHECKS.length).toBeGreaterThan(0);
    for (const descriptor of CHECKS) {
      expect(descriptor.id.length).toBeGreaterThan(0);
      expect(descriptor.title.length).toBeGreaterThan(0);
      if (descriptor.status === 'skipped') {
        expect(descriptor.reason?.length ?? 0).toBeGreaterThan(0);
      }
    }
    // services-schema 已实现（services/ads.json 接入 ads.schema.json），仅在无 Schema 的
    // services 文件 / 无 services 文件时**条件跳过**，不再是无条件跳过项。
    expect(ALWAYS_SKIPPED_CHECKS.map((item) => item.id)).toEqual([
      'shader-wgsl-lint',
      'min-feature-level',
      'services-availability',
      'ad-placement-refs',
    ]);
  });
});

describe('干净项目：零错误 + 显式 skipped', () => {
  test('init 产出的项目通过全部已实现检查，且零写入', async () => {
    const { fs } = await baseProject();
    const before = fs.snapshot();
    const dirsBefore = fs.listDirectories();

    const result = await validate(fs, await emptyCatalog());

    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.ok).toBe(true);

    for (const id of [
      'shader-wgsl-lint',
      'min-feature-level',
      'services-availability',
      'services-schema',
      'ad-placement-refs',
    ]) {
      expect(skippedIds(result)).toContain(id);
    }
    expect(result.skipped.every((item) => item.reason.length > 0)).toBe(true);

    expect(result.stats.filesScanned).toBeGreaterThan(0);
    expect(result.stats.scenes).toBe(1);
    expect(result.stats.entities).toBe(0);
    expect(result.stats.componentInstances).toBe(0);
    expect(result.stats.durationMs).toBeGreaterThanOrEqual(0);

    // 零写入
    expect(fs.snapshot()).toEqual(before);
    expect(fs.listDirectories()).toEqual(dirsBefore);
    expect(fs.listTempFiles()).toEqual([]);
  });

  test('没有组件 catalog 时组件两项显式跳过，而不是伪装成通过', async () => {
    const { fs } = await baseProject();
    const result = await validate(fs);

    expect(skippedIds(result)).toContain('component-definition');
    expect(skippedIds(result)).toContain('component-instance');
    expect(result.errors).toEqual([]);
  });
});

describe('检查项 1：目录结构', () => {
  test('约定目录缺失 → 错误', async () => {
    const { fs } = await minimalProject();
    const result = await validate(fs, await emptyCatalog());

    const missing = result.errors.filter((issue) => issue.check === 'directory-structure');
    expect(missing.length).toBeGreaterThan(0);
    expect(missing.some((issue) => issue.path === 'scripts/components')).toBe(true);
    expect(missing.every((issue) => issue.code === 'VALIDATION_FAILED')).toBe(true);
    expect(missing[0]?.hint).toContain('vento init');
    expect(result.ok).toBe(false);
  });

  test('未知顶层目录 → 警告；登记到 extensions 后不再警告', async () => {
    const { fs, reg } = await minimalProject();
    fs.seed('docs/notes.md', '# notes\n');

    const warned = await validate(fs, await emptyCatalog());
    const issue = find(warned, 'directory-structure', 'docs');
    expect(issue?.severity).toBe('warning');
    expect(issue?.hint).toContain('extensions');

    writeJson(
      fs,
      reg,
      'vento.project.json',
      {
        vento: '0.1',
        id: 'demo',
        name: 'Demo',
        entry: { uid: 'aaaaaaaa', path: 'scenes/main.scene.json' },
        extensions: { docs: '设计文档' },
      },
      'project.schema.json',
    );
    const clean = await validate(fs, await emptyCatalog());
    expect(find(clean, 'directory-structure', 'docs')).toBeUndefined();
  });

  test('约定目录里不符合命名约定的文件 → 警告', async () => {
    const { fs } = await minimalProject();
    fs.seed('scenes/notes.json', '{}\n');

    const result = await validate(fs, await emptyCatalog());
    const issue = find(result, 'directory-structure', 'scenes/notes.json');
    expect(issue?.severity).toBe('warning');
  });
});

describe('检查项 2 / 3：Schema、版本与规范化', () => {
  test('Schema 违规带 path + pointer + hint', async () => {
    const { fs } = await baseProject();
    fs.seed('scenes/bad.scene.json', '{\n  "version": 1,\n  "id": "bad",\n  "camera": { "type": "wrong" }\n}\n');

    const result = await validate(fs, await emptyCatalog());
    const issue = result.errors.find((item) => item.path === 'scenes/bad.scene.json' && item.pointer === '/camera/type');
    expect(issue?.code).toBe('SCHEMA_VIOLATION');
    expect(issue?.check).toBe('json-schema');
    expect(issue?.hint).toBeDefined();
  });

  test('未知清单版本与过高的文件版本 → VERSION_MISMATCH + 迁移提示', async () => {
    const { fs, reg } = await baseProject();
    const manifest = readManifest(fs);
    writeJson(fs, reg, 'vento.project.json', { ...manifest, vento: '9.9' }, 'project.schema.json');
    writeJson(fs, reg, 'scenes/future.scene.json', { version: 2, id: 'future' }, 'scene.schema.json');

    const result = await validate(fs, await emptyCatalog());
    const manifestIssue = result.errors.find((item) => item.pointer === '/vento');
    expect(manifestIssue?.code).toBe('VERSION_MISMATCH');
    expect(manifestIssue?.hint).toContain('迁移');

    const sceneIssue = result.errors.find((item) => item.path === 'scenes/future.scene.json');
    expect(sceneIssue?.code).toBe('VERSION_MISMATCH');
    expect(sceneIssue?.pointer).toBe('/version');
  });

  test('非规范化 JSON → 错误 + `vento fmt` 提示', async () => {
    const { fs } = await baseProject();
    fs.seed('scenes/village.scene.json', '{\n    "id": "village",\n    "version": 1\n}\n');

    const result = await validate(fs, await emptyCatalog());
    const issue = find(result, 'json-canonical', 'scenes/village.scene.json');
    expect(issue?.code).toBe('VALIDATION_FAILED');
    expect(issue?.hint).toContain('vento fmt');
  });

  test('语法错误 → SCHEMA_VIOLATION（带行列号），且不中断其它检查', async () => {
    const { fs } = await baseProject();
    fs.seed('scenes/broken.scene.json', '{ "version": 1, ');
    fs.seed('scripts/systems/bad.ts', 'export const x = wx.getStorageSync("k");\n');

    const result = await validate(fs, await emptyCatalog());
    expect(result.errors.some((item) => item.path === 'scenes/broken.scene.json' && item.code === 'SCHEMA_VIOLATION')).toBe(true);
    expect(result.errors.some((item) => item.check === 'script-platform-api')).toBe(true);
  });

  test('其余 services/*.json 无 Schema → services-schema 显式跳过（ads.json 已接入 Schema）', async () => {
    const { fs, reg } = await baseProject();
    writeJson(fs, reg, 'services/update.json', { version: 1 });

    const result = await validate(fs, await emptyCatalog());
    expect(skippedIds(result)).toContain('services-schema');
    const skipped = result.skipped.find((item) => item.check === 'services-schema');
    expect(skipped?.reason).toContain('ads.json');
    expect(skipped?.reason).toContain('update');
  });
});

describe('检查项 4 / 5：UID、引用与资源存在性', () => {
  test('UID 表冲突 → ID_CONFLICT，引用检查显式跳过', async () => {
    const { fs, reg } = await baseProject();
    const entries = readUidEntries(fs);
    setUidEntries(fs, reg, [...entries, { uid: entries[0]?.uid ?? 'aaaaaaaa', path: 'scenes/other.scene.json' }]);

    const result = await validate(fs, await emptyCatalog());
    expect(result.errors.some((item) => item.check === 'uid-consistency' && item.code === 'ID_CONFLICT')).toBe(true);
    expect(skippedIds(result)).toContain('reference-integrity');
    expect(skippedIds(result)).toContain('asset-existence');
  });

  test('已登记但文件不存在 → ASSET_NOT_FOUND（指向 UID 表条目）', async () => {
    const { fs, reg } = await baseProject();
    setUidEntries(fs, reg, [...readUidEntries(fs), { uid: 'bbbbbbbb', path: 'env/missing.env.json' }]);

    const result = await validate(fs, await emptyCatalog());
    const issue = result.errors.find((item) => item.check === 'uid-consistency' && item.pointer.startsWith('/entries/'));
    expect(issue?.code).toBe('ASSET_NOT_FOUND');
    expect(issue?.path).toBe('.vento/uids.json');
  });

  test('磁盘上有但未登记 → 警告', async () => {
    const { fs, reg } = await baseProject();
    writeJson(fs, reg, 'resources/skill.res.json', { version: 1, id: 'skill', name: '技能' }, 'resource.schema.json');

    const result = await validate(fs, await emptyCatalog());
    const issue = find(result, 'uid-consistency', 'resources/skill.res.json');
    expect(issue?.severity).toBe('warning');
  });

  test('引用未登记 uid → ASSET_NOT_FOUND；path 与表不一致 → VALIDATION_FAILED + fix-refs', async () => {
    const { fs, reg } = await baseProject();
    writeJson(fs, reg, 'env/village.env.json', { version: 1, id: 'village' }, 'env.schema.json');
    setUidEntries(fs, reg, [...readUidEntries(fs), { uid: 'dddddddd', path: 'env/village.env.json' }]);
    writeJson(
      fs,
      reg,
      'scenes/village.scene.json',
      { version: 1, id: 'village', environment: { uid: 'dddddddd', path: 'env/wrong.env.json' } },
      'scene.schema.json',
    );
    writeJson(
      fs,
      reg,
      'scenes/ghost.scene.json',
      { version: 1, id: 'ghost', environment: { uid: 'cccccccc', path: 'env/x.env.json' } },
      'scene.schema.json',
    );

    const result = await validate(fs, await emptyCatalog());
    const mismatch = result.errors.find(
      (item) => item.check === 'reference-integrity' && item.path === 'scenes/village.scene.json',
    );
    expect(mismatch?.code).toBe('VALIDATION_FAILED');
    expect(mismatch?.pointer).toBe('/environment');
    expect(mismatch?.hint).toContain('fix-refs');

    const unknown = result.errors.find(
      (item) => item.check === 'reference-integrity' && item.path === 'scenes/ghost.scene.json',
    );
    expect(unknown?.code).toBe('ASSET_NOT_FOUND');
  });

  test('只写 path 不写 uid → VALIDATION_FAILED（用无 Schema 的 services 文件隔离验证）', async () => {
    const { fs, reg } = await baseProject();
    writeJson(fs, reg, 'services/update.json', { placements: [{ path: 'assets/imported/banner.webp' }] });

    const result = await validate(fs, await emptyCatalog());
    const issue = result.errors.find((item) => item.check === 'reference-integrity');
    expect(issue?.code).toBe('VALIDATION_FAILED');
    expect(issue?.path).toBe('services/update.json');
    expect(issue?.pointer).toBe('/placements/0');
    expect(issue?.hint).toContain('uid');
  });

  test('被引用的文件不存在 → asset-existence ASSET_NOT_FOUND', async () => {
    const { fs, reg } = await baseProject();
    setUidEntries(fs, reg, [...readUidEntries(fs), { uid: 'eeeeeeee', path: 'assets/imported/player.webp' }]);
    writeJson(
      fs,
      reg,
      'scenes/village.scene.json',
      {
        version: 1,
        id: 'village',
        entities: [
          { id: 'player', components: { sprite: { asset: { uid: 'eeeeeeee', path: 'assets/imported/player.webp' } } } },
        ],
      },
      'scene.schema.json',
    );

    const result = await validate(fs, await catalogOf([{ type: 'sprite', schema: { type: 'object', properties: { asset: { type: 'object', additionalProperties: true } } }, defaults: {} }]));
    const issue = result.errors.find((item) => item.check === 'asset-existence');
    expect(issue?.code).toBe('ASSET_NOT_FOUND');
    expect(issue?.pointer).toBe('/entities/0/components/sprite/asset');
  });
});

describe('检查项 6：脚本', () => {
  test('平台专有 API → 错误并保留行号列号', async () => {
    const { fs } = await baseProject();
    fs.seed('scripts/systems/player.ts', 'export function run(): void {\n  wx.showToast({ title: "hi" });\n}\n');

    const result = await validate(fs, await emptyCatalog());
    const issue = result.errors.find((item) => item.check === 'script-platform-api');
    expect(issue?.code).toBe('VALIDATION_FAILED');
    expect(issue?.path).toBe('scripts/systems/player.ts');
    expect(issue?.line).toBe(2);
    expect(typeof issue?.column).toBe('number');
    expect(issue?.message).toContain('2:');
    expect(issue?.hint).toContain('红线 1');
    expect(result.stats.scripts).toBe(1);
  });

  test('干净脚本零 issue；注释里的 wx. 不误报', async () => {
    const { fs } = await baseProject();
    fs.seed('scripts/systems/ok.ts', '// wx.showToast 不算\nexport const value = "document.title";\n');

    const result = await validate(fs, await emptyCatalog());
    expect(result.errors.filter((item) => item.check === 'script-platform-api')).toEqual([]);
  });

  test('脚本扫描器可注入', async () => {
    const { fs } = await baseProject();
    const result = await validateProject(fs, {
      registry: await registry(),
      componentCatalog: await emptyCatalog(),
      scanScripts: async () => ({
        files: ['injected.ts'],
        issues: [
          {
            code: 'VALIDATION_FAILED',
            severity: 'error',
            rule: 'platform-api',
            path: 'injected.ts',
            line: 7,
            column: 3,
            snippet: 'wx.',
            message: '脚本出现平台专有 API：wx.',
            hint: '经由 Platform Services 访问',
          },
        ],
      }),
    });

    const issue = result.errors.find((item) => item.check === 'script-platform-api');
    expect(issue?.path).toBe('scripts/injected.ts');
    expect(issue?.line).toBe(7);
    expect(issue?.column).toBe(3);
  });
});

describe('检查项 7 / 8：组件定义与实例', () => {
  test('组件实例越界 / 未注册类型', async () => {
    const { fs, reg } = await baseProject();
    writeJson(
      fs,
      reg,
      'scenes/village.scene.json',
      {
        version: 1,
        id: 'village',
        entities: [
          { id: 'a', components: { health: { max: 0 }, unknown: {} } },
        ],
      },
      'scene.schema.json',
    );

    const result = await validate(fs, await catalogOf([HEALTH]));
    const violation = result.errors.find((item) => item.pointer === '/entities/0/components/health/max');
    expect(violation?.code).toBe('SCHEMA_VIOLATION');
    expect(violation?.check).toBe('component-instance');
    expect(violation?.path).toBe('scenes/village.scene.json');

    const unknown = result.errors.find((item) => item.pointer === '/entities/0/components/unknown');
    expect(unknown?.code).toBe('COMPONENT_NOT_FOUND');
    expect(result.stats.componentInstances).toBe(2);
  });

  test('defaults 与 schema 不一致 → component-definition 错误', async () => {
    const { fs } = await baseProject();
    const catalog = await catalogOf([
      {
        type: 'bad-defaults',
        schema: { type: 'object', properties: { max: { type: 'number' } } },
        defaults: { max: 1, secret: 2 },
      },
    ]);

    const result = await validate(fs, catalog);
    const issue = result.errors.find((item) => item.check === 'component-definition');
    expect(issue?.code).toBe('VALIDATION_FAILED');
    expect(issue?.pointer).toBe('/defaults/secret');
    expect(issue?.path).toBe('scripts/components/mem-0.ts');
  });

  test('catalog 加载期问题被映射（ID_CONFLICT）', async () => {
    const { fs } = await baseProject();
    const reg = await registry();
    const built = createComponentCatalog(
      [
        { file: 'scripts/components/a.ts', definition: HEALTH },
        { file: 'scripts/components/b.ts', definition: HEALTH },
      ],
      { metaSchema: reg.getDocument('component-schema.schema.json') },
    );

    const result = await validateProject(fs, { registry: reg, componentCatalog: built.catalog, componentIssues: built.issues });
    const issue = result.errors.find((item) => item.check === 'component-definition');
    expect(issue?.code).toBe('ID_CONFLICT');
  });
});

describe('检查项 9：场景语义', () => {
  test('实体 id 重复 / parent 不存在 / 成环 / 场景 id 重复', async () => {
    const { fs, reg } = await baseProject();
    writeJson(
      fs,
      reg,
      'scenes/village.scene.json',
      {
        version: 1,
        id: 'main',
        entities: [
          { id: 'dup' },
          { id: 'dup' },
          { id: 'orphan', parent: 'nope' },
          { id: 'a', parent: 'b' },
          { id: 'b', parent: 'a' },
        ],
      },
      'scene.schema.json',
    );

    const result = await validate(fs, await emptyCatalog());

    const duplicate = result.errors.find((item) => item.pointer === '/entities/1/id');
    expect(duplicate?.code).toBe('ID_CONFLICT');

    const orphan = result.errors.find((item) => item.pointer === '/entities/2/parent');
    expect(orphan?.code).toBe('ENTITY_NOT_FOUND');

    const cycle = result.errors.find((item) => item.code === 'VALIDATION_FAILED' && item.check === 'scene-semantics');
    expect(cycle?.pointer).toBe('/entities/3/parent');
    expect(cycle?.message).toContain('成环');

    const sceneConflict = result.errors.find((item) => item.check === 'scene-semantics' && item.pointer === '/id');
    expect(sceneConflict?.code).toBe('ID_CONFLICT');
  });

  test('entry 指向的不是场景文件 → VALIDATION_FAILED', async () => {
    const { fs, reg } = await baseProject();
    const manifest = readManifest(fs);
    setUidEntries(fs, reg, [...readUidEntries(fs), { uid: 'ffffffff', path: 'env/village.env.json' }]);
    writeJson(fs, reg, 'env/village.env.json', { version: 1, id: 'village' }, 'env.schema.json');
    writeJson(fs, reg, 'vento.project.json', { ...manifest, entry: { uid: 'ffffffff', path: 'env/village.env.json' } }, 'project.schema.json');

    const result = await validate(fs, await emptyCatalog());
    const issue = result.errors.find((item) => item.check === 'scene-semantics' && item.pointer === '/entry');
    expect(issue?.code).toBe('VALIDATION_FAILED');
  });
});

describe('检查项 10：Bundle 体积与预算', () => {
  test('未声明 estimatedBytes / priority → 警告（明确说明未检查）', async () => {
    const { fs, reg } = await baseProject();
    fs.seed('assets/imported/player.webp', 'binary-ish');
    setUidEntries(fs, reg, [...readUidEntries(fs), { uid: 'a1b2c3d4', path: 'assets/imported/player.webp' }]);
    writeJson(
      fs,
      reg,
      'bundles/chapter1.bundle.json',
      {
        version: 1,
        id: 'chapter1',
        name: '第一章',
        delivery: 'remote',
        includes: [{ uid: 'a1b2c3d4', path: 'assets/imported/player.webp' }],
      },
      'bundle.schema.json',
    );

    const result = await validate(fs, await emptyCatalog());
    const warnings = result.warnings.filter((item) => item.check === 'bundle-budget');
    expect(warnings.some((item) => item.pointer === '/estimatedBytes')).toBe(true);
    expect(warnings.some((item) => item.pointer === '/priority')).toBe(true);
    expect(result.ok).toBe(true);
  });

  test('实际体积超过声明的 estimatedBytes → 警告', async () => {
    const { fs, reg } = await baseProject();
    fs.seed('assets/imported/player.webp', 'x'.repeat(2048));
    setUidEntries(fs, reg, [...readUidEntries(fs), { uid: 'a1b2c3d4', path: 'assets/imported/player.webp' }]);
    writeJson(
      fs,
      reg,
      'bundles/chapter1.bundle.json',
      {
        version: 1,
        id: 'chapter1',
        name: '第一章',
        delivery: 'remote',
        priority: 1,
        estimatedBytes: 16,
        includes: [{ uid: 'a1b2c3d4', path: 'assets/imported/player.webp' }],
      },
      'bundle.schema.json',
    );

    const result = await validate(fs, await emptyCatalog());
    const issue = result.warnings.find((item) => item.check === 'bundle-budget' && item.pointer === '/estimatedBytes');
    expect(issue?.message).toContain('超过声明的 estimatedBytes');
  });
});

describe('多个错误同时存在 + 较大合成项目', () => {
  test('全部错误一次报全，不因第一个错误中断', async () => {
    const { fs, reg } = await baseProject();
    fs.seed('scenes/bad.scene.json', '{\n  "version": 1,\n  "id": "bad",\n  "camera": { "type": "wrong" }\n}\n');
    fs.seed('scenes/village.scene.json', '{\n    "id": "village",\n    "version": 1\n}\n');
    fs.seed('scripts/systems/bad.ts', 'export const x = document.title;\n');
    writeJson(
      fs,
      reg,
      'scenes/loop.scene.json',
      {
        version: 1,
        id: 'loop',
        entities: [
          { id: 'a', parent: 'b' },
          { id: 'b', parent: 'a' },
        ],
      },
      'scene.schema.json',
    );

    const before = fs.snapshot();
    const result = await validate(fs, await emptyCatalog());

    const checks = new Set(result.errors.map((item) => item.check));
    expect(checks.has('json-schema')).toBe(true);
    expect(checks.has('json-canonical')).toBe(true);
    expect(checks.has('script-platform-api')).toBe(true);
    expect(checks.has('scene-semantics')).toBe(true);
    expect(result.ok).toBe(false);
    expect(fs.snapshot()).toEqual(before);
  });

  test('几十个实体的合成项目能正常跑完，且零写入', async () => {
    const { fs, reg } = await baseProject();
    const entries = readUidEntries(fs);
    const scenes = ['alpha', 'beta', 'gamma'];
    const uids = [...entries];

    for (const [index, id] of scenes.entries()) {
      const path = `scenes/${id}.scene.json`;
      const uid = `0000000${index}`;
      uids.push({ uid, path });
      writeJson(
        fs,
        reg,
        path,
        {
          version: 1,
          id,
          entities: Array.from({ length: 20 }, (_, entityIndex) => ({
            id: `${id}-e${entityIndex}`,
            name: `实体 ${entityIndex}`,
            ...(entityIndex === 0 ? {} : { parent: `${id}-e0` }),
            components: { health: { max: 100 + entityIndex } },
          })),
        },
        'scene.schema.json',
      );
    }
    setUidEntries(fs, reg, uids);

    const before = fs.snapshot();
    const result = await validate(fs, await catalogOf([HEALTH]));

    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.stats.scenes).toBe(4);
    expect(result.stats.entities).toBe(60);
    expect(result.stats.componentInstances).toBe(60);
    expect(fs.snapshot()).toEqual(before);
  });
});
