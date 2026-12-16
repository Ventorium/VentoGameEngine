/**
 * `@ventogame/packager` 静态边界与纪律检查：
 * - 依赖仅 `@ventogame/core` + `@ventogame/agent-sdk`，无第三方；
 * - 源码只允许相对导入 + 上述两个包；不访问 Node/DOM/fs/计时器/随机/墙钟；
 * - 产物/源码不包含时间戳、随机、宿主绝对路径；
 * - README 记录平台事实来源、核验日期、证据等级、限制；
 * - CLI `build` 委托 packager + Project API（不自己实现第二套打包逻辑，不直接读项目文件）。
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_DIR = fileURLToPath(new URL('../', import.meta.url));
const PACKAGE_DIR = join(REPO_DIR, 'packages/packager');
const SRC_DIR = join(PACKAGE_DIR, 'src');
const CLI_BUILD = join(REPO_DIR, 'tools/cli/commands-build.ts');

function listTsFiles(dir: string): string[] {
  const output: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      output.push(...listTsFiles(full));
    } else if (entry.endsWith('.ts')) {
      output.push(full);
    }
  }
  return output.sort();
}

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function importedSpecifiers(source: string): string[] {
  const specifiers: string[] = [];
  const fromPattern = /\bfrom\s+['"]([^'"]+)['"]/g;
  const sideEffectPattern = /\bimport\s+['"]([^'"]+)['"]/g;
  for (const pattern of [fromPattern, sideEffectPattern]) {
    for (const match of source.matchAll(pattern)) {
      const specifier = match[1];
      if (specifier !== undefined) {
        specifiers.push(specifier);
      }
    }
  }
  return specifiers;
}

const sourceFiles = listTsFiles(SRC_DIR);
const relSourceFiles = sourceFiles.map((file) => relative(SRC_DIR, file).split(sep).join('/'));

describe('包边界：依赖与导入', () => {
  test('package.json 只依赖 @ventogame/core + @ventogame/agent-sdk，仅导出主入口，无第三方', () => {
    const pkg = JSON.parse(readFileSync(join(PACKAGE_DIR, 'package.json'), 'utf8')) as Record<string, unknown>;
    expect(pkg['name']).toBe('@ventogame/packager');
    expect(pkg['private']).toBe(true);
    expect(pkg['type']).toBe('module');
    expect(Object.keys(pkg['dependencies'] as Record<string, unknown>).sort()).toEqual([
      '@ventogame/agent-sdk',
      '@ventogame/core',
    ]);
    expect(pkg['devDependencies']).toBeUndefined();
    expect(pkg['peerDependencies']).toBeUndefined();
    const exportsField = pkg['exports'] as Record<string, unknown>;
    expect(exportsField['.']).toBe('./src/index.ts');
    expect(Object.keys(exportsField)).toEqual(['.']);
  });

  test('源码导入白名单：仅相对路径 + @ventogame/core + @ventogame/agent-sdk', () => {
    expect(relSourceFiles).toContain('index.ts');
    expect(relSourceFiles).toContain('plan.ts');
    for (const file of sourceFiles) {
      const rel = relative(SRC_DIR, file).split(sep).join('/');
      const source = readFileSync(file, 'utf8');
      for (const specifier of importedSpecifiers(source)) {
        if (specifier.startsWith('./') || specifier.startsWith('../')) {
          continue;
        }
        expect(
          specifier === '@ventogame/core' || specifier === '@ventogame/agent-sdk',
          `${rel} 导入了未允许的模块: ${specifier}`,
        ).toBe(true);
      }
      for (const forbidden of ['bun:test', 'node:']) {
        expect(source.includes(forbidden), `${rel} 不得包含 ${forbidden}`).toBe(false);
      }
    }
  });
});

describe('纯函数边界：不访问 Node / DOM / 计时器 / 随机 / 墙钟 / 文件系统', () => {
  test('源码不得出现宿主/平台全局与副作用 API', () => {
    const forbidden: readonly [string, RegExp][] = [
      ['globalThis', /\bglobalThis\b/],
      ['wx 全局访问', /\bwx\s*[.[]/],
      ['tt 全局访问', /\btt\s*[.[]/],
      ['Date', /\bDate\b/],
      ['Math.random', /\bMath\.random\b/],
      ['setTimeout', /\bsetTimeout\b/],
      ['setInterval', /\bsetInterval\b/],
      ['setImmediate', /\bsetImmediate\b/],
      ['requestAnimationFrame', /\brequestAnimationFrame\b/],
      ['performance.now', /\bperformance\.now\b/],
      ['process', /\bprocess\./],
      ['crypto.randomUUID', /\bcrypto\.randomUUID\b/],
      ['randomUUID', /\brandomUUID\b/],
      ['fetch(', /\bfetch\s*\(/],
      ['XMLHttpRequest', /\bXMLHttpRequest\b/],
      ['WebSocket', /\bWebSocket\b/],
      ['localStorage', /\blocalStorage\b/],
      ['sessionStorage', /\bsessionStorage\b/],
      ['document.', /\bdocument\./],
      ['window.', /\bwindow\./],
      ['navigator.', /\bnavigator\./],
      ['readFile', /\breadFile/],
      ['writeFile', /\bwriteFile/],
      ['require(', /\brequire\s*\(/],
      ['dynamic import', /\bimport\s*\(/],
      ['__dirname', /\b__dirname\b/],
    ];
    for (const file of sourceFiles) {
      const rel = relative(SRC_DIR, file).split(sep).join('/');
      const code = stripComments(readFileSync(file, 'utf8'));
      for (const [label, pattern] of forbidden) {
        expect(pattern.test(code), `${rel} 出现禁止 API：${label}`).toBe(false);
      }
    }
  });

  test('源码不包含产物时间戳/绝对路径硬编码', () => {
    for (const file of sourceFiles) {
      const source = readFileSync(file, 'utf8');
      expect(source).not.toContain('/Users/');
      expect(source).not.toContain('generatedAt');
    }
  });
});

describe('README 与证据纪律', () => {
  test('README 记录 API、矩阵证据等级、平台事实来源与核验日期、限制', () => {
    const readme = readFileSync(join(PACKAGE_DIR, 'README.md'), 'utf8');
    expect(readme).toContain('@ventogame/packager');
    expect(readme).toContain('BUILD_TARGET_MATRIX');
    expect(readme).toContain('resolveBuildTarget');
    expect(readme).toContain('planPackage');
    expect(readme).toContain('buildPackage');
    expect(readme).toContain('browser');
    expect(readme).toContain('wechat');
    expect(readme).toContain('fake SDK');
    expect(readme).toContain('等级 1');
    expect(readme).toContain('真机未验证');
    expect(readme).toContain('待复核');
    expect(readme).toContain('docs/vendor/wechat-minigame/minigame/dev/reference/configuration/app.md');
    expect(readme).toContain(
      'docs/vendor/wechat-minigame/minigame/dev/guide/base-ability/subPackage/useSubPackage.md',
    );
    expect(readme).toContain('2026-12-15');
    expect(readme).toContain('2026-12-16');
    expect(readme).toContain('4MB');
    expect(readme).toContain('30MB');
    expect(readme).toContain('单个普通分包');
    expect(readme).toContain('不打包真实二进制资源');
    expect(readme).toContain('Android');
    expect(readme).toContain('抖音');
    expect(readme).toContain('specs/project.schema.json');
  });

  test('README 与源码存在（目录结构完整）', () => {
    for (const name of ['package.json', 'tsconfig.json', 'README.md', 'src/index.ts', 'src/plan.ts']) {
      expect(existsSync(join(PACKAGE_DIR, name))).toBe(true);
    }
    expect(readFileSync(join(PACKAGE_DIR, 'README.md'), 'utf8')).not.toContain('已真机验证');
  });
});

describe('CLI build 边界', () => {
  test('build 命令委托 packager + Project API，不直接读项目文件，不写项目源文件', () => {
    const source = stripComments(readFileSync(CLI_BUILD, 'utf8'));
    expect(source).toMatch(/@ventogame\/packager|\.\.\/\.\.\/packages\/packager\/src\/index/);
    expect(source).toContain('resolveBuildTarget');
    expect(source).toContain('planPackage');
    expect(source).toContain('Project.open');
    expect(source).toContain('NodeProjectFs');
    expect(source).not.toContain('readFile');
    expect(source).not.toContain('readText');
    expect(source).not.toContain('parseJsonStrict');
    expect(source).not.toContain('buildPackage');
    expect(source).not.toContain('wx.');
    expect(source).not.toContain('fetch(');
  });
});
