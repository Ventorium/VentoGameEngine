import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import {
  ComponentError,
  createComponentCatalog,
  isComponentDefinition,
  loadComponentCatalog,
  type ComponentCatalog,
  type ComponentDefinition,
  type ComponentIssue,
} from '../packages/agent-sdk/src/components';

const SPECS_DIR = fileURLToPath(new URL('../specs/', import.meta.url));

function fixture(...segments: readonly string[]): string {
  return fileURLToPath(new URL(`./fixtures/components/${segments.join('/')}`, import.meta.url));
}

async function loadMetaSchema(): Promise<unknown> {
  return JSON.parse(await readFile(`${SPECS_DIR}component-schema.schema.json`, 'utf8')) as unknown;
}

function codes(issues: readonly ComponentIssue[]): string[] {
  return issues.map((issue) => issue.code);
}

function paths(issues: readonly ComponentIssue[]): string[] {
  return issues.map((issue) => issue.path);
}

function definition(overrides: Partial<ComponentDefinition> & { readonly type: string }): ComponentDefinition {
  return {
    schema: { type: 'object', properties: { hp: { type: 'number', default: 10 } } },
    defaults: { hp: 10 },
    ...overrides,
  };
}

async function catalogOf(definitions: readonly ComponentDefinition[]): Promise<ComponentCatalog> {
  const result = createComponentCatalog(
    definitions.map((item, index) => ({ file: `mem/${index}.ts`, definition: item })),
    { metaSchema: await loadMetaSchema() },
  );
  expect(result.issues).toEqual([]);
  return result.catalog;
}

describe('组件定义的结构识别', () => {
  test('type + schema + defaults 才算组件定义', () => {
    expect(isComponentDefinition({ type: 'a', schema: {}, defaults: {} })).toBe(true);
    expect(isComponentDefinition({ type: '', schema: {}, defaults: {} })).toBe(false);
    expect(isComponentDefinition({ type: 'a', schema: {}, defaults: [] })).toBe(false);
    expect(isComponentDefinition({ type: 'a', schema: [] })).toBe(false);
    expect(isComponentDefinition({ hello: 'world' })).toBe(false);
    expect(isComponentDefinition(null)).toBe(false);
  });
});

describe('loadComponentCatalog：目录加载', () => {
  test('合法目录：按 type 索引，零 issue', async () => {
    const { catalog, issues } = await loadComponentCatalog({
      dir: fixture('valid'),
      metaSchema: await loadMetaSchema(),
    });
    expect(issues).toEqual([]);
    expect(catalog.size).toBe(1);
    expect(catalog.list().map((entry) => entry.type)).toEqual(['health']);
    expect(catalog.get('health')?.file.endsWith('valid/health.ts')).toBe(true);
  });

  test('目录不存在：合法，零组件', async () => {
    const { catalog, issues } = await loadComponentCatalog({
      dir: fixture('__does-not-exist__'),
      metaSchema: await loadMetaSchema(),
    });
    expect(catalog.size).toBe(0);
    expect(issues).toEqual([]);
  });

  test('真实项目脚本：import { defineComponent } from "@ventogame/scene" 可直接加载', async () => {
    const { catalog, issues } = await loadComponentCatalog({
      dir: fixture('scene-import'),
      metaSchema: await loadMetaSchema(),
    });
    expect(issues).toEqual([]);
    expect(catalog.list().map((entry) => entry.type)).toEqual(['scene-health']);
    expect(catalog.checkDefinition('scene-health')).toEqual([]);
  });

  test('import 抛错：结构化错误带文件路径与原因', async () => {
    const { catalog, issues } = await loadComponentCatalog({
      dir: fixture('broken'),
      metaSchema: await loadMetaSchema(),
    });
    expect(catalog.size).toBe(0);
    expect(codes(issues)).toEqual(['VALIDATION_FAILED']);
    expect(issues[0]?.file?.endsWith('broken/throws.ts')).toBe(true);
    expect(issues[0]?.message).toContain('组件脚本加载失败');
    expect(issues[0]?.hint).toContain('@ventogame/scene');
  });

  test('导出不是组件定义', async () => {
    const { catalog, issues } = await loadComponentCatalog({
      dir: fixture('not-definition'),
      metaSchema: await loadMetaSchema(),
    });
    expect(catalog.size).toBe(0);
    expect(codes(issues)).toEqual(['VALIDATION_FAILED']);
    expect(issues[0]?.message).toContain('没有导出组件定义');
  });

  test('同一 type 被声明两次：ID_CONFLICT', async () => {
    const { catalog, issues } = await loadComponentCatalog({
      dir: fixture('duplicate'),
      metaSchema: await loadMetaSchema(),
    });
    expect(catalog.size).toBe(1);
    expect(codes(issues)).toEqual(['ID_CONFLICT']);
    expect(issues[0]?.message).toContain('dup');
    expect(issues[0]?.message).toContain('a.ts');
    expect(issues[0]?.message).toContain('b.ts');
  });

  test('schema 不符合元 Schema：报出组件类型 + JSON Pointer', async () => {
    const { catalog, issues } = await loadComponentCatalog({
      dir: fixture('invalid-schema'),
      metaSchema: await loadMetaSchema(),
    });
    expect(catalog.size).toBe(0);
    expect(codes(issues)).toEqual(['SCHEMA_VIOLATION']);
    expect(issues[0]?.type).toBe('bad-schema');
    expect(issues[0]?.path).toBe('/schema/properties/email/format');
  });

  test('schema 写成「字段名 → 字段 Schema」简写：报错并给出可操作 hint', async () => {
    const { issues } = await loadComponentCatalog({
      dir: fixture('property-map'),
      metaSchema: await loadMetaSchema(),
    });
    expect(codes(issues)).toContain('SCHEMA_VIOLATION');
    expect(paths(issues)).toContain('/schema/max');
    expect(issues[0]?.hint).toContain('properties');
  });

  test('importModule 可注入（宿主环境无法解析 @ventogame/* 时的逃生口）', async () => {
    const { catalog, issues } = await loadComponentCatalog({
      dir: fixture('valid'),
      metaSchema: await loadMetaSchema(),
      importModule: async () => ({
        default: {
          type: 'injected',
          schema: { type: 'object', properties: { n: { type: 'number', default: 1 } } },
          defaults: { n: 1 },
        },
      }),
    });
    expect(issues).toEqual([]);
    expect(catalog.list().map((entry) => entry.type)).toEqual(['injected']);
  });
});

describe('ComponentCatalog：查询与 Schema 派生', () => {
  test('require / toJsonSchema 缺失时抛 COMPONENT_NOT_FOUND', async () => {
    const catalog = await catalogOf([definition({ type: 'health' })]);
    expect(catalog.has('health')).toBe(true);
    expect(catalog.has('nope')).toBe(false);
    expect(catalog.get('nope')).toBeUndefined();
    expect(() => catalog.require('nope')).toThrow(ComponentError);
    try {
      catalog.require('nope');
      throw new Error('unreachable');
    } catch (error) {
      expect(error).toBeInstanceOf(ComponentError);
      expect((error as ComponentError).code).toBe('COMPONENT_NOT_FOUND');
      expect((error as ComponentError).hint).toContain('health');
    }
  });

  test('派生 Schema 对未显式声明的对象节点注入 additionalProperties: false', async () => {
    const catalog = await catalogOf([
      definition({
        type: 'health',
        schema: {
          type: 'object',
          properties: {
            max: { type: 'number', default: 100 },
            bag: { type: 'object', properties: { a: { type: 'number' } } },
            free: { type: 'object', additionalProperties: true },
          },
        },
        defaults: { max: 100 },
      }),
    ]);
    const schema = catalog.toJsonSchema('health');
    expect(schema.additionalProperties).toBe(false);
    expect(schema.properties?.['bag']?.additionalProperties).toBe(false);
    expect(schema.properties?.['free']?.additionalProperties).toBe(true);
    // 声明的 schema 本身不被改写
    expect(catalog.require('health').definition.schema.additionalProperties).toBeUndefined();
  });

  test('根 schema 声明非对象类型：VALIDATION_FAILED', async () => {
    const result = createComponentCatalog(
      [{ file: 'mem.ts', definition: { type: 'arr', schema: { type: 'array' }, defaults: {} } }],
      { metaSchema: await loadMetaSchema() },
    );
    expect(result.catalog.size).toBe(0);
    expect(codes(result.issues)).toEqual(['VALIDATION_FAILED']);
    expect(result.issues[0]?.path).toBe('/schema/type');
  });

  test('serialize 不是函数：VALIDATION_FAILED', async () => {
    const result = createComponentCatalog(
      [
        {
          file: 'mem.ts',
          definition: {
            type: 'bad-hook',
            schema: { type: 'object', properties: {} },
            defaults: {},
            serialize: 'nope' as unknown as ComponentDefinition['serialize'],
          },
        },
      ],
      { metaSchema: await loadMetaSchema() },
    );
    expect(codes(result.issues)).toEqual(['VALIDATION_FAILED']);
    expect(result.issues[0]?.path).toBe('/serialize');
  });
});

describe('ComponentCatalog.validateInstance：实例校验', () => {
  test('合法实例零 issue；路径能拼到场景路径上', async () => {
    const catalog = await catalogOf([
      definition({
        type: 'health',
        schema: {
          type: 'object',
          properties: {
            max: { type: 'number', default: 100, minimum: 1 },
            regen: { type: 'number', default: 0 },
          },
          required: ['max'],
        },
      }),
    ]);
    expect(catalog.validateInstance('health', { max: 120, regen: 1 })).toEqual([]);
    expect(
      catalog.validateInstance('health', { max: 120 }, { pathPrefix: '/entities/0/components/health' }),
    ).toEqual([]);

    const issues = catalog.validateInstance(
      'health',
      { max: 0, regen: 'fast' },
      { pathPrefix: '/entities/0/components/health' },
    );
    expect(codes(issues)).toEqual(['SCHEMA_VIOLATION', 'SCHEMA_VIOLATION']);
    expect(paths(issues)).toEqual([
      '/entities/0/components/health/max',
      '/entities/0/components/health/regen',
    ]);
  });

  test('schema 外的字段即报错（additionalProperties 未显式允许）', async () => {
    const catalog = await catalogOf([definition({ type: 'health' })]);
    const issues = catalog.validateInstance('health', { hp: 1, hacked: true });
    expect(codes(issues)).toEqual(['SCHEMA_VIOLATION']);
    expect(issues[0]?.path).toBe('/hacked');
    expect(issues[0]?.message).toContain('not allowed');
  });

  test('空 schema：任何字段都越界', async () => {
    const catalog = await catalogOf([{ type: 'empty', schema: {}, defaults: {} }]);
    expect(catalog.validateInstance('empty', {})).toEqual([]);
    expect(paths(catalog.validateInstance('empty', { anything: 1 }))).toEqual(['/anything']);
  });

  test('缺必填字段 / 实例不是对象 / 未知类型', async () => {
    const catalog = await catalogOf([
      definition({
        type: 'health',
        schema: { type: 'object', properties: { hp: { type: 'number' } }, required: ['hp'] },
        defaults: {},
      }),
    ]);
    expect(paths(catalog.validateInstance('health', {}))).toEqual(['/hp']);
    expect(codes(catalog.validateInstance('health', 'nope'))).toEqual(['SCHEMA_VIOLATION']);
    expect(codes(catalog.validateInstance('missing', {}))).toEqual(['COMPONENT_NOT_FOUND']);
  });
});

describe('ComponentCatalog.resolveProps：默认值补齐', () => {
  test('按 schema 的 default 补齐，不覆盖已有值', async () => {
    const catalog = await catalogOf([
      definition({
        type: 'health',
        schema: {
          type: 'object',
          properties: {
            max: { type: 'number', default: 100 },
            regen: { type: 'number', default: 0 },
            onDeath: { type: 'string', default: '' },
            tags: { type: 'array', items: { type: 'string' }, default: [] },
            nested: { type: 'object', properties: { deep: { type: 'number', default: 7 } } },
          },
        },
        defaults: {},
      }),
    ]);

    // 缺省且无 default 的对象字段不会被凭空创建（只有已存在的对象才会补嵌套默认值）
    expect(catalog.resolveProps('health', {})).toEqual({
      max: 100,
      regen: 0,
      onDeath: '',
      tags: [],
    });
    expect(catalog.resolveProps('health', { max: 5, nested: {} })).toEqual({
      max: 5,
      regen: 0,
      onDeath: '',
      tags: [],
      nested: { deep: 7 },
    });
    // 默认值是深拷贝，不共享可变对象
    const first = catalog.resolveProps('health', {});
    const second = catalog.resolveProps('health', {});
    expect(first['tags']).not.toBe(second['tags']);
  });

  test('未知类型 / 非对象实例抛 ComponentError', async () => {
    const catalog = await catalogOf([definition({ type: 'health' })]);
    expect(() => catalog.resolveProps('nope', {})).toThrow(ComponentError);
    expect(() => catalog.resolveProps('health', 42)).toThrow(ComponentError);
  });
});

describe('ComponentCatalog.checkDefinition：定义一致性', () => {
  test('defaults 的 key 必须 ⊆ schema properties，值必须通过 schema', async () => {
    const { catalog } = await loadComponentCatalog({
      dir: fixture('bad-defaults'),
      metaSchema: await loadMetaSchema(),
    });
    const issues = catalog.checkDefinition('bad-defaults');
    expect(codes(issues)).toEqual(['VALIDATION_FAILED', 'VALIDATION_FAILED']);
    expect(paths(issues)).toEqual(['/defaults/max', '/defaults/secret']);
    expect(issues[1]?.hint).toContain('schema.properties');
  });

  test('合法定义零 issue', async () => {
    const { catalog } = await loadComponentCatalog({
      dir: fixture('valid'),
      metaSchema: await loadMetaSchema(),
    });
    expect(catalog.checkDefinition('health')).toEqual([]);
  });

  test('serialize 往返出现 schema 外的字段：VALIDATION_FAILED', async () => {
    const { catalog } = await loadComponentCatalog({
      dir: fixture('roundtrip'),
      metaSchema: await loadMetaSchema(),
    });
    const issues = catalog.checkDefinition('leaky');
    expect(codes(issues)).toEqual(['VALIDATION_FAILED']);
    expect(issues[0]?.path).toBe('/serialize/internalTimer');
    expect(issues[0]?.hint).toContain('红线 6');
  });

  test('干净的 serialize / deserialize 往返零 issue', async () => {
    const catalog = await catalogOf([
      definition({
        type: 'health',
        deserialize: (data) => (typeof data === 'object' && data !== null ? { ...(data as Record<string, unknown>) } : {}),
        serialize: (props) => ({ hp: props['hp'] }),
      }),
    ]);
    expect(catalog.checkDefinition('health')).toEqual([]);
  });

  test('deserialize / serialize 抛异常：VALIDATION_FAILED', async () => {
    const catalog = await catalogOf([
      definition({
        type: 'boom',
        deserialize: () => {
          throw new Error('nope');
        },
      }),
    ]);
    const issues = catalog.checkDefinition('boom');
    expect(codes(issues)).toEqual(['VALIDATION_FAILED']);
    expect(issues[0]?.path).toBe('/deserialize');
  });

  test('未知类型返回 COMPONENT_NOT_FOUND issue（不抛异常）', async () => {
    const catalog = await catalogOf([definition({ type: 'health' })]);
    expect(codes(catalog.checkDefinition('nope'))).toEqual(['COMPONENT_NOT_FOUND']);
  });
});
