/**
 * P0 切片 D1：场景 / 实体 / 组件操作测试。
 *
 * 覆盖：创建场景并登记 UID、id 冲突、重复路径、实体增删改、parent 不存在 / 成环、
 * 删除有子实体的实体（默认拒绝 + cascade）、组件类型未注册、组件实例 schema 违规（含 schema 外字段）、
 * patch 失败零写入、每个写操作可 rollback、操作日志可查。
 */

import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import {
  createComponentCatalog,
  type ComponentCatalog,
  type ComponentDefinition,
} from '../packages/agent-sdk/src/components/index';
import { parseJsonStrict, SchemaRegistry } from '../packages/agent-sdk/src/index';
import type { JsonPatchOp } from '../packages/agent-sdk/src/patch/index';
import {
  MemoryProjectFs,
  Project,
  type OperationResult,
  type ProjectError,
  type ProjectFs,
} from '../packages/agent-sdk/src/project/index';
import {
  addComponent,
  addEntity,
  createScene,
  inspectScene,
  listComponents,
  removeComponent,
  removeEntity,
  updateComponent,
  updateEntity,
  updateScene,
} from '../packages/agent-sdk/src/scene-ops/index';

const SPECS_DIR = fileURLToPath(new URL('../specs/', import.meta.url));

let cachedRegistry: SchemaRegistry | undefined;
let cachedMetaSchema: unknown;

async function registry(): Promise<SchemaRegistry> {
  cachedRegistry ??= await SchemaRegistry.load(SPECS_DIR);
  return cachedRegistry;
}

async function metaSchema(): Promise<unknown> {
  cachedMetaSchema ??= (JSON.parse(await readFile(`${SPECS_DIR}component-schema.schema.json`, 'utf8')) as unknown);
  return cachedMetaSchema;
}

/** 测试用组件定义：health / sprite（带 asset 引用）/ script。 */
const DEFINITIONS: readonly ComponentDefinition[] = [
  {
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
  },
  {
    type: 'sprite',
    schema: {
      type: 'object',
      properties: {
        asset: {
          type: 'object',
          properties: { uid: { type: 'string' }, path: { type: 'string' } },
        },
        flipX: { type: 'boolean', default: false },
      },
    },
    defaults: {},
  },
  {
    type: 'script',
    schema: {
      type: 'object',
      properties: { uid: { type: 'string' }, path: { type: 'string' } },
    },
    defaults: {},
  },
];

let cachedCatalog: ComponentCatalog | undefined;

async function catalog(): Promise<ComponentCatalog> {
  if (cachedCatalog === undefined) {
    const built = createComponentCatalog(
      DEFINITIONS.map((definition, index) => ({ file: `mem/${index}.ts`, definition })),
      { metaSchema: await metaSchema() },
    );
    expect(built.issues).toEqual([]);
    cachedCatalog = built.catalog;
  }
  return cachedCatalog;
}

function expectOk(result: OperationResult): Extract<OperationResult, { ok: true }> {
  if (!result.ok) {
    throw new Error(`expected ok, got ${JSON.stringify(result.errors)}`);
  }
  return result;
}

function expectFail(result: OperationResult): readonly ProjectError[] {
  if (result.ok) {
    throw new Error(`expected failure, got operationId=${result.operationId}`);
  }
  return result.errors;
}

async function openProject(fs: ProjectFs): Promise<Project> {
  const opened = await Project.open(fs, { registry: await registry() });
  if (!opened.ok) {
    throw new Error(`open failed: ${JSON.stringify(opened.errors)}`);
  }
  return opened.project;
}

async function createProject(): Promise<{ fs: MemoryProjectFs; project: Project }> {
  const fs = new MemoryProjectFs();
  expectOk(await Project.init(fs, { id: 'demo', name: 'Demo' }));
  return { fs, project: await openProject(fs) };
}

function readJson(fs: MemoryProjectFs, path: string): Record<string, unknown> {
  const text = fs.snapshot()[path];
  if (text === undefined) {
    throw new Error(`missing file: ${path}`);
  }
  const parsed = parseJsonStrict(text);
  if (!parsed.ok) {
    throw new Error(`unparseable ${path}: ${JSON.stringify(parsed.errors)}`);
  }
  return parsed.value as Record<string, unknown>;
}

function entitiesOf(fs: MemoryProjectFs, path: string): Record<string, unknown>[] {
  const entities = readJson(fs, path)['entities'];
  return Array.isArray(entities) ? (entities as Record<string, unknown>[]) : [];
}

function uidEntries(fs: MemoryProjectFs): { uid: string; path: string }[] {
  const entries = readJson(fs, '.vento/uids.json')['entries'];
  return Array.isArray(entries) ? (entries as { uid: string; path: string }[]) : [];
}

function oplogIds(fs: MemoryProjectFs): string[] {
  const entries = readJson(fs, '.vento/oplog.json')['entries'];
  if (!Array.isArray(entries)) {
    return [];
  }
  return (entries as { operationId: string }[]).map((entry) => entry.operationId);
}

describe('createScene：新建场景 + 登记 UID', () => {
  test('创建场景文件并在 .vento/uids.json 登记 UID', async () => {
    const { fs, project } = await createProject();
    const result = expectOk(await createScene(project, { id: 'village', name: '江南小镇' }));

    expect(result.changedFiles).toContain('scenes/village.scene.json');
    expect(result.changedFiles).toContain('.vento/uids.json');
    expect(result.operationId).not.toBe('');

    const document = readJson(fs, 'scenes/village.scene.json');
    expect(document['id']).toBe('village');
    expect(document['name']).toBe('江南小镇');
    expect(document['version']).toBe(1);

    // 写入必须是规范化 JSON：key 顺序取 Schema 声明顺序
    const text = fs.snapshot()['scenes/village.scene.json'] ?? '';
    expect(text.startsWith('{\n  "version": 1,\n  "id": "village",')).toBe(true);
    expect(text.endsWith('\n')).toBe(true);

    const entries = uidEntries(fs);
    const registered = entries.find((entry) => entry.path === 'scenes/village.scene.json');
    expect(registered?.uid).toMatch(/^[0-9a-f]{8}$/);
    // 项目模型已刷新
    expect(project.getModel().uids.resolvePath('scenes/village.scene.json').ok).toBe(true);
  });

  test('场景 id 冲突 → ID_CONFLICT，零写入', async () => {
    const { fs, project } = await createProject();
    const before = fs.snapshot();
    const errors = expectFail(await createScene(project, { id: 'main', name: '另一个 main' }));

    expect(errors[0]?.code).toBe('ID_CONFLICT');
    expect(errors[0]?.path).toBe('scenes/main.scene.json');
    expect(errors[0]?.pointer).toBe('/id');
    expect(fs.snapshot()).toEqual(before);
  });

  test('同路径已存在 → ID_CONFLICT（明确错误，不覆盖）', async () => {
    const { fs, project } = await createProject();
    const before = fs.snapshot();
    const errors = expectFail(await createScene(project, { id: 'other', path: 'scenes/main.scene.json' }));

    expect(errors[0]?.code).toBe('ID_CONFLICT');
    expect(errors[0]?.path).toBe('scenes/main.scene.json');
    expect(errors[0]?.hint).toContain('不覆盖');
    expect(fs.snapshot()).toEqual(before);
  });

  test('路径不在 scenes/ 下 → VALIDATION_FAILED', async () => {
    const { fs, project } = await createProject();
    const before = fs.snapshot();
    const errors = expectFail(await createScene(project, { id: 'x', path: 'resources/x.res.json' }));
    expect(errors[0]?.code).toBe('VALIDATION_FAILED');
    expect(fs.snapshot()).toEqual(before);
  });

  test('带初始实体与组件：组件实例必须通过 catalog 校验', async () => {
    const { fs, project } = await createProject();
    expectOk(
      await createScene(
        project,
        {
          id: 'village',
          entities: [{ id: 'player', name: '玩家', components: { health: { max: 120 } } }],
        },
        { catalog: await catalog() },
      ),
    );
    const entities = entitiesOf(fs, 'scenes/village.scene.json');
    expect(entities[0]?.['components']).toEqual({ health: { max: 120 } });
  });

  test('带组件但没传 catalog → VALIDATION_FAILED', async () => {
    const { fs, project } = await createProject();
    const before = fs.snapshot();
    const errors = expectFail(
      await createScene(project, {
        id: 'village',
        entities: [{ id: 'player', components: { health: { max: 1 } } }],
      }),
    );
    expect(errors[0]?.code).toBe('VALIDATION_FAILED');
    expect(errors[0]?.hint).toContain('loadComponentCatalog');
    expect(fs.snapshot()).toEqual(before);
  });

  test('初始实体 parent 不存在 → ENTITY_NOT_FOUND', async () => {
    const { fs, project } = await createProject();
    const before = fs.snapshot();
    const errors = expectFail(
      await createScene(project, { id: 'village', entities: [{ id: 'a', parent: 'ghost' }] }),
    );
    expect(errors[0]?.code).toBe('ENTITY_NOT_FOUND');
    expect(errors[0]?.pointer).toBe('/entities/0/parent');
    expect(fs.snapshot()).toEqual(before);
  });

  test('environment 只写 path 不写 uid → 被 Schema 拦截（引用必须双轨）', async () => {
    const { fs, project } = await createProject();
    const before = fs.snapshot();
    const errors = expectFail(
      await createScene(project, {
        id: 'village',
        environment: { path: 'env/x.env.json' } as unknown as { uid: string; path: string },
      }),
    );
    expect(errors[0]?.code).toBe('VALIDATION_FAILED');
    expect(fs.snapshot()).toEqual(before);
  });
});

describe('inspectScene：机器可读详情', () => {
  test('实体树 / 组件清单 / 引用清单，key 顺序稳定，不含整份原文', async () => {
    const { project } = await createProject();
    expectOk(
      await createScene(
        project,
        {
          id: 'village',
          name: '江南小镇',
          environment: { uid: 'e0000001', path: 'env/village.env.json' },
          entities: [
            { id: 'root', name: '根', components: { health: { max: 10 } } },
            { id: 'child', name: '子', parent: 'root', components: { sprite: { asset: { uid: 'a1b2c3d4', path: 'assets/imported/p.webp' } } } },
          ],
        },
        { catalog: await catalog() },
      ),
    );

    const inspected = inspectScene(project, 'village');
    if (!inspected.ok) {
      throw new Error(JSON.stringify(inspected.errors));
    }
    const detail = inspected.detail;

    expect(Object.keys(detail)).toEqual([
      'path',
      'id',
      'version',
      'name',
      'environment',
      'camera',
      'entityOrder',
      'roots',
      'components',
      'references',
    ]);
    expect(detail.path).toBe('scenes/village.scene.json');
    expect(detail.entityOrder).toEqual(['root', 'child']);
    expect(detail.roots).toHaveLength(1);
    expect(detail.roots[0]?.id).toBe('root');
    expect(detail.roots[0]?.children.map((node) => node.id)).toEqual(['child']);
    expect(detail.roots[0]?.components).toEqual(['health']);

    expect(detail.components).toEqual([
      { entityId: 'root', type: 'health', pointer: '/entities/0/components/health' },
      { entityId: 'child', type: 'sprite', pointer: '/entities/1/components/sprite' },
    ]);
    expect(detail.references.map((ref) => ref.pointer).sort()).toEqual([
      '/entities/1/components/sprite/asset',
      '/environment',
    ]);
    expect(detail.references.every((ref) => ref.uid !== '' && ref.path !== '')).toBe(true);

    // 可 JSON 序列化且往返一致
    expect(JSON.parse(JSON.stringify(detail))).toEqual(detail as unknown as Record<string, unknown>);
  });

  test('场景不存在 → SCENE_NOT_FOUND + 可用场景列表', async () => {
    const { project } = await createProject();
    const inspected = inspectScene(project, 'nope');
    expect(inspected.ok).toBe(false);
    if (!inspected.ok) {
      expect(inspected.errors[0]?.code).toBe('SCENE_NOT_FOUND');
      expect(inspected.errors[0]?.hint).toContain('main');
    }
  });
});

describe('updateScene：JSON Patch', () => {
  test('改名 / 加相机，成功后写入并可回滚', async () => {
    const { fs, project } = await createProject();
    const before = fs.snapshot()['scenes/main.scene.json'];

    const result = expectOk(
      await updateScene(project, 'main', [
        { op: 'test', path: '/id', value: 'main' },
        { op: 'replace', path: '/name', value: '主场景' },
        { op: 'add', path: '/camera', value: { type: 'orthographic', zoom: 1 } },
      ]),
    );

    const document = readJson(fs, 'scenes/main.scene.json');
    expect(document['name']).toBe('主场景');
    expect(document['camera']).toEqual({ type: 'orthographic', zoom: 1 });

    expectOk(await project.rollback(result.operationId));
    expect(fs.snapshot()['scenes/main.scene.json']).toBe(before);
  });

  test('test 失败 → 整体失败、零写入', async () => {
    const { fs, project } = await createProject();
    const before = fs.snapshot();
    const errors = expectFail(
      await updateScene(project, 'main', [
        { op: 'replace', path: '/name', value: 'X' },
        { op: 'test', path: '/id', value: 'not-main' },
      ]),
    );
    expect(errors[0]?.code).toBe('VALIDATION_FAILED');
    expect(errors[0]?.message).toContain('TEST_FAILED');
    expect(errors[0]?.pointer).toBe('/id');
    expect(fs.snapshot()).toEqual(before);
  });

  test('指针越界 / 非法 → VALIDATION_FAILED，零写入', async () => {
    const { fs, project } = await createProject();
    const before = fs.snapshot();
    const errors = expectFail(await updateScene(project, 'main', [{ op: 'remove', path: '/entities/0' }]));
    expect(errors[0]?.code).toBe('VALIDATION_FAILED');
    expect(fs.snapshot()).toEqual(before);
  });

  test('不允许通过 Patch 修改场景 id（稳定 ID）', async () => {
    const { fs, project } = await createProject();
    const before = fs.snapshot();
    const errors = expectFail(await updateScene(project, 'main', [{ op: 'replace', path: '/id', value: 'renamed' }]));
    expect(errors[0]?.code).toBe('VALIDATION_FAILED');
    expect(errors[0]?.pointer).toBe('/id');
    expect(fs.snapshot()).toEqual(before);
  });

  test('Patch 引入重复实体 id → ID_CONFLICT', async () => {
    const { fs, project } = await createProject();
    expectOk(await addEntity(project, 'main', { id: 'a' }));
    const before = fs.snapshot();
    const errors = expectFail(await updateScene(project, 'main', [{ op: 'add', path: '/entities/-', value: { id: 'a' } }]));
    expect(errors.some((error) => error.code === 'ID_CONFLICT')).toBe(true);
    expect(fs.snapshot()).toEqual(before);
  });

  test('场景里有组件时 updateScene 必须带 catalog（不静默跳过组件校验）', async () => {
    const { fs, project } = await createProject();
    expectOk(await addEntity(project, 'main', { id: 'player' }));
    expectOk(await addComponent(project, 'main', 'player', 'health', { max: 1 }, { catalog: await catalog() }));
    const before = fs.snapshot();

    const errors = expectFail(await updateScene(project, 'main', [{ op: 'add', path: '/name', value: 'x' }]));
    expect(errors[0]?.code).toBe('VALIDATION_FAILED');
    expect(errors[0]?.hint).toContain('loadComponentCatalog');
    expect(fs.snapshot()).toEqual(before);

    expectOk(
      await updateScene(project, 'main', [{ op: 'add', path: '/name', value: 'x' }], { catalog: await catalog() }),
    );
  });
});

describe('addEntity / updateEntity / removeEntity', () => {
  test('新增实体（追加与指定位置），并可回滚', async () => {
    const { fs, project } = await createProject();
    const before = fs.snapshot()['scenes/main.scene.json'];

    const first = expectOk(await addEntity(project, 'main', { id: 'root', name: '根' }));
    expectOk(await addEntity(project, 'main', { id: 'child', parent: 'root' }, { index: 0 }));
    expect(entitiesOf(fs, 'scenes/main.scene.json').map((entity) => entity['id'])).toEqual(['child', 'root']);

    expectOk(await project.rollback(first.operationId));
    expect(fs.snapshot()['scenes/main.scene.json']).toBe(before);
  });

  test('实体 id 重复 → ID_CONFLICT', async () => {
    const { fs, project } = await createProject();
    expectOk(await addEntity(project, 'main', { id: 'a' }));
    const before = fs.snapshot();
    const errors = expectFail(await addEntity(project, 'main', { id: 'a' }));
    expect(errors[0]?.code).toBe('ID_CONFLICT');
    expect(errors[0]?.pointer).toBe('/entities/0/id');
    expect(fs.snapshot()).toEqual(before);
  });

  test('parent 不存在 → ENTITY_NOT_FOUND', async () => {
    const { fs, project } = await createProject();
    const before = fs.snapshot();
    const errors = expectFail(await addEntity(project, 'main', { id: 'a', parent: 'ghost' }));
    expect(errors[0]?.code).toBe('ENTITY_NOT_FOUND');
    expect(errors[0]?.pointer).toBe('/entities/0/parent');
    expect(fs.snapshot()).toEqual(before);
  });

  test('parent 成环 → VALIDATION_FAILED', async () => {
    const { fs, project } = await createProject();
    expectOk(await addEntity(project, 'main', { id: 'a' }));
    expectOk(await addEntity(project, 'main', { id: 'b', parent: 'a' }));
    const before = fs.snapshot();

    const errors = expectFail(await updateEntity(project, 'main', 'a', [{ op: 'add', path: '/parent', value: 'b' }]));
    expect(errors[0]?.code).toBe('VALIDATION_FAILED');
    expect(errors[0]?.message).toContain('成环');
    expect(fs.snapshot()).toEqual(before);

    // 自环同样拒绝
    const selfErrors = expectFail(await updateEntity(project, 'main', 'a', [{ op: 'add', path: '/parent', value: 'a' }]));
    expect(selfErrors[0]?.code).toBe('VALIDATION_FAILED');
    expect(fs.snapshot()).toEqual(before);
  });

  test('updateEntity：改名只改 name，不允许改 id', async () => {
    const { fs, project } = await createProject();
    expectOk(await addEntity(project, 'main', { id: 'a', name: '旧' }));

    expectOk(await updateEntity(project, 'main', 'a', [{ op: 'replace', path: '/name', value: '新' }]));
    expect(entitiesOf(fs, 'scenes/main.scene.json')[0]?.['name']).toBe('新');

    const before = fs.snapshot();
    const errors = expectFail(await updateEntity(project, 'main', 'a', [{ op: 'replace', path: '/id', value: 'b' }]));
    expect(errors[0]?.code).toBe('VALIDATION_FAILED');
    expect(errors[0]?.hint).toContain('稳定 ID');
    expect(fs.snapshot()).toEqual(before);
  });

  test('updateEntity：实体不存在 → ENTITY_NOT_FOUND', async () => {
    const { project } = await createProject();
    const errors = expectFail(await updateEntity(project, 'main', 'ghost', [{ op: 'add', path: '/name', value: 'x' }]));
    expect(errors[0]?.code).toBe('ENTITY_NOT_FOUND');
  });

  test('removeEntity：实体不存在 → ENTITY_NOT_FOUND', async () => {
    const { fs, project } = await createProject();
    const before = fs.snapshot();
    const errors = expectFail(await removeEntity(project, 'main', 'ghost'));
    expect(errors[0]?.code).toBe('ENTITY_NOT_FOUND');
    expect(fs.snapshot()).toEqual(before);
  });

  test('removeEntity：有子实体时默认拒绝并列出子实体（不产生孤儿）', async () => {
    const { fs, project } = await createProject();
    expectOk(await addEntity(project, 'main', { id: 'root' }));
    expectOk(await addEntity(project, 'main', { id: 'c1', parent: 'root' }));
    expectOk(await addEntity(project, 'main', { id: 'c2', parent: 'root' }));
    const before = fs.snapshot();

    const errors = expectFail(await removeEntity(project, 'main', 'root'));
    expect(errors[0]?.code).toBe('VALIDATION_FAILED');
    expect(errors[0]?.message).toContain('2 个子实体');
    expect(errors[0]?.hint).toContain('c1');
    expect(errors[0]?.hint).toContain('c2');
    expect(errors[0]?.hint).toContain('cascade');
    expect(fs.snapshot()).toEqual(before);
  });

  test('removeEntity：cascade: true 级联删除整棵子树', async () => {
    const { fs, project } = await createProject();
    expectOk(await addEntity(project, 'main', { id: 'root' }));
    expectOk(await addEntity(project, 'main', { id: 'c1', parent: 'root' }));
    expectOk(await addEntity(project, 'main', { id: 'gc', parent: 'c1' }));
    expectOk(await addEntity(project, 'main', { id: 'keep' }));

    expectOk(await removeEntity(project, 'main', 'root', { cascade: true }));
    expect(entitiesOf(fs, 'scenes/main.scene.json').map((entity) => entity['id'])).toEqual(['keep']);
  });

  test('removeEntity：删除后不留下悬空 parent', async () => {
    const { fs, project } = await createProject();
    expectOk(await addEntity(project, 'main', { id: 'root' }));
    expectOk(await addEntity(project, 'main', { id: 'c1', parent: 'root' }));
    expectOk(await removeEntity(project, 'main', 'c1'));
    expect(entitiesOf(fs, 'scenes/main.scene.json').map((entity) => entity['id'])).toEqual(['root']);
  });
});

describe('组件操作', () => {
  test('listComponents：type + JSON Schema + 来源文件', async () => {
    const list = listComponents(await catalog());
    expect(list.map((item) => item.type)).toEqual(['health', 'script', 'sprite']);
    const health = list.find((item) => item.type === 'health');
    expect(health?.file).toBe('mem/0.ts');
    expect(health?.schema['properties']?.['max']).toBeDefined();
  });

  test('addComponent：只落盘显式给出的字段（不补默认值）', async () => {
    const { fs, project } = await createProject();
    expectOk(await addEntity(project, 'main', { id: 'player' }));

    const result = expectOk(
      await addComponent(project, 'main', 'player', 'health', { max: 120 }, { catalog: await catalog() }),
    );
    expect(result.changedFiles).toEqual(['scenes/main.scene.json']);

    const entity = entitiesOf(fs, 'scenes/main.scene.json')[0];
    expect(entity?.['components']).toEqual({ health: { max: 120 } });
    // 默认值 regen 不会被写进场景文件
    expect(JSON.stringify(entity)).not.toContain('regen');

    // 可回滚
    expectOk(await project.rollback(result.operationId));
    expect(entitiesOf(fs, 'scenes/main.scene.json')[0]?.['components']).toBeUndefined();
  });

  test('addComponent：组件类型未注册 → COMPONENT_NOT_FOUND + hint 列出可用类型', async () => {
    const { fs, project } = await createProject();
    expectOk(await addEntity(project, 'main', { id: 'player' }));
    const before = fs.snapshot();

    const errors = expectFail(
      await addComponent(project, 'main', 'player', 'mana', { max: 1 }, { catalog: await catalog() }),
    );
    expect(errors[0]?.code).toBe('COMPONENT_NOT_FOUND');
    expect(errors[0]?.path).toBe('scenes/main.scene.json');
    expect(errors[0]?.pointer).toBe('/entities/0/components/mana');
    expect(errors[0]?.hint).toContain('health');
    expect(fs.snapshot()).toEqual(before);
  });

  test('addComponent：实例违反 schema（类型 / 必填 / 范围）→ SCHEMA_VIOLATION', async () => {
    const { fs, project } = await createProject();
    expectOk(await addEntity(project, 'main', { id: 'player' }));
    const before = fs.snapshot();

    const missing = expectFail(await addComponent(project, 'main', 'player', 'health', {}, { catalog: await catalog() }));
    expect(missing[0]?.code).toBe('SCHEMA_VIOLATION');
    expect(missing[0]?.pointer).toBe('/entities/0/components/health/max');

    const wrongType = expectFail(
      await addComponent(project, 'main', 'player', 'health', { max: 'x' }, { catalog: await catalog() }),
    );
    expect(wrongType[0]?.code).toBe('SCHEMA_VIOLATION');

    const outOfRange = expectFail(
      await addComponent(project, 'main', 'player', 'health', { max: 0 }, { catalog: await catalog() }),
    );
    expect(outOfRange[0]?.code).toBe('SCHEMA_VIOLATION');

    expect(fs.snapshot()).toEqual(before);
  });

  test('addComponent：schema 外的字段即报错（不静默丢弃）', async () => {
    const { fs, project } = await createProject();
    expectOk(await addEntity(project, 'main', { id: 'player' }));
    const before = fs.snapshot();

    const errors = expectFail(
      await addComponent(project, 'main', 'player', 'health', { max: 10, unknown: 1 }, { catalog: await catalog() }),
    );
    expect(errors[0]?.code).toBe('SCHEMA_VIOLATION');
    expect(errors[0]?.pointer).toBe('/entities/0/components/health/unknown');
    expect(fs.snapshot()).toEqual(before);
  });

  test('addComponent：组件实例不是对象 → SCHEMA_VIOLATION', async () => {
    const { project } = await createProject();
    expectOk(await addEntity(project, 'main', { id: 'player' }));
    const errors = expectFail(await addComponent(project, 'main', 'player', 'health', 42, { catalog: await catalog() }));
    expect(errors[0]?.code).toBe('SCHEMA_VIOLATION');
  });

  test('addComponent：同一实体上同类型组件重复 → ID_CONFLICT', async () => {
    const { fs, project } = await createProject();
    expectOk(await addEntity(project, 'main', { id: 'player' }));
    expectOk(await addComponent(project, 'main', 'player', 'health', { max: 1 }, { catalog: await catalog() }));
    const before = fs.snapshot();

    const errors = expectFail(
      await addComponent(project, 'main', 'player', 'health', { max: 2 }, { catalog: await catalog() }),
    );
    expect(errors[0]?.code).toBe('ID_CONFLICT');
    expect(fs.snapshot()).toEqual(before);
  });

  test('addComponent：props 里只写 path 不写 uid 的引用被拒绝', async () => {
    const { fs, project } = await createProject();
    expectOk(await addEntity(project, 'main', { id: 'player' }));
    const before = fs.snapshot();

    const errors = expectFail(
      await addComponent(
        project,
        'main',
        'player',
        'sprite',
        { asset: { path: 'assets/imported/p.webp' } },
        { catalog: await catalog() },
      ),
    );
    expect(errors[0]?.code).toBe('VALIDATION_FAILED');
    expect(errors[0]?.pointer).toBe('/entities/0/components/sprite/asset');
    expect(errors[0]?.hint).toContain('uid');
    expect(fs.snapshot()).toEqual(before);
  });

  test('addComponent：实体不存在 → ENTITY_NOT_FOUND', async () => {
    const { project } = await createProject();
    const errors = expectFail(
      await addComponent(project, 'main', 'ghost', 'health', { max: 1 }, { catalog: await catalog() }),
    );
    expect(errors[0]?.code).toBe('ENTITY_NOT_FOUND');
  });

  test('updateComponent：Patch 作用于组件实例对象', async () => {
    const { fs, project } = await createProject();
    expectOk(await addEntity(project, 'main', { id: 'player' }));
    expectOk(await addComponent(project, 'main', 'player', 'health', { max: 100 }, { catalog: await catalog() }));

    expectOk(
      await updateComponent(project, 'main', 'player', 'health', [{ op: 'replace', path: '/max', value: 150 }], {
        catalog: await catalog(),
      }),
    );
    expect(entitiesOf(fs, 'scenes/main.scene.json')[0]?.['components']).toEqual({ health: { max: 150 } });
  });

  test('updateComponent：test 失败 / Patch 后违反 schema → 零写入', async () => {
    const { fs, project } = await createProject();
    expectOk(await addEntity(project, 'main', { id: 'player' }));
    expectOk(await addComponent(project, 'main', 'player', 'health', { max: 100 }, { catalog: await catalog() }));
    const before = fs.snapshot();

    const testFailed = expectFail(
      await updateComponent(project, 'main', 'player', 'health', [{ op: 'test', path: '/max', value: 1 }], {
        catalog: await catalog(),
      }),
    );
    expect(testFailed[0]?.code).toBe('VALIDATION_FAILED');
    expect(testFailed[0]?.message).toContain('TEST_FAILED');

    const invalid = expectFail(
      await updateComponent(project, 'main', 'player', 'health', [{ op: 'replace', path: '/max', value: 'x' }], {
        catalog: await catalog(),
      }),
    );
    expect(invalid[0]?.code).toBe('SCHEMA_VIOLATION');

    const extra = expectFail(
      await updateComponent(project, 'main', 'player', 'health', [{ op: 'add', path: '/nope', value: 1 }], {
        catalog: await catalog(),
      }),
    );
    expect(extra[0]?.code).toBe('SCHEMA_VIOLATION');
    expect(extra[0]?.pointer).toBe('/entities/0/components/health/nope');

    expect(fs.snapshot()).toEqual(before);
  });

  test('updateComponent / removeComponent：实体上没有该组件 → COMPONENT_NOT_FOUND', async () => {
    const { fs, project } = await createProject();
    expectOk(await addEntity(project, 'main', { id: 'player' }));
    const before = fs.snapshot();

    const updateErrors = expectFail(
      await updateComponent(project, 'main', 'player', 'health', [{ op: 'add', path: '/max', value: 1 }], {
        catalog: await catalog(),
      }),
    );
    expect(updateErrors[0]?.code).toBe('COMPONENT_NOT_FOUND');

    const removeErrors = expectFail(await removeComponent(project, 'main', 'player', 'health'));
    expect(removeErrors[0]?.code).toBe('COMPONENT_NOT_FOUND');
    expect(fs.snapshot()).toEqual(before);
  });

  test('removeComponent：移除最后一个组件时连 components 字段一起省略，可回滚', async () => {
    const { fs, project } = await createProject();
    expectOk(await addEntity(project, 'main', { id: 'player' }));
    expectOk(await addComponent(project, 'main', 'player', 'health', { max: 100 }, { catalog: await catalog() }));

    const result = expectOk(await removeComponent(project, 'main', 'player', 'health'));
    expect(entitiesOf(fs, 'scenes/main.scene.json')[0]?.['components']).toBeUndefined();

    expectOk(await project.rollback(result.operationId));
    expect(entitiesOf(fs, 'scenes/main.scene.json')[0]?.['components']).toEqual({ health: { max: 100 } });
  });
});

describe('操作日志：每个写操作都可回滚、日志可查', () => {
  test('createScene / addEntity / addComponent / updateScene 都能按 operationId 回滚', async () => {
    const { fs, project } = await createProject();
    const initial = fs.snapshot();

    const created = expectOk(await createScene(project, { id: 'village', name: '江南' }));
    const entity = expectOk(await addEntity(project, 'village', { id: 'player' }));
    const component = expectOk(
      await addComponent(project, 'village', 'player', 'health', { max: 10 }, { catalog: await catalog() }),
    );
    const renamed = expectOk(
      await updateScene(project, 'village', [{ op: 'replace', path: '/name', value: '江南小镇' }], {
        catalog: await catalog(),
      }),
    );

    const ids = [created.operationId, entity.operationId, component.operationId, renamed.operationId];
    expect(new Set(ids).size).toBe(4);
    expect(oplogIds(fs)).toEqual(expect.arrayContaining(ids));

    // 逆序回滚，回到最初状态（操作日志本身不在比对范围内：回滚也会追加日志）
    for (const id of [...ids].reverse()) {
      expectOk(await project.rollback(id));
    }
    const after = fs.snapshot();
    for (const path of Object.keys(initial)) {
      if (path.startsWith('.vento/oplog')) {
        continue;
      }
      expect(after[path]).toBe(initial[path]);
    }
    expect(after['scenes/village.scene.json']).toBeUndefined();
    expect(uidEntries(fs).map((entry) => entry.path)).toEqual(['scenes/main.scene.json']);
  });

  test('失败的操作不产生任何磁盘写入，也不进操作日志', async () => {
    const { fs, project } = await createProject();
    const before = fs.snapshot();
    const idsBefore = oplogIds(fs);

    expectFail(await createScene(project, { id: 'main' }));
    expectFail(await addEntity(project, 'main', { id: 'a', parent: 'ghost' }));
    expectFail(await updateScene(project, 'main', [{ op: 'test', path: '/id', value: 'x' }]));
    expectFail(await addComponent(project, 'main', 'ghost', 'health', { max: 1 }, { catalog: await catalog() }));

    expect(fs.snapshot()).toEqual(before);
    expect(oplogIds(fs)).toEqual(idsBefore);
  });

  test('写入是规范化 JSON（key 顺序来自 Schema），二次读取无漂移', async () => {
    const { fs, project } = await createProject();
    expectOk(await addEntity(project, 'main', { id: 'player', name: '玩家' }));
    const text = fs.snapshot()['scenes/main.scene.json'] ?? '';

    const reopened = await openProject(fs);
    const file = reopened.getModel().files.get('scenes/main.scene.json');
    expect(file?.canonical).toBe(true);
    expect(file?.text).toBe(text);
  });
});

describe('patch 失败零写入（跨操作）', () => {
  test('patch 失败后场景文件与 UID 表都不变', async () => {
    const { fs, project } = await createProject();
    expectOk(await createScene(project, { id: 'village' }));
    const before = fs.snapshot();

    expectFail(
      await updateScene(project, 'village', [
        { op: 'add', path: '/entities/-', value: { id: 'a' } },
        { op: 'add', path: '/entities/-', value: { id: 'a' } },
      ]),
    );
    expect(fs.snapshot()).toEqual(before);
  });

  test('patch 非法指针不抛异常', async () => {
    const { project } = await createProject();
    const result = await updateScene(project, 'main', [{ op: 'remove', path: 'name' }]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors[0]?.message).toContain('INVALID_POINTER');
    }
  });

  test('patch 类型保持：更新实体顺序（move）', async () => {
    const { fs, project } = await createProject();
    expectOk(await addEntity(project, 'main', { id: 'a' }));
    expectOk(await addEntity(project, 'main', { id: 'b' }));

    expectOk(await updateScene(project, 'main', [{ op: 'move', from: '/entities/0', path: '/entities/1' }]));
    expect(entitiesOf(fs, 'scenes/main.scene.json').map((entity) => entity['id'])).toEqual(['b', 'a']);
  });
});

describe('组件类型在 catalog 中不合法时的行为', () => {
  test('catalog 为空时新增组件 → COMPONENT_NOT_FOUND', async () => {
    const { fs, project } = await createProject();
    expectOk(await addEntity(project, 'main', { id: 'player' }));
    const before = fs.snapshot();

    const empty = createComponentCatalog([], { metaSchema: await metaSchema() });
    const errors = expectFail(
      await addComponent(project, 'main', 'player', 'health', { max: 1 }, { catalog: empty.catalog }),
    );
    expect(errors[0]?.code).toBe('COMPONENT_NOT_FOUND');
    expect(fs.snapshot()).toEqual(before);
  });
});

describe('与既有 Project 操作共存', () => {
  test('场景写操作后 format / fixRefs 仍可工作，且不再产生改动', async () => {
    const { fs, project } = await createProject();
    expectOk(await addEntity(project, 'main', { id: 'player' }));

    const format = expectOk(await project.format());
    expect(format.operationId).toBe('');
    const fix = expectOk(await project.fixRefs());
    expect(fix.operationId).toBe('');
    expect(fs.listTempFiles()).toEqual([]);
  });
});

describe('未使用的类型导出（保证签名可用）', () => {
  test('OperationResult 的 operationId 可用于 rollback', async () => {
    const { project } = await createProject();
    const result: OperationResult = await createScene(project, { id: 'typed' });
    if (!result.ok) {
      throw new Error('expected ok');
    }
    expect(result.kind).toBe('scene.create');
    expect(result.operationId).toMatch(/^op-\d{6}$/);
  });

  test('JsonPatchOp 可直接构造', () => {
    const ops: JsonPatchOp[] = [{ op: 'test', path: '/a', value: 1 }];
    expect(ops).toHaveLength(1);
  });
});
