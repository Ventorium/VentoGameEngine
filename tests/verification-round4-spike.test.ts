/**
 * 第四轮独立验收 — 浏览器 spike 加固的静态契约。
 *
 * 真实运行证据由本轮验收命令产生：
 * - `bun tools/spikes/webgl2-smoke/check-json.ts --require-shaders`；
 * - 默认模式、`--help`、`CHROME_PATH` 非法、`--disable-webgl2` 反向验证。
 *
 * 这里锁定加固实现不退化：
 * - 驱动 / 自检脚本只导入 Node 内建模块，spike 目录没有 npm 包；
 * - 根 package.json / bun.lock 没有引入 Playwright / Puppeteer 等浏览器依赖；
 * - `--json` 失败路径仍输出 JSON；人类摘要与诊断走 stderr；
 * - `--help` 走纯文本、`--require-shaders` 存在、早期失败 / 信号清理路径仍在。
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as ts from 'typescript';

const REPO_ROOT = resolve(import.meta.dir, '..');
const SPIKE_DIR = resolve(REPO_ROOT, 'tools', 'spikes', 'webgl2-smoke');

function read(path: string): string {
  return readFileSync(path, 'utf8');
}

function importSpecifiers(path: string, kind: ts.ScriptKind): string[] {
  const sourceFile = ts.createSourceFile(
    path,
    readFileSync(path, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    kind,
  );
  const specifiers: string[] = [];
  for (const statement of sourceFile.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      specifiers.push(statement.moduleSpecifier.text);
    }
  }
  return specifiers;
}

describe('第四轮验收 — WebGL2 spike 加固静态契约', () => {
  test('run.ts / check-json.ts 只导入 Node 内建模块，spike 目录没有 package.json / node_modules', () => {
    for (const file of ['run.ts', 'check-json.ts'] as const) {
      const imports = importSpecifiers(resolve(SPIKE_DIR, file), ts.ScriptKind.TS);
      expect(imports.length).toBeGreaterThan(0);
      for (const specifier of imports) expect(specifier.startsWith('node:')).toBe(true);
    }
    const pageImports = importSpecifiers(resolve(SPIKE_DIR, 'page.js'), ts.ScriptKind.JS);
    expect(pageImports).toEqual([]);

    expect(existsSync(resolve(SPIKE_DIR, 'package.json'))).toBe(false);
    expect(existsSync(resolve(SPIKE_DIR, 'node_modules'))).toBe(false);
  });

  test('根 package.json 与 bun.lock 未新增浏览器驱动依赖', () => {
    const manifest = JSON.parse(read(resolve(REPO_ROOT, 'package.json'))) as Record<
      string,
      Record<string, string> | undefined
    >;
    const dependencyNames = [
      manifest.dependencies,
      manifest.devDependencies,
      manifest.optionalDependencies,
      manifest.peerDependencies,
    ]
      .filter((section): section is Record<string, string> => section !== undefined)
      .flatMap((section) => Object.keys(section));
    expect(dependencyNames.sort()).toEqual(['@types/bun', 'typescript']);

    const lockfile = read(resolve(REPO_ROOT, 'bun.lock'));
    expect(lockfile).not.toMatch(/\b(playwright|puppeteer|chrome-remote-interface|selenium-webdriver)\b/i);
  });

  test('check-json.ts 校验 run.ts --json 的单一 JSON 对象与退出码一致性', () => {
    const check = read(resolve(SPIKE_DIR, 'check-json.ts'));
    expect(check).toContain("'--json'");
    expect(check).toContain('--require-shaders');
    expect(check).toContain('JSON.parse(stdout)');
    expect(check).toContain('record.exitCode !== exitCode');
    expect(check).toContain('record.ok !== (exitCode === 0)');
    expect(check).toContain('process.exit(exitCode)');
    // 自检输出不应混入驱动 stdout：它只把解析结果打印成一行摘要。
    expect(check).toContain('json ok (ok=');
    // WebGL2 可用时，自检还要求新增 limits / caps / stride 证据已实际查询。
    expect(check).toContain('REQUIRED_LIMIT_NAMES');
    expect(check).toContain('parameters.MAX_TEXTURE_MAX_ANISOTROPY_EXT');
    expect(check).toContain('EXT_color_buffer_float');
    expect(check).toContain('0x82E5 getParameter query was not run');
    expect(check).toContain('glErrorAfterCleanup');
  });

  test('run.ts 保留 --json 纯 JSON / --help / --require-shaders / 早期失败清理与信号清理路径', () => {
    const driver = read(resolve(SPIKE_DIR, 'run.ts'));
    expect(driver).toContain('function emitJsonReport');
    expect(driver).toContain('console.log(JSON.stringify(report, null, 2));');
    expect(driver).toContain("const jsonRequested = rawArgs.includes('--json');");
    expect(driver).toContain("if (jsonRequested) {");
    expect(driver).toContain('if (options.help) {');
    expect(driver).toContain('printHelp();');
    expect(driver).toContain("case '--require-shaders':");
    // limits / caps / stride 摘要来自页面实测结果，并进入 stderr/JSON 报告。
    expect(driver).toContain('page.webgl2.limits');
    expect(driver).toContain('page.webgl2.caps');
    expect(driver).toContain('page.webgl2.stride');
    expect(driver).toContain('gl.MAX_VERTEX_ATTRIB_STRIDE');
    // --json 模式下人类摘要写 stderr，stdout 保持单一 JSON 对象。
    expect(driver).toContain('(line) => console.error(line)');
    expect(driver).toContain('(line) => console.log(line)');
    // 参数错误（JSON 已请求）也要输出失败 JSON。
    expect(driver).toMatch(/catch \(error\) \{[\s\S]*?if \(jsonRequested\) \{[\s\S]*?emitJsonReport\(/);

    // 临时 profile 前缀 + 只清理 tmp 直接子目录的安全检查。
    expect(driver).toContain("const PROFILE_PREFIX = 'vento-webgl2-spike-';");
    expect(driver).toContain('!name.startsWith(PROFILE_PREFIX)');
    expect(driver).toContain('dirname(absolute) !== root');
    expect(driver).toContain('rmSync(absolute, { recursive: true, force: true');

    // 信号清理：SIGINT → 130，SIGTERM → 143。
    expect(driver).toContain("const exitCode = signal === 'SIGINT' ? 130 : 143;");
    expect(driver).toContain('process.on(\'SIGINT\', onSigint)');
    expect(driver).toContain('process.on(\'SIGTERM\', onSigterm)');
  });

  test('README 记录 --json / --require-shaders / 反向验证 / 清理与证据等级', () => {
    const readme = read(resolve(SPIKE_DIR, 'README.md'));
    expect(readme).toContain('stdout 只包含一个 JSON 对象');
    expect(readme).toContain('--require-shaders');
    expect(readme).toContain('CHROME_PATH');
    expect(readme).toContain('CHROME_FLAGS="--disable-webgl2"');
    expect(readme).toContain('SIGINT');
    expect(readme).toContain('SIGTERM');
    expect(readme).toContain('临时 profile');
    expect(readme).toContain('不等于');
    expect(readme).toContain('Android WebView');
    expect(readme).toContain('微信小游戏');
    expect(readme).toContain('iOS');
    // 2026-12-16 新增的 limits / caps / stride 证据说明。
    expect(readme).toContain('limits / caps / stride');
    expect(readme).toContain('gl.MAX_VERTEX_ATTRIB_STRIDE');
    expect(readme).toContain('gl.getParameter(0x82E5)');
    expect(readme).toContain('INVALID_OPERATION');
    expect(readme).toContain('cleanup.glErrorAfterCleanup');
    expect(readme).toContain('不能把某一台的数字当成平台常量');
  });
});
