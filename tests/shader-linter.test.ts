import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  formatWgslDiagnostics,
  lintWgsl,
  stripWgslComments,
} from '../tools/shaders/lint-wgsl';
import { REPO_ROOT } from '../tools/build-shaders';

const FIXTURES = join(REPO_ROOT, 'tests', 'fixtures', 'shaders');

function fixture(relativePath: string): string {
  return readFileSync(join(FIXTURES, relativePath), 'utf8');
}

describe('WGSL linter — 正例', () => {
  test('合法的共享着色器 fixture 通过', () => {
    expect(lintWgsl(fixture('valid/basic.wgsl'))).toEqual([]);
  });

  test('注释里的禁用特性不误报（行注释、块注释、嵌套块注释）', () => {
    const source = [
      '// @compute @workgroup_size(1)',
      '/* var<storage, read> data: array<f32>; */',
      '/* /* texture_storage_2d<rgba8unorm, write> */ enable f16; */',
      '@fragment',
      'fn fs_main() -> @location(0) vec4<f32> {',
      '  return vec4<f32>(0.0, 0.0, 0.0, 1.0);',
      '}',
    ].join('\n');
    expect(lintWgsl(source)).toEqual([]);
  });

  test('textureSample 出现在 @fragment 中不被误报', () => {
    const source = [
      '@group(0) @binding(0) var texture: texture_2d<f32>;',
      '@group(0) @binding(1) var sampler: sampler;',
      '@fragment',
      'fn fs_main(@location(0) uv: vec2<f32>) -> @location(0) vec4<f32> {',
      '  return textureSample(texture, sampler, uv);',
      '}',
    ].join('\n');
    expect(lintWgsl(source)).toEqual([]);
  });
});

describe('WGSL linter — 反例', () => {
  test('@compute 被拒绝，给出行列', () => {
    const diagnostics = lintWgsl(fixture('invalid/compute.wgsl'));
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]!.code).toBe('WGSL_COMPUTE_FORBIDDEN');
    expect(diagnostics[0]!.line).toBe(4);
    expect(diagnostics[0]!.column).toBe(1);
    expect(diagnostics[0]!.message).toContain('@compute');
  });

  test('storage buffer 被拒绝', () => {
    const diagnostics = lintWgsl(fixture('invalid/storage-buffer.wgsl'));
    expect(diagnostics.map((d) => d.code)).toEqual(['WGSL_STORAGE_FORBIDDEN']);
    expect(diagnostics[0]!.line).toBe(4);
    expect(formatWgslDiagnostics('storage-buffer.wgsl', diagnostics)).toContain(
      'storage-buffer.wgsl:4:',
    );
  });

  test('storage texture 类型与 textureStore 被拒绝', () => {
    const diagnostics = lintWgsl(fixture('invalid/storage-texture.wgsl'));
    expect(diagnostics.length).toBeGreaterThanOrEqual(2);
    expect(diagnostics.every((d) => d.code === 'WGSL_STORAGE_TEXTURE_FORBIDDEN')).toBe(true);
    expect(diagnostics.map((d) => d.line)).toEqual([4, 8]);
  });

  test('vertex 阶段使用 textureSample 被拒绝', () => {
    const diagnostics = lintWgsl(fixture('invalid/texture-sample-vertex.wgsl'));
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]!.code).toBe('WGSL_TEXTURE_SAMPLE_IN_VERTEX');
    expect(diagnostics[0]!.line).toBe(9);
  });

  test('enable 扩展被拒绝', () => {
    const diagnostics = lintWgsl(fixture('invalid/enable-extension.wgsl'));
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]!.code).toBe('WGSL_EXTENSION_FORBIDDEN');
    expect(diagnostics[0]!.line).toBe(4);
  });

  test('ptr<storage> 也被拒绝', () => {
    const source = [
      '@fragment',
      'fn fs_main() -> @location(0) vec4<f32> {',
      '  var p: ptr<storage, f32, read>;',
      '  return vec4<f32>(0.0);',
      '}',
    ].join('\n');
    const diagnostics = lintWgsl(source);
    expect(diagnostics.map((d) => d.code)).toContain('WGSL_STORAGE_FORBIDDEN');
    expect(diagnostics[0]!.line).toBe(3);
  });
});

describe('WGSL linter — 工具函数', () => {
  test('stripWgslComments 保持长度与换行（offset 不漂移）', () => {
    const source = 'a // comment\nb /* block\ncomment */ c';
    const stripped = stripWgslComments(source);
    expect(stripped.length).toBe(source.length);
    expect(stripped.split('\n').length).toBe(source.split('\n').length);
    expect(stripped).not.toContain('comment');
    expect(stripped).toContain('a');
    expect(stripped).toContain('b');
    expect(stripped).toContain('c');
  });

  test('formatWgslDiagnostics 输出 file:line:column', () => {
    const text = formatWgslDiagnostics('basic.wgsl', [
      {
        code: 'WGSL_COMPUTE_FORBIDDEN',
        message: 'nope',
        line: 3,
        column: 7,
        offset: 12,
      },
    ]);
    expect(text).toBe('basic.wgsl:3:7: error WGSL_COMPUTE_FORBIDDEN: nope');
  });
});
