/**
 * 第三轮独立验收 — WebGL2 真实浏览器 spike 的静态契约。
 *
 * 真实运行证据由 `bun tools/spikes/webgl2-smoke/run.ts --require-shaders --json`
 * 产生（见验收报告）；这里锁定：
 * - spike 驱动只导入 Node 内建模块，不引入 npm / Playwright / Puppeteer；
 * - 页面不含手写 GLSL，只 fetch 构建期 naga 生成的 GLSL + meta；
 * - 根 package.json 未新增浏览器驱动依赖；
 * - README 明确证据等级（本机 headless Chromium，不等于真机 / Android WebView / 微信 / iOS）。
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as ts from 'typescript';

const REPO_ROOT = resolve(import.meta.dir, '..');
const SPIKE_DIR = resolve(REPO_ROOT, 'tools', 'spikes', 'webgl2-smoke');

function importSpecifiers(sourcePath: string, scriptKind: ts.ScriptKind): string[] {
  const sourceFile = ts.createSourceFile(
    sourcePath,
    readFileSync(sourcePath, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    scriptKind,
  );
  const specifiers: string[] = [];
  for (const statement of sourceFile.statements) {
    if (
      ts.isImportDeclaration(statement) &&
      ts.isStringLiteral(statement.moduleSpecifier)
    ) {
      specifiers.push(statement.moduleSpecifier.text);
    }
  }
  return specifiers;
}

describe('第三轮验收 — WebGL2 spike 静态契约', () => {
  test('驱动只导入 Node 内建模块；页面不导入任何模块；spike 目录无 package.json', () => {
    const driverImports = importSpecifiers(resolve(SPIKE_DIR, 'run.ts'), ts.ScriptKind.TS);
    expect(driverImports.length).toBeGreaterThan(0);
    for (const specifier of driverImports) {
      expect(specifier.startsWith('node:')).toBe(true);
    }

    const pageImports = importSpecifiers(resolve(SPIKE_DIR, 'page.js'), ts.ScriptKind.JS);
    expect(pageImports).toEqual([]);

    expect(existsSync(resolve(SPIKE_DIR, 'package.json'))).toBe(false);
    expect(existsSync(resolve(SPIKE_DIR, 'node_modules'))).toBe(false);
  });

  test('页面不含手写 GLSL，只消费构建期生成的 GLSL + meta', () => {
    const page = readFileSync(resolve(SPIKE_DIR, 'page.js'), 'utf8');
    expect(page).not.toMatch(/#version\s+\d+\s+es/);
    expect(page).not.toMatch(/\bvoid\s+main\s*\(/);
    expect(page).not.toMatch(/\blayout\s*\(\s*location\s*=/);
    expect(page).not.toMatch(/\bgl_FragColor\b/);

    // 通过同源 fetch 读取 dist/shaders 下的生成物。
    expect(page).toContain("'basic.vertex.webgl2.glsl'");
    expect(page).toContain("'basic.fragment.webgl2.glsl'");
    expect(page).toContain("'basic.webgl2.meta.json'");
    expect(page).toContain("fetch('/shaders/' + file");
  });

  test('页面在真实 WebGL2 context 上探测 limits / caps / stride，并清理临时资源与错误', () => {
    const page = readFileSync(resolve(SPIKE_DIR, 'page.js'), 'utf8');
    for (const name of [
      'MAX_TEXTURE_SIZE',
      'MAX_VERTEX_ATTRIBS',
      'MAX_TEXTURE_IMAGE_UNITS',
      'MAX_VERTEX_TEXTURE_IMAGE_UNITS',
      'MAX_COMBINED_TEXTURE_IMAGE_UNITS',
      'MAX_UNIFORM_BUFFER_BINDINGS',
      'MAX_UNIFORM_BLOCK_SIZE',
      'MAX_VERTEX_UNIFORM_BLOCKS',
      'MAX_FRAGMENT_UNIFORM_BLOCKS',
      'UNIFORM_BUFFER_OFFSET_ALIGNMENT',
      'MAX_COLOR_ATTACHMENTS',
      'MAX_DRAW_BUFFERS',
      'MAX_SAMPLES',
    ]) {
      expect(page).toContain(`'${name}'`);
    }
    // limits 来自真实 getParameter，而不是常量表。
    expect(page).toContain('gl.getParameter(pname)');
    // 扩展能力观测。
    expect(page).toContain("'EXT_color_buffer_float'");
    expect(page).toContain("'EXT_texture_filter_anisotropic'");
    // stride 证据：常量存在性 + 0x82E5 查询 + 252/255/256 尝试。
    expect(page).toContain('MAX_VERTEX_ATTRIB_STRIDE');
    expect(page).toContain('0x82e5');
    expect(page).toContain('gl.getParameter(MAX_VERTEX_ATTRIB_STRIDE)');
    expect(page).toContain('const STRIDE_ATTEMPTS = [252, 255, 256];');
    expect(page).toContain('gl.vertexAttribPointer(');
    // 结果由实际 getError 决定，不写死期望错误码。
    expect(page).toContain('glErrorName(gl, gl.getError())');
    expect(page).toContain('accepted: glError === \'NO_ERROR\' && threw === null');
    // 探测使用临时 VAO / buffer，并在结束时删除。
    expect(page).toContain('gl.createVertexArray()');
    expect(page).toContain('gl.createBuffer()');
    expect(page).toContain('gl.deleteBuffer(buffer)');
    expect(page).toContain('gl.deleteVertexArray(vao)');
    expect(page).toContain('glErrorAfterCleanup: drainErrors(gl)');
  });

  test('根 package.json 未新增浏览器驱动依赖', () => {
    const manifest = JSON.parse(readFileSync(resolve(REPO_ROOT, 'package.json'), 'utf8')) as Record<
      string,
      Record<string, string> | undefined
    >;
    const allDependencies = [
      manifest.dependencies,
      manifest.devDependencies,
      manifest.optionalDependencies,
      manifest.peerDependencies,
    ]
      .filter((section): section is Record<string, string> => section !== undefined)
      .flatMap((section) => Object.keys(section));

    for (const forbidden of ['playwright', 'puppeteer', 'chrome-remote-interface', 'selenium-webdriver']) {
      expect(allDependencies).not.toContain(forbidden);
    }
  });

  test('README 明确证据等级：只代表本机 headless Chromium，不冒充真机', () => {
    const readme = readFileSync(resolve(SPIKE_DIR, 'README.md'), 'utf8');
    expect(readme).toContain('headless');
    expect(readme).toContain('不等于');
    expect(readme).toContain('Android WebView');
    expect(readme).toContain('微信小游戏');
    expect(readme).toContain('iOS');
  });
});
