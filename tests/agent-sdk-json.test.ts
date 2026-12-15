import { describe, expect, test } from 'bun:test';
import { fileURLToPath } from 'node:url';

import {
  canonicalStringify,
  CanonicalError,
  formatJson,
  isCanonical,
  parseJsonStrict,
  SchemaRegistry,
  type JsonParseIssue,
  type JsonSchemaNode,
} from '../packages/agent-sdk/src/index';

const SPECS_DIR = fileURLToPath(new URL('../specs/', import.meta.url));

function firstIssue(text: string): JsonParseIssue {
  const result = parseJsonStrict(text);
  if (result.ok) {
    throw new Error('expected parse failure');
  }
  const issue = result.errors[0];
  if (issue === undefined) {
    throw new Error('expected at least one issue');
  }
  return issue;
}

describe('parseJsonStrict：严格解析', () => {
  test('合法 JSON 解析结果与 JSON.parse 一致', () => {
    const text = '{"a":[1,2.5,-3e2,true,false,null],"b":{"c":"d"}}';
    const result = parseJsonStrict(text);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toEqual(JSON.parse(text));
    }
  });

  test('重复 key 被检出（JSON.parse 会静默丢弃）', () => {
    const result = parseJsonStrict('{\n  "a": 1,\n  "a": 2\n}');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]?.code).toBe('JSON_DUPLICATE_KEY');
      expect(result.errors[0]?.line).toBe(3);
      expect(result.errors[0]?.column).toBe(3);
      expect(result.errors[0]?.path).toBe('/a');
    }
    // 对照：JSON.parse 静默接受
    expect(JSON.parse('{"a":1,"a":2}')).toEqual({ a: 2 });
  });

  test('嵌套对象里的重复 key 路径正确', () => {
    const result = parseJsonStrict('{"x":{"y":1,"y":2}}');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors[0]?.path).toBe('/x/y');
    }
  });

  test('语法错误带行号列号', () => {
    const issue = firstIssue('{\n  "a": 1,\n  "b" 2\n}');
    expect(issue.code).toBe('JSON_SYNTAX_ERROR');
    expect(issue.line).toBe(3);
    expect(issue.column).toBe(7);
    expect(issue.message).toContain('":"');
  });

  test('尾部多余内容', () => {
    const issue = firstIssue('{} {}');
    expect(issue.code).toBe('JSON_SYNTAX_ERROR');
    expect(issue.line).toBe(1);
    expect(issue.column).toBe(4);
  });

  test('BOM 被拒绝', () => {
    const issue = firstIssue('\uFEFF{}');
    expect(issue.message).toContain('BOM');
  });

  test('空文件报错', () => {
    expect(parseJsonStrict('').ok).toBe(false);
    expect(parseJsonStrict('   ').ok).toBe(false);
  });

  test('非法数字字面量', () => {
    expect(firstIssue('01').message).toContain('leading zeros');
    expect(firstIssue('1.').message).toContain('expected digit after');
    expect(firstIssue('1e').message).toContain('exponent');
    expect(firstIssue('-').message).toContain('expected digit');
  });

  test('数值越界返回 JSON_NUMBER_OUT_OF_RANGE', () => {
    const result = parseJsonStrict('1e999');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors[0]?.code).toBe('JSON_NUMBER_OUT_OF_RANGE');
    }
  });

  test('字符串转义与控制字符', () => {
    const result = parseJsonStrict('"a\\n\\t\\"\\\\\\/\\u0041\\ud83d\\ude00"');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toBe('a\n\t"\\/\u0041\u{1F600}');
    }
    expect(firstIssue('"a\u0001b"').message).toContain('control character');
    expect(firstIssue('"a\\qb"').message).toContain('invalid escape');
    expect(firstIssue('"abc').message).toContain('unterminated');
  });

  test('未闭合结构与多余逗号', () => {
    expect(firstIssue('{').message).toContain('end of input');
    expect(firstIssue('[1,2').message).toContain('end of input');
    expect(firstIssue('{"a":1,}').message).toContain('property name');
    expect(firstIssue('[1,]').code).toBe('JSON_SYNTAX_ERROR');
  });

  test('__proto__ 作为 key 不会污染原型', () => {
    const result = parseJsonStrict('{"__proto__":{"polluted":true}}');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(Object.prototype.hasOwnProperty.call(result.value, '__proto__')).toBe(true);
      expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    }
  });
});

describe('canonicalStringify：规范化输出', () => {
  const schema: JsonSchemaNode = {
    type: 'object',
    properties: {
      version: { type: 'integer' },
      id: { type: 'string' },
      name: { type: 'string' },
    },
  };

  test('key 顺序取 Schema 声明顺序，额外 key 排后面并按字典序', () => {
    const text = canonicalStringify({ zeta: 1, name: 'n', alpha: 2, id: 'i', version: 1 }, schema);
    expect(text).toBe('{\n  "version": 1,\n  "id": "i",\n  "name": "n",\n  "alpha": 2,\n  "zeta": 1\n}\n');
  });

  test('无 Schema 时全部 key 按字典序', () => {
    expect(canonicalStringify({ b: 1, a: 2 })).toBe('{\n  "a": 2,\n  "b": 1\n}\n');
  });

  test('2 空格缩进、LF 换行、末尾单个换行', () => {
    const text = canonicalStringify({ a: { b: [1, 2] } });
    expect(text).toBe('{\n  "a": {\n    "b": [\n      1,\n      2\n    ]\n  }\n}\n');
    expect(text.endsWith('\n')).toBe(true);
    expect(text.endsWith('\n\n')).toBe(false);
    expect(text.includes('\r')).toBe(false);
  });

  test('空对象/空数组单行', () => {
    expect(canonicalStringify({ a: {}, b: [] })).toBe('{\n  "a": {},\n  "b": []\n}\n');
  });

  test('数字稳定格式：整数不写成 1.0，不使用科学计数法', () => {
    expect(canonicalStringify({ a: 1, b: 1.5, c: -0, d: 1e-7, e: 1e21, f: 123456789012 })).toBe(
      '{\n  "a": 1,\n  "b": 1.5,\n  "c": 0,\n  "d": 0.0000001,\n  "e": 1000000000000000000000,\n  "f": 123456789012\n}\n',
    );
  });

  test('展开后的数字仍能往返还原', () => {
    for (const value of [1e-7, 1e21, 1.5e-9, 2.5e20, 123e-15]) {
      const text = canonicalStringify(value).trim();
      expect(Number(text)).toBe(value);
    }
  });

  test('非有限数必须报错', () => {
    expect(() => canonicalStringify({ a: Number.NaN })).toThrow(CanonicalError);
    expect(() => canonicalStringify({ a: Number.POSITIVE_INFINITY })).toThrow(CanonicalError);
    try {
      canonicalStringify({ a: Number.NEGATIVE_INFINITY });
    } catch (error) {
      expect((error as CanonicalError).code).toBe('NON_FINITE_NUMBER');
      expect((error as CanonicalError).path).toBe('/a');
    }
  });

  test('缺省字段直接省略：null 且 Schema 不允许 null', () => {
    const nullable: JsonSchemaNode = {
      type: 'object',
      properties: { a: { type: 'string' }, b: { type: ['string', 'null'] } },
    };
    expect(canonicalStringify({ a: null, b: null }, nullable)).toBe('{\n  "b": null\n}\n');
  });

  test('无 Schema 时保留 null（不做无依据的删数据）', () => {
    expect(canonicalStringify({ a: null })).toBe('{\n  "a": null\n}\n');
  });

  test('undefined 属性直接省略，数组里的 undefined 报错', () => {
    expect(canonicalStringify({ a: undefined, b: 1 })).toBe('{\n  "b": 1\n}\n');
    expect(() => canonicalStringify([undefined])).toThrow(CanonicalError);
  });

  test('字符串转义策略与 JSON.stringify 一致', () => {
    const value = 'a"b\\c\nd\te\u0001f😀';
    expect(canonicalStringify(value)).toBe(`${JSON.stringify(value)}\n`);
  });

  test('幂等：规范化两次结果逐字节相同', () => {
    const value = { b: 1, a: [1, { z: 1, y: 2 }] };
    const once = canonicalStringify(value, schema);
    const twice = canonicalStringify(JSON.parse(once) as unknown, schema);
    expect(twice).toBe(once);
  });
});

describe('canonicalStringify：跨文件 $ref 的 key 顺序', () => {
  test('scene 的 environment 按 asset-ref 的声明顺序（uid 在 path 前）', async () => {
    const registry = await SchemaRegistry.load(SPECS_DIR);
    const sceneSchema = registry.get('scene.schema.json').root;
    const text = canonicalStringify(
      { id: 'main', version: 1, environment: { path: 'env/a.env.json', uid: 'a1b2c3d4' } },
      sceneSchema,
      { id: 'scene.schema.json', resolveRef: registry.resolveRef },
    );
    expect(text).toBe(
      '{\n  "version": 1,\n  "id": "main",\n  "environment": {\n    "uid": "a1b2c3d4",\n    "path": "env/a.env.json"\n  }\n}\n',
    );
  });
});

describe('isCanonical / formatJson', () => {
  test('规范化文本判定为 true', () => {
    expect(isCanonical('{\n  "a": 1\n}\n')).toBe(true);
    expect(isCanonical('{"a":1}')).toBe(false);
    expect(isCanonical('{ "a": 1 }\n')).toBe(false);
    expect(isCanonical('{"a":1,"a":2}')).toBe(false);
  });

  test('formatJson 修复格式并报告是否变化', () => {
    const result = formatJson('{"b":1,"a":[1,2]}');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.changed).toBe(true);
      expect(result.text).toBe('{\n  "a": [\n    1,\n    2\n  ],\n  "b": 1\n}\n');
    }
    const already = formatJson('{\n  "a": 1\n}\n');
    expect(already.ok).toBe(true);
    if (already.ok) {
      expect(already.changed).toBe(false);
    }
  });

  test('formatJson 对语法错误与重复 key 返回结构化错误', () => {
    const syntax = formatJson('{');
    expect(syntax.ok).toBe(false);
    if (!syntax.ok) {
      expect(syntax.errors[0]?.code).toBe('JSON_SYNTAX_ERROR');
      expect(syntax.errors[0]?.line).toBe(1);
    }
    const duplicate = formatJson('{"a":1,"a":2}');
    expect(duplicate.ok).toBe(false);
    if (!duplicate.ok) {
      expect(duplicate.errors[0]?.code).toBe('JSON_DUPLICATE_KEY');
    }
  });
});
