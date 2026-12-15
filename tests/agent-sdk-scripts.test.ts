import { describe, expect, test } from 'bun:test';
import { fileURLToPath } from 'node:url';

import { lexSource, scanScript, scanScriptTree, type ScriptIssue } from '../packages/agent-sdk/src/scripts';

const SCRIPTS_DIR = fileURLToPath(new URL('./fixtures/scripts', import.meta.url));

function scan(source: string, includeWarnings = false): readonly ScriptIssue[] {
  return scanScript(source, { path: 'mem.ts', ...(includeWarnings ? { includeWarnings: true } : {}) });
}

function rules(issues: readonly ScriptIssue[]): string[] {
  return issues.map((issue) => issue.rule);
}

describe('平台专有 API', () => {
  test('正例：wx / tt / document / window（含 globalThis 形式）', () => {
    const issues = scan(
      [
        'wx.getStorageSync("k");',
        'tt.request({});',
        'document.title;',
        'window.location;',
        'globalThis.document.title;',
        'globalThis.wx.getStorageSync("k");',
        'wx["getStorageSync"]("k");',
      ].join('\n'),
    );
    expect(rules(issues)).toEqual(Array.from({ length: 7 }, () => 'platform-api'));
    expect(issues.every((issue) => issue.severity === 'error')).toBe(true);
    expect(issues.every((issue) => issue.code === 'VALIDATION_FAILED')).toBe(true);
    expect(issues[0]?.snippet).toBe('wx.getStorageSync');
    expect(issues[4]?.snippet).toBe('globalThis.document.title');
  });

  test('反例：成员访问、注释、字符串、模板、正则里的同名片段不报', () => {
    expect(
      scan(
        [
          '// wx.getStorageSync("k") 只是注释',
          '/* document.title 与 window.location */',
          'const a = "wx.getStorageSync";',
          "const b = 'document.title';",
          'const c = `window.location ${1}`;',
          'const d = /wx\\.getStorageSync/;',
          'const e = obj.wx.getStorageSync;',
          'const f = obj.document.title;',
          'const g = wx;',
        ].join('\n'),
      ),
    ).toEqual([]);
  });
});

describe('动态代码', () => {
  test('正例：eval / new Function / 字符串定时器', () => {
    const issues = scan(
      ['eval("1 + 1");', 'new Function("return 1");', 'setTimeout("boom", 0);', 'setInterval(`tick`, 10);'].join('\n'),
    );
    expect(rules(issues)).toEqual(['dynamic-code', 'dynamic-code', 'dynamic-code', 'dynamic-code']);
    expect(issues[2]?.message).toContain('setTimeout');
  });

  test('反例：函数引用定时器、注释与字符串里的 eval', () => {
    expect(
      scan(
        [
          'setTimeout(() => {}, 0);',
          'setInterval(handler, 10);',
          '// eval("x") 只是注释',
          'const s = "new Function(";',
          'const t = `eval(`;',
        ].join('\n'),
      ),
    ).toEqual([]);
  });
});

describe('CommonJS', () => {
  test('正例：require( 与 module.exports', () => {
    const issues = scan(['const fs = require("x");', 'module.exports = { a: 1 };'].join('\n'));
    expect(rules(issues)).toEqual(['commonjs', 'commonjs']);
  });

  test('反例：注释与字符串里的 require / module.exports', () => {
    expect(
      scan(['// require("fs")', 'const s = "module.exports";', 'const o = { require: 1 };'].join('\n')),
    ).toEqual([]);
  });
});

describe('直接读写项目文件', () => {
  test('正例：fs / node:fs / fs/promises 的 import、require、动态 import', () => {
    const issues = scan(
      [
        "import { readFileSync } from 'node:fs';",
        "import fs from 'fs';",
        "import 'node:fs/promises';",
        "export * from 'fs/promises';",
        "const f = require('node:fs');",
        "await import('fs');",
      ].join('\n'),
    );
    expect(rules(issues)).toEqual([
      'fs-access',
      'fs-access',
      'fs-access',
      'fs-access',
      // require('node:fs') 同时违反 CommonJS 与 fs 两条规则
      'commonjs',
      'fs-access',
      'fs-access',
    ]);
    expect(issues[0]?.message).toContain('node:fs');
    expect(issues[0]?.snippet).toContain("from 'node:fs'");
  });

  test('反例：非 fs 模块、字符串里的 fs、Array.from', () => {
    expect(
      scan(
        [
          "import { join } from 'node:path';",
          "const s = 'node:fs';",
          'const list = Array.from("fs");',
          "// import fs from 'fs';",
        ].join('\n'),
      ),
    ).toEqual([]);
  });
});

describe('行列号与片段', () => {
  test('行号列号按原文定位（列按 Unicode 码点计数）', () => {
    const issues = scan(['const a = 1;', 'const b = wx.getStorageSync("k");'].join('\n'));
    expect(issues[0]?.line).toBe(2);
    expect(issues[0]?.column).toBe(11);
    expect(issues[0]?.path).toBe('mem.ts');
  });

  test('列号按码点计数：代理对只算一个码点', () => {
    const issues = scan("const s = '😀'; wx.getStorage();");
    expect(issues[0]?.line).toBe(1);
    expect(issues[0]?.column).toBe(16);
  });

  test('模板字符串里的 ${} 表达式仍会被检查', () => {
    const issues = scan('const t = `value=${wx.getStorageSync("k")}`;');
    expect(rules(issues)).toEqual(['platform-api']);
    expect(issues[0]?.column).toBe(20);
  });
});

describe('词法扫描器', () => {
  test('masked 与原文等长，非代码区域被挖空但保留定界符', () => {
    const source = "const a = 'wx.x'; // document.y\nconst b = `t${1}`;";
    const lex = lexSource(source);
    expect(lex.masked.length).toBe(source.length);
    expect(lex.masked).not.toContain('wx.x');
    expect(lex.masked).not.toContain('document.y');
    expect(lex.masked).toContain("'    '");
    expect(lex.strings.map((token) => token.kind)).toEqual(['single', 'template']);
    expect(lex.comments).toHaveLength(1);
    expect(lex.lineStarts).toEqual([0, source.indexOf('\n') + 1]);
  });

  test('除号不会被误判为正则字面量', () => {
    expect(scan('const r = a / b / c;')).toEqual([]);
    expect(scan('const r = /wx\\./;')).toEqual([]);
  });
});

describe('警告（默认关闭）', () => {
  const noisy = `${Array.from({ length: 6 }, (_, index) => `// TODO ${index}`).join('\n')}\nconst a = 1;`;

  test('默认不产生警告', () => {
    expect(scan(noisy)).toEqual([]);
  });

  test('includeWarnings 打开后产出 warning，与 error 区分', () => {
    const issues = scan(noisy, true);
    expect(rules(issues)).toEqual(['todo-density']);
    expect(issues[0]?.severity).toBe('warning');
  });

  test('文件过大警告', () => {
    const big = Array.from({ length: 900 }, (_, index) => `const v${index} = ${index};`).join('\n');
    expect(scan(big)).toEqual([]);
    expect(rules(scan(big, true))).toEqual(['file-too-large']);
  });
});

describe('scanScriptTree：目录递归与忽略规则', () => {
  test('递归扫描 .ts，忽略 node_modules 与 .d.ts', async () => {
    const { files, issues } = await scanScriptTree(SCRIPTS_DIR);
    expect(files).toEqual(['clean.ts', 'nested/deep/inner.ts', 'violations.ts']);
    expect(files.some((file) => file.includes('node_modules'))).toBe(false);
    expect(files.some((file) => file.endsWith('.d.ts'))).toBe(false);

    expect(issues.filter((issue) => issue.path === 'clean.ts')).toEqual([]);
    expect(rules(issues.filter((issue) => issue.path === 'nested/deep/inner.ts'))).toEqual(['fs-access']);
    expect(rules(issues.filter((issue) => issue.path === 'violations.ts'))).toEqual([
      'fs-access',
      'platform-api',
      'dynamic-code',
      'dynamic-code',
    ]);
  });

  test('目录不存在：返回空结果', async () => {
    const result = await scanScriptTree(`${SCRIPTS_DIR}/__missing__`);
    expect(result).toEqual({ files: [], issues: [] });
  });
});

describe('性能', () => {
  test('上千行脚本扫描结果稳定', () => {
    const source = Array.from(
      { length: 2000 },
      (_, index) => `const v${index} = "${index}"; // wx.foo 注释 ${index}`,
    ).join('\n');
    const issues = scan(source);
    expect(issues).toEqual([]);
  });
});
