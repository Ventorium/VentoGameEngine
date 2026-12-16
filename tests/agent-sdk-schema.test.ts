import { describe, expect, test } from 'bun:test';
import { fileURLToPath } from 'node:url';

import {
  compileSchema,
  isSchemaError,
  SchemaError,
  SchemaRegistry,
  SUPPORTED_DIALECT,
  validate,
  type JsonSchemaNode,
  type SchemaIssue,
} from '../packages/agent-sdk/src/index';

const SPECS_DIR = fileURLToPath(new URL('../specs/', import.meta.url));

function paths(issues: readonly SchemaIssue[]): string[] {
  return issues.map((issue) => issue.path);
}

async function loadRegistry(): Promise<SchemaRegistry> {
  return SchemaRegistry.load(SPECS_DIR);
}

describe('Schema 校验器：基础关键字', () => {
  test('type 正反例（含类型数组）', () => {
    expect(validate('x', { type: 'string' })).toEqual([]);
    expect(paths(validate(1, { type: 'string' }))).toEqual(['']);
    expect(validate(1, { type: 'integer' })).toEqual([]);
    expect(paths(validate(1.5, { type: 'integer' }))).toEqual(['']);
    expect(validate(null, { type: 'null' })).toEqual([]);
    expect(validate([], { type: 'array' })).toEqual([]);
    expect(validate({}, { type: 'object' })).toEqual([]);
    expect(paths(validate([], { type: 'object' }))).toEqual(['']);
    expect(validate(null, { type: ['string', 'null'] })).toEqual([]);
    expect(paths(validate(1, { type: ['string', 'null'] }))).toEqual(['']);
  });

  test('const / enum', () => {
    expect(validate('a', { const: 'a' })).toEqual([]);
    expect(paths(validate('b', { const: 'a' }))).toEqual(['']);
    expect(validate(2, { enum: [1, 2, 3] })).toEqual([]);
    expect(paths(validate(4, { enum: [1, 2, 3] }))).toEqual(['']);
    expect(validate(null, { enum: [null, 1] })).toEqual([]);
  });

  test('properties / required / additionalProperties', () => {
    const schema: JsonSchemaNode = {
      type: 'object',
      properties: { a: { type: 'string' }, b: { type: 'number' } },
      required: ['a'],
      additionalProperties: false,
    };
    expect(validate({ a: 'x' }, schema)).toEqual([]);
    expect(paths(validate({}, schema))).toEqual(['/a']);
    expect(paths(validate({ a: 'x', b: 'y' }, schema))).toEqual(['/b']);
    expect(paths(validate({ a: 'x', c: 1 }, schema))).toEqual(['/c']);
    expect(validate({ a: 'x', c: 1 }, { ...schema, additionalProperties: true })).toEqual([]);
    expect(
      paths(validate({ a: 'x', c: 'nope' }, { ...schema, additionalProperties: { type: 'number' } })),
    ).toEqual(['/c']);
  });

  test('items / minItems / maxItems / uniqueItems', () => {
    const schema: JsonSchemaNode = {
      type: 'array',
      items: { type: 'number' },
      minItems: 1,
      maxItems: 2,
      uniqueItems: true,
    };
    expect(validate([1], schema)).toEqual([]);
    expect(paths(validate([], schema))).toEqual(['']);
    expect(paths(validate([1, 2, 3], schema))).toEqual(['']);
    expect(paths(validate([1, 1], schema))).toEqual(['']);
    expect(paths(validate([1, 'x'], schema))).toEqual(['/1']);
  });

  test('数值边界', () => {
    expect(validate(5, { minimum: 5, maximum: 5 })).toEqual([]);
    expect(paths(validate(4, { minimum: 5 }))).toEqual(['']);
    expect(paths(validate(6, { maximum: 5 }))).toEqual(['']);
    expect(validate(6, { exclusiveMinimum: 5 })).toEqual([]);
    expect(paths(validate(5, { exclusiveMinimum: 5 }))).toEqual(['']);
    expect(paths(validate(5, { exclusiveMaximum: 5 }))).toEqual(['']);
  });

  test('字符串长度与 pattern（长度按码点计）', () => {
    expect(validate('abc', { minLength: 3, maxLength: 3 })).toEqual([]);
    expect(paths(validate('ab', { minLength: 3 }))).toEqual(['']);
    expect(paths(validate('abcd', { maxLength: 3 }))).toEqual(['']);
    expect(validate('😀', { minLength: 1, maxLength: 1 })).toEqual([]);
    expect(paths(validate('😀', { maxLength: 0 }))).toEqual(['']);
    expect(validate('a1b2c3d4', { pattern: '^[0-9a-f]{8}$' })).toEqual([]);
    expect(paths(validate('A1B2C3D4', { pattern: '^[0-9a-f]{8}$' }))).toEqual(['']);
  });

  test('oneOf / anyOf / allOf', () => {
    expect(validate(1, { oneOf: [{ type: 'number' }, { type: 'string' }] })).toEqual([]);
    expect(paths(validate(true, { oneOf: [{ type: 'number' }, { type: 'string' }] }))).toEqual(['']);
    // 两个分支都匹配 → oneOf 失败
    expect(paths(validate(1, { oneOf: [{ type: 'number' }, { minimum: 0 }] }))).toEqual(['']);
    expect(validate(1, { anyOf: [{ type: 'string' }, { type: 'number' }] })).toEqual([]);
    expect(paths(validate(true, { anyOf: [{ type: 'string' }, { type: 'number' }] }))).toEqual(['']);
    expect(validate({ a: 'x', b: 1 }, { allOf: [{ required: ['a'] }, { required: ['b'] }] })).toEqual([]);
    expect(paths(validate({ a: 'x' }, { allOf: [{ required: ['a'] }, { required: ['b'] }] }))).toEqual(['/b']);
  });

  test('注解关键字不影响校验结果', () => {
    const schema: JsonSchemaNode = {
      type: 'string',
      title: 'T',
      description: 'D',
      default: 'x',
      deprecated: true,
      examples: ['x'],
      version: 1,
    };
    expect(validate('y', schema)).toEqual([]);
  });
});

describe('Schema 校验器：JSON Pointer 路径', () => {
  test('嵌套路径符合 RFC 6901', async () => {
    const registry = await loadRegistry();
    const schema = registry.get('scene.schema.json');
    // 场景 Schema 只保证 components 的值是 object，组件实例内部由 Validator 结合注册表校验。
    const issues = schema.validate({
      version: 1,
      id: 'main',
      entities: [{ id: 'player', components: { sprite: { asset: { uid: 'a1b2c3d4', path: 'x' } } } }],
    });
    expect(issues).toEqual([]);

    // 组件级 Schema（后续 Validator 会这样组合）：路径必须是 /entities/0/components/sprite/asset
    const componentSchema: JsonSchemaNode = {
      type: 'object',
      properties: {
        entities: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              components: {
                type: 'object',
                properties: {
                  sprite: {
                    type: 'object',
                    properties: { asset: { $ref: './asset-ref.schema.json' } },
                    required: ['asset'],
                  },
                },
                additionalProperties: true,
              },
            },
          },
        },
      },
    };
    const deep = compileSchema(componentSchema, { id: 'composed.schema.json', resolveRef: registry.resolveRef });
    const deepIssues = deep.validate({
      entities: [{ components: { sprite: { asset: { uid: 'a1b2c3d4', path: 42 } } } }],
    });
    expect(paths(deepIssues)).toEqual(['/entities/0/components/sprite/asset/path']);
    expect(deepIssues[0]?.code).toBe('SCHEMA_VIOLATION');
    expect(deepIssues[0]?.schemaPath).toBe('/properties/entities/items/properties/components/properties/sprite/properties/asset/$ref/properties/path/type');
  });

  test('key 含 / 与 ~ 时正确转义', () => {
    const issues = validate({ 'a/b': 1, 'c~d': 2 }, { type: 'object', properties: { 'a/b': { type: 'string' }, 'c~d': { type: 'string' } } });
    expect(paths(issues)).toEqual(['/a~1b', '/c~0d']);
  });

  test('根路径为空串', () => {
    expect(paths(validate(1, { type: 'string' }))).toEqual(['']);
  });
});

describe('Schema 校验器：不支持的关键字必须显式失败', () => {
  test('未知关键字在编译期抛 SchemaError，带文件 + Pointer + 关键字', () => {
    let caught: unknown;
    try {
      compileSchema(
        { type: 'object', properties: { a: { type: 'string', minLength: 1, format: 'email' } } },
        { id: 'x.schema.json' },
      );
    } catch (error) {
      caught = error;
    }
    expect(isSchemaError(caught)).toBe(true);
    const error = caught as SchemaError;
    expect(error.code).toBe('SCHEMA_UNSUPPORTED_KEYWORD');
    expect(error.keyword).toBe('format');
    expect(error.schemaId).toBe('x.schema.json');
    expect(error.schemaPath).toBe('/properties/a/format');
    expect(error.message).toContain('x.schema.json#/properties/a/format');
    expect(error.message).toContain('format');
  });

  test('不支持的顶层关键字同样报错', () => {
    expect(() => compileSchema({ type: 'object', not: {} })).toThrow(SchemaError);
    expect(() => compileSchema({ type: 'object', if: {}, then: {} })).toThrow(SchemaError);
  });

  test('非法取值报错（未知 type 名 / 非法规格）', () => {
    expect(() => compileSchema({ type: 'strng' })).toThrow(SchemaError);
    expect(() => compileSchema({ $schema: 'http://json-schema.org/draft-07/schema#' })).toThrow(SchemaError);
    expect(() => compileSchema({ pattern: '[' })).toThrow(SchemaError);
    expect(() => compileSchema({ minimum: 'x' })).toThrow(SchemaError);
  });

  test('boolean schema 不支持', () => {
    expect(() => compileSchema(true)).toThrow(SchemaError);
  });

  test('$ref 节点不能与约束关键字同用', () => {
    expect(() => compileSchema({ $ref: '#/$defs/a', type: 'string', $defs: { a: {} } })).toThrow(
      SchemaError,
    );
  });

  test('数据有问题不抛异常，只有 Schema 有问题才抛', () => {
    expect(() => validate(1, { type: 'string' })).not.toThrow();
  });
});

describe('Schema 校验器：$ref 解析', () => {
  test('本地 JSON Pointer', () => {
    const schema: JsonSchemaNode = {
      type: 'object',
      properties: { ref: { $ref: '#/$defs/name' } },
      $defs: { name: { type: 'string', minLength: 2 } },
    };
    expect(validate({ ref: 'ok' }, schema)).toEqual([]);
    expect(paths(validate({ ref: 'x' }, schema))).toEqual(['/ref']);
  });

  test('根自引用（递归 Schema）合法', () => {
    const schema: JsonSchemaNode = {
      type: 'object',
      properties: { children: { type: 'array', items: { $ref: '#' } } },
    };
    expect(validate({ children: [{ children: [] }] }, schema)).toEqual([]);
    expect(paths(validate({ children: [{ children: 1 }] }, schema))).toEqual(['/children/0/children']);
  });

  test('跨文件相对路径引用（registry）', async () => {
    const registry = await loadRegistry();
    const scene = registry.get('scene.schema.json');
    expect(scene.validate({ version: 1, id: 'main' })).toEqual([]);
    const issues = scene.validate({ version: 1, id: 'main', environment: { uid: 'a1b2c3d4' } });
    expect(paths(issues)).toEqual(['/environment/path']);
  });

  test('网络 URI 引用被拒绝', async () => {
    const registry = await loadRegistry();
    registry.register('bad.schema.json', { $ref: 'https://example.com/x.schema.json' });
    expect(() => registry.get('bad.schema.json')).toThrow(SchemaError);
  });

  test('引用不存在的文件报错', async () => {
    const registry = await loadRegistry();
    registry.register('bad.schema.json', { $ref: './missing.schema.json' });
    let caught: unknown;
    try {
      registry.get('bad.schema.json');
    } catch (error) {
      caught = error;
    }
    expect((caught as SchemaError).code).toBe('SCHEMA_REF_UNRESOLVED');
  });

  test('无 registry 时跨文件引用给出明确错误', () => {
    expect(() => compileSchema({ $ref: './asset-ref.schema.json' }, { id: 'x.schema.json' })).toThrow(
      SchemaError,
    );
  });

  test('循环引用：纯 $ref 链', async () => {
    const registry = await loadRegistry();
    registry.register('a.schema.json', { $ref: './b.schema.json' });
    registry.register('b.schema.json', { $ref: './a.schema.json' });
    let caught: unknown;
    try {
      registry.get('a.schema.json');
    } catch (error) {
      caught = error;
    }
    expect(isSchemaError(caught)).toBe(true);
    expect((caught as SchemaError).code).toBe('SCHEMA_REF_CYCLE');
  });

  test('循环引用：自引用', () => {
    let caught: unknown;
    try {
      compileSchema({ $ref: '#' });
    } catch (error) {
      caught = error;
    }
    expect((caught as SchemaError).code).toBe('SCHEMA_REF_CYCLE');
  });
});

describe('SchemaRegistry 与 specs/', () => {
  test('加载 specs/ 全部 Schema 且全部可编译', async () => {
    const registry = await loadRegistry();
    expect(registry.listIds()).toEqual([
      'ads.schema.json',
      'asset-ref.schema.json',
      'bundle.schema.json',
      'component-schema.schema.json',
      'env.schema.json',
      'project.schema.json',
      'resource.schema.json',
      'scene.schema.json',
      'uids.schema.json',
    ]);
    for (const id of registry.listIds()) {
      expect(registry.get(id).id).toBe(id);
    }
  });

  test('未注册的 Schema 抛 SCHEMA_NOT_FOUND', async () => {
    const registry = await loadRegistry();
    let caught: unknown;
    try {
      registry.get('nope.schema.json');
    } catch (error) {
      caught = error;
    }
    expect((caught as SchemaError).code).toBe('SCHEMA_NOT_FOUND');
  });

  test('每个 specs Schema 都声明了 version 与 draft 2020-12', async () => {
    const registry = await loadRegistry();
    for (const id of registry.listIds()) {
      const document = registry.getDocument(id) as { $schema?: string; version?: number };
      expect(document.$schema).toBe(SUPPORTED_DIALECT);
      expect(typeof document.version).toBe('number');
    }
  });

  test('vento.project.json 正反例', async () => {
    const registry = await loadRegistry();
    const schema = registry.get('project.schema.json');
    expect(
      schema.validate({
        vento: '0.1',
        id: 'wuxia-village',
        name: '江南小镇',
        entry: { uid: 'a1b2c3d4', path: 'scenes/main.scene.json' },
        platforms: { wechat: { backend: 'webgl2', minFeatureLevel: 0, subpackages: ['bundles/c1.bundle.json'] } },
        services: ['account', 'ads'],
        quality: { targetFPS: 60 },
        extensions: {},
      }),
    ).toEqual([]);
    const issues = schema.validate({ vento: '0.1', id: 'wuxia-village', name: 'x', entry: { uid: 'A1B2C3D4', path: 'p' } });
    expect(paths(issues)).toEqual(['/entry/uid']);
  });

  test('asset-ref 要求 uid + path 双轨', async () => {
    const registry = await loadRegistry();
    const schema = registry.get('asset-ref.schema.json');
    expect(schema.validate({ uid: 'a1b2c3d4', path: 'assets/x.webp' })).toEqual([]);
    expect(paths(schema.validate({ path: 'assets/x.webp' }))).toEqual(['/uid']);
    expect(paths(schema.validate({ uid: 'a1b2c3d4' }))).toEqual(['/path']);
    expect(paths(schema.validate({ uid: 'a1b2c3d4', path: 'p', extra: 1 }))).toEqual(['/extra']);
  });

  test('scene 的 components 只保证是 object', async () => {
    const registry = await loadRegistry();
    const schema = registry.get('scene.schema.json');
    expect(
      schema.validate({
        version: 1,
        id: 'village',
        entities: [{ id: 'player', parent: null, components: { sprite: { anything: true } } }],
      }),
    ).toEqual([]);
    const issues = schema.validate({
      version: 1,
      id: 'village',
      entities: [{ id: 'player', components: { sprite: 1 } }],
    });
    expect(paths(issues)).toEqual(['/entities/0/components/sprite']);
  });

  test('bundle / env / resource 基类', async () => {
    const registry = await loadRegistry();
    expect(
      registry.get('bundle.schema.json').validate({
        version: 1,
        id: 'chapter1',
        name: '第一章',
        delivery: 'remote',
        priority: 1,
        includes: [{ uid: 'a1b2c3d4', path: 'assets/imported/characters/player.webp' }],
        preloadWith: null,
      }),
    ).toEqual([]);
    expect(
      registry.get('env.schema.json').validate({
        version: 1,
        id: 'village-morning',
        name: '清晨',
        time: { hour: 8, minute: 30, day: 1, season: 'spring' },
        weather: { type: 'rain', intensity: 0.6, wind: { direction: [1, 0], speed: 2 } },
        lighting: { preset: 'overcast-soft' },
        atmosphere: { fog: 0.3 },
      }),
    ).toEqual([]);
    expect(
      registry.get('resource.schema.json').validate({
        version: 1,
        id: 'skill-tiangang',
        name: '天罡剑法',
        type: 'attack',
        cost: { mp: 12 },
        power: 180,
      }),
    ).toEqual([]);
    expect(paths(registry.get('bundle.schema.json').validate({ id: 'x', name: 'y' }))).toEqual(['/version']);
  });

  test('component-schema 元 Schema 与 packages/scene 的 JsonSchema 形状兼容', async () => {
    const registry = await loadRegistry();
    const meta = registry.get('component-schema.schema.json');
    // packages/scene/src/component.ts 的 JsonSchema 接口全部关键字
    const healthSchema: JsonSchemaNode = {
      type: 'object',
      description: '生命值',
      properties: {
        hp: { type: 'number', minimum: 0, maximum: 999, default: 10, description: '当前生命' },
        maxHp: { type: 'number', minimum: 1 },
        tag: { type: 'string', enum: ['a', 'b'] },
        flags: { type: 'array', items: { type: 'boolean' } },
        mixed: { type: ['string', 'null'] },
      },
      required: ['hp', 'maxHp'],
      additionalProperties: false,
    };
    expect(meta.validate(healthSchema)).toEqual([]);
    expect(paths(meta.validate({ ...healthSchema, min: 1 }))).toEqual(['/min']);
    expect(paths(meta.validate({ ...healthSchema, properties: { hp: { type: 'strng' } } }))).toEqual([
      '/properties/hp/type',
    ]);
  });

  test('uids.json 形态', async () => {
    const registry = await loadRegistry();
    const schema = registry.get('uids.schema.json');
    expect(
      schema.validate({ version: 1, entries: [{ uid: 'a1b2c3d4', path: 'assets/imported/player.webp' }] }),
    ).toEqual([]);
    expect(paths(schema.validate({ version: 1, entries: [{ uid: 'zz', path: 'x' }] }))).toEqual([
      '/entries/0/uid',
    ]);
  });
});
