/**
 * G2b 前置契约测试（drift-audit-6 的 6 项 P1；2026-12-16）。
 *
 * 覆盖：
 * - BindingPlan：UBO / texture 单元分配、跨阶段共用、limit 计数（含 combined）、
 *   layout kind / visibility / group / binding 校验、UNIFORM_BLOCK_DATA_SIZE、
 *   uniform buffer 范围与对齐、未引用 layout 条目允许；
 * - shader texture kind 设备层 Capability 门控（sampled / depth / storage / external）；
 * - anisotropy 纳入 implemented limits profile（平台 ∩ 已实现求交）；
 * - writeTexture.bytesPerRow / UNPACK_ROW_LENGTH 语义（resolveTextureWriteLayout）；
 * - 文档契约：07 §13 的 6 项决议与内置变量 / context loss 规则可检索。
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  assertWebGL2ShaderTextureKind,
  buildWebGL2BindingPlan,
  L0_CAPABILITIES,
  NULL_GRAPHICS_LIMITS,
  resolveTextureWriteLayout,
  resolveWebGL2DeviceLimits,
  resolveWebGL2UniformBindingRange,
  WEBGL2_L0_IMPLEMENTED_LIMITS_PROFILE,
} from '../packages/graphics/src/index';
import type {
  BindGroupLayoutDesc,
  BindGroupLayoutEntry,
  GraphicsCapabilities,
  ShaderBindingMeta,
  ShaderTextureBinding,
  ShaderTextureBindingKind,
  ShaderUniformBlockBinding,
} from '../packages/graphics/src/index';
import { EngineError } from '@ventogame/core';
import type { EngineErrorCode } from '@ventogame/core';

function expectEngineError(fn: () => unknown, code: EngineErrorCode): EngineError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(EngineError);
    expect((error as EngineError).code).toBe(code);
    return error as EngineError;
  }
  throw new Error(`期望抛 EngineError(${code})，但没有抛错`);
}

const EMPTY_META: ShaderBindingMeta = { uniformBlocks: [], textures: [] };

function meta(partial: Partial<ShaderBindingMeta>): ShaderBindingMeta {
  return { ...EMPTY_META, ...partial };
}

function block(group: number, binding: number, glslName: string): ShaderUniformBlockBinding {
  return { group, binding, glslName };
}

function tex(
  kind: ShaderTextureBindingKind,
  glslName: string,
  texture: { group: number; binding: number; name?: string },
  sampler?: { group: number; binding: number; name?: string },
): ShaderTextureBinding {
  return { kind, glslName, texture, ...(sampler === undefined ? {} : { sampler }) };
}

function layout(...entries: BindGroupLayoutEntry[]): BindGroupLayoutDesc {
  return { entries };
}

function entry(
  binding: number,
  kind: BindGroupLayoutEntry['kind'],
  visibility: BindGroupLayoutEntry['visibility'] = ['vertex', 'fragment'],
): BindGroupLayoutEntry {
  return { binding, visibility, kind };
}

const capsL0: GraphicsCapabilities = L0_CAPABILITIES;

describe('G2b 前置 — BindingPlan 分配', () => {
  test('跨阶段共用的 uniform block 映射到同一 binding point，阶段取并集', () => {
    const plan = buildWebGL2BindingPlan({
      layouts: [layout(entry(0, 'uniform-buffer'))],
      vertex: meta({ uniformBlocks: [block(0, 0, 'Globals')] }),
      fragment: meta({ uniformBlocks: [block(0, 0, 'Globals')] }),
      caps: capsL0,
      limits: NULL_GRAPHICS_LIMITS,
      uniformBlockSizes: { '0:0': 64 },
    });
    expect(plan.uniformBlocks).toHaveLength(1);
    expect(plan.uniformBlocks[0]).toEqual({
      group: 0,
      binding: 0,
      glslName: 'Globals',
      glslNames: { vertex: 'Globals', fragment: 'Globals' },
      stages: ['vertex', 'fragment'],
      bindingPoint: 0,
      dataSizeBytes: 64,
    });
    expect(Object.isFrozen(plan)).toBe(true);
    expect(Object.isFrozen(plan.uniformBlocks[0])).toBe(true);
  });

  test('每阶段独立 uniform block 连续分配 binding point；未引用的 layout 条目被忽略', () => {
    const plan = buildWebGL2BindingPlan({
      layouts: [
        layout(
          entry(0, 'uniform-buffer', ['vertex']),
          entry(1, 'uniform-buffer', ['fragment']),
          entry(9, 'sampler', ['fragment']), // 未被 shader 引用，允许存在
        ),
      ],
      vertex: meta({ uniformBlocks: [block(0, 0, 'View')] }),
      fragment: meta({ uniformBlocks: [block(0, 1, 'Material')] }),
      caps: capsL0,
      limits: NULL_GRAPHICS_LIMITS,
      uniformBlockSizes: { '0:0': 64, '0:1': 128 },
    });
    expect(plan.uniformBlocks.map((b) => [b.glslName, b.bindingPoint, b.stages])).toEqual([
      ['View', 0, ['vertex']],
      ['Material', 1, ['fragment']],
    ]);
  });

  test('纹理单元按 (group,binding) 唯一分配；sampler 映射到同一 unit；跨阶段共用保持同一 unit', () => {
    const plan = buildWebGL2BindingPlan({
      layouts: [
        layout(
          entry(0, 'texture', ['fragment']),
          entry(1, 'sampler', ['fragment']),
          entry(2, 'texture', ['fragment']),
          entry(3, 'sampler', ['fragment']),
          entry(4, 'texture', ['vertex', 'fragment']),
          entry(5, 'sampler', ['vertex', 'fragment']),
        ),
      ],
      vertex: meta({ textures: [tex('sampled-texture', 'uShared', { group: 0, binding: 4 }, { group: 0, binding: 5 })] }),
      fragment: meta({
        textures: [
          tex('sampled-texture', 'uAlbedo', { group: 0, binding: 0 }, { group: 0, binding: 1 }),
          tex('sampled-texture', 'uNormal', { group: 0, binding: 2 }, { group: 0, binding: 3 }),
          tex('sampled-texture', 'uShared', { group: 0, binding: 4 }, { group: 0, binding: 5 }),
        ],
      }),
      caps: capsL0,
      limits: NULL_GRAPHICS_LIMITS,
      uniformBlockSizes: {},
    });
    // 发现顺序：vertex 先（Shared → unit 0），fragment 的 Albedo / Normal 依次为 1 / 2；Shared 复用 unit 0。
    expect(plan.textures.map((t) => [t.glslName, t.textureUnit, t.stages])).toEqual([
      ['uShared', 0, ['vertex', 'fragment']],
      ['uAlbedo', 1, ['fragment']],
      ['uNormal', 2, ['fragment']],
    ]);
    expect(plan.textures[1]?.sampler).toEqual({ group: 0, binding: 1 });
    expect(plan.textures[0]?.sampler).toEqual({ group: 0, binding: 5 });
  });
});

describe('G2b 前置 — BindingPlan 校验与限制', () => {
  test('layout kind 不匹配（uniform-buffer / texture / storage-texture / sampler）报 INVALID_ARGUMENT', () => {
    expectEngineError(
      () =>
        buildWebGL2BindingPlan({
          layouts: [layout(entry(0, 'texture'))],
          vertex: meta({ uniformBlocks: [block(0, 0, 'Globals')] }),
          fragment: EMPTY_META,
          caps: capsL0,
          limits: NULL_GRAPHICS_LIMITS,
          uniformBlockSizes: { '0:0': 16 },
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        buildWebGL2BindingPlan({
          layouts: [layout(entry(0, 'uniform-buffer'))],
          vertex: EMPTY_META,
          fragment: meta({ textures: [tex('sampled-texture', 'uTex', { group: 0, binding: 0 })] }),
          caps: capsL0,
          limits: NULL_GRAPHICS_LIMITS,
          uniformBlockSizes: {},
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        buildWebGL2BindingPlan({
          layouts: [layout(entry(0, 'texture'))],
          vertex: EMPTY_META,
          fragment: meta({ textures: [tex('sampled-texture', 'uTex', { group: 0, binding: 0 }, { group: 0, binding: 1 })] }),
          caps: capsL0,
          limits: NULL_GRAPHICS_LIMITS,
          uniformBlockSizes: {},
        }),
      'INVALID_ARGUMENT',
    );
  });

  test('visibility 不覆盖使用阶段 / group 越界 / binding 未在 layout 声明 → INVALID_ARGUMENT', () => {
    expectEngineError(
      () =>
        buildWebGL2BindingPlan({
          layouts: [layout(entry(0, 'uniform-buffer', ['fragment']))],
          vertex: meta({ uniformBlocks: [block(0, 0, 'Globals')] }),
          fragment: EMPTY_META,
          caps: capsL0,
          limits: NULL_GRAPHICS_LIMITS,
          uniformBlockSizes: { '0:0': 16 },
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        buildWebGL2BindingPlan({
          layouts: [layout(entry(0, 'uniform-buffer'))],
          vertex: meta({ uniformBlocks: [block(1, 0, 'Globals')] }),
          fragment: EMPTY_META,
          caps: capsL0,
          limits: NULL_GRAPHICS_LIMITS,
          uniformBlockSizes: { '1:0': 16 },
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        buildWebGL2BindingPlan({
          layouts: [layout(entry(0, 'uniform-buffer'))],
          vertex: meta({ uniformBlocks: [block(0, 1, 'Globals')] }),
          fragment: EMPTY_META,
          caps: capsL0,
          limits: NULL_GRAPHICS_LIMITS,
          uniformBlockSizes: { '0:1': 16 },
        }),
      'INVALID_ARGUMENT',
    );
  });

  test('UNIFORM_BLOCK_DATA_SIZE 缺失 / 非正 / 超限 → INVALID_ARGUMENT', () => {
    const base = {
      layouts: [layout(entry(0, 'uniform-buffer'))],
      vertex: meta({ uniformBlocks: [block(0, 0, 'Globals')] }),
      fragment: EMPTY_META,
      caps: capsL0,
      limits: NULL_GRAPHICS_LIMITS,
    };
    expectEngineError(() => buildWebGL2BindingPlan({ ...base, uniformBlockSizes: {} }), 'INVALID_ARGUMENT');
    expectEngineError(() => buildWebGL2BindingPlan({ ...base, uniformBlockSizes: { '0:0': 0 } }), 'INVALID_ARGUMENT');
    expectEngineError(
      () => buildWebGL2BindingPlan({ ...base, uniformBlockSizes: { '0:0': 1.5 } }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        buildWebGL2BindingPlan({
          ...base,
          limits: { ...NULL_GRAPHICS_LIMITS, maxUniformBlockSize: 32 },
          uniformBlockSizes: { '0:0': 64 },
        }),
      'INVALID_ARGUMENT',
    );
  });

  test('UBO / 纹理单元计数限制：total、每阶段、combined', () => {
    const twoVertexBlocks: { layouts: readonly BindGroupLayoutDesc[]; vertex: ShaderBindingMeta } = {
      layouts: [layout(entry(0, 'uniform-buffer', ['vertex']), entry(1, 'uniform-buffer', ['vertex']))],
      vertex: meta({ uniformBlocks: [block(0, 0, 'A'), block(0, 1, 'B')] }),
    };
    expectEngineError(
      () =>
        buildWebGL2BindingPlan({
          layouts: twoVertexBlocks.layouts,
          vertex: twoVertexBlocks.vertex,
          fragment: EMPTY_META,
          caps: capsL0,
          limits: { ...NULL_GRAPHICS_LIMITS, maxUniformBufferBindings: 1 },
          uniformBlockSizes: { '0:0': 16, '0:1': 16 },
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        buildWebGL2BindingPlan({
          layouts: twoVertexBlocks.layouts,
          vertex: twoVertexBlocks.vertex,
          fragment: EMPTY_META,
          caps: capsL0,
          limits: { ...NULL_GRAPHICS_LIMITS, maxVertexUniformBlocks: 1 },
          uniformBlockSizes: { '0:0': 16, '0:1': 16 },
        }),
      'INVALID_ARGUMENT',
    );

    const twoFragTextures: BindGroupLayoutDesc[] = [
      layout(entry(0, 'texture', ['fragment']), entry(1, 'texture', ['fragment'])),
    ];
    const fragMeta = meta({
      textures: [
        tex('sampled-texture', 'uA', { group: 0, binding: 0 }),
        tex('sampled-texture', 'uB', { group: 0, binding: 1 }),
      ],
    });
    expectEngineError(
      () =>
        buildWebGL2BindingPlan({
          layouts: twoFragTextures,
          vertex: EMPTY_META,
          fragment: fragMeta,
          caps: capsL0,
          limits: { ...NULL_GRAPHICS_LIMITS, maxTextureImageUnits: 1 },
          uniformBlockSizes: {},
        }),
      'INVALID_ARGUMENT',
    );

    // 跨阶段共用同一张纹理：每阶段各 1，合计 2；combined=1 时超限。
    const sharedLayout: BindGroupLayoutDesc[] = [
      layout(entry(0, 'texture', ['vertex', 'fragment'])),
    ];
    const sharedMeta = meta({ textures: [tex('sampled-texture', 'uShared', { group: 0, binding: 0 })] });
    const ok = buildWebGL2BindingPlan({
      layouts: sharedLayout,
      vertex: sharedMeta,
      fragment: sharedMeta,
      caps: capsL0,
      limits: { ...NULL_GRAPHICS_LIMITS, maxCombinedTextureImageUnits: 2 },
      uniformBlockSizes: {},
    });
    expect(ok.textures).toHaveLength(1);
    expectEngineError(
      () =>
        buildWebGL2BindingPlan({
          layouts: sharedLayout,
          vertex: sharedMeta,
          fragment: sharedMeta,
          caps: capsL0,
          limits: { ...NULL_GRAPHICS_LIMITS, maxCombinedTextureImageUnits: 1 },
          uniformBlockSizes: {},
        }),
      'INVALID_ARGUMENT',
    );
  });

  test('同一 (group,binding) 跨阶段：允许 naga per-stage glslName 与不同 sampler（拆独立 unit），拒绝不同 WGSL 资源 / 同位置不同 sampler', () => {
    const mk = (vertex: ShaderBindingMeta, fragment: ShaderBindingMeta) =>
      buildWebGL2BindingPlan({
        layouts: [
          layout(
            entry(0, 'texture'),
            entry(1, 'sampler'),
            entry(2, 'sampler'),
          ),
        ],
        vertex,
        fragment,
        caps: capsL0,
        limits: NULL_GRAPHICS_LIMITS,
        uniformBlockSizes: {},
      });

    // 真实 naga：同一 WGSL texture/sampler 在 VS / FS 生成不同后缀的 GLSL 名。
    const plan = mk(
      meta({
        textures: [
          tex(
            'sampled-texture',
            '_group_0_binding_0_vs',
            { group: 0, binding: 0, name: 'albedo' },
            { group: 0, binding: 1, name: 'albedoSampler' },
          ),
        ],
      }),
      meta({
        textures: [
          tex(
            'sampled-texture',
            '_group_0_binding_0_fs',
            { group: 0, binding: 0, name: 'albedo' },
            { group: 0, binding: 1, name: 'albedoSampler' },
          ),
        ],
      }),
    );
    expect(plan.textures).toHaveLength(1);
    expect(plan.textures[0]).toMatchObject({
      glslName: '_group_0_binding_0_vs',
      glslNames: { vertex: '_group_0_binding_0_vs', fragment: '_group_0_binding_0_fs' },
      sampler: { group: 0, binding: 1, name: 'albedoSampler' },
      stages: ['vertex', 'fragment'],
      textureUnit: 0,
    });
    expect(Object.isFrozen(plan.textures[0]?.glslNames)).toBe(true);

    // 同一 (group,binding) 指向不同 WGSL 纹理 → 拒绝。
    expectEngineError(
      () =>
        mk(
          meta({ textures: [tex('sampled-texture', 'uA', { group: 0, binding: 0, name: 'albedo' })] }),
          meta({ textures: [tex('sampled-texture', 'uB', { group: 0, binding: 0, name: 'normal' })] }),
        ),
      'INVALID_ARGUMENT',
    );
    // 跨阶段 sampler 位置不同（同一纹理、VS 用 sampA、FS 用 sampB）→ 拆成两个
    // texture unit，各绑定同一纹理与自己的 sampler（WebGL2 每个 unit 只有一个 sampler 状态）。
    const split = mk(
      meta({
        textures: [
          tex(
            'sampled-texture',
            'uA_vs',
            { group: 0, binding: 0, name: 'albedo' },
            { group: 0, binding: 1, name: 'sampA' },
          ),
        ],
      }),
      meta({
        textures: [
          tex(
            'sampled-texture',
            'uA_fs',
            { group: 0, binding: 0, name: 'albedo' },
            { group: 0, binding: 2, name: 'sampB' },
          ),
        ],
      }),
    );
    expect(
      split.textures.map((entry) => ({
        glslName: entry.glslName,
        glslNames: entry.glslNames,
        textureUnit: entry.textureUnit,
        sampler: entry.sampler,
        stages: entry.stages,
      })),
    ).toEqual([
      {
        glslName: 'uA_vs',
        glslNames: { vertex: 'uA_vs' },
        textureUnit: 0,
        sampler: { group: 0, binding: 1, name: 'sampA' },
        stages: ['vertex'],
      },
      {
        glslName: 'uA_fs',
        glslNames: { fragment: 'uA_fs' },
        textureUnit: 1,
        sampler: { group: 0, binding: 2, name: 'sampB' },
        stages: ['fragment'],
      },
    ]);
    // sampler 位置相同但 WGSL sampler 变量不同 → 拒绝（同一绑定位置不能对应两个资源）。
    expectEngineError(
      () =>
        mk(
          meta({
            textures: [
              tex('sampled-texture', 'uA', { group: 0, binding: 0 }, { group: 0, binding: 1, name: 'sampA' }),
            ],
          }),
          meta({
            textures: [
              tex('sampled-texture', 'uA', { group: 0, binding: 0 }, { group: 0, binding: 1, name: 'sampB' }),
            ],
          }),
        ),
      'INVALID_ARGUMENT',
    );
  });
});

describe('G2b 前置 — 纹理 kind 设备层门控', () => {
  test('sampled 总可用；depth 需 depthTextureSampling；storage 需 storageTexture；external 恒不可用', () => {
    expect(() => assertWebGL2ShaderTextureKind('sampled-texture', capsL0)).not.toThrow();

    expectEngineError(() => assertWebGL2ShaderTextureKind('depth-texture', capsL0), 'CAPABILITY_UNAVAILABLE');
    expect(() =>
      assertWebGL2ShaderTextureKind('depth-texture', { ...capsL0, depthTextureSampling: true }),
    ).not.toThrow();

    expectEngineError(
      () => assertWebGL2ShaderTextureKind('storage-texture', capsL0),
      'CAPABILITY_UNAVAILABLE',
    );
    expect(() =>
      assertWebGL2ShaderTextureKind('storage-texture', { ...capsL0, storageTexture: true }),
    ).not.toThrow();

    expectEngineError(
      () => assertWebGL2ShaderTextureKind('external-texture', { ...capsL0, storageTexture: true }),
      'CAPABILITY_UNAVAILABLE',
    );
    expectEngineError(
      () =>
        assertWebGL2ShaderTextureKind(
          'texture' as unknown as ShaderTextureBindingKind,
          capsL0,
        ),
      'INVALID_ARGUMENT',
    );
  });

  test('BindingPlan 对 depth / storage kind 执行设备能力门控', () => {
    const layouts = [layout(entry(0, 'texture'), entry(1, 'storage-texture'))];
    expectEngineError(
      () =>
        buildWebGL2BindingPlan({
          layouts,
          vertex: EMPTY_META,
          fragment: meta({ textures: [tex('depth-texture', 'uDepth', { group: 0, binding: 0 })] }),
          caps: capsL0,
          limits: NULL_GRAPHICS_LIMITS,
          uniformBlockSizes: {},
        }),
      'CAPABILITY_UNAVAILABLE',
    );
    expectEngineError(
      () =>
        buildWebGL2BindingPlan({
          layouts,
          vertex: EMPTY_META,
          fragment: meta({ textures: [tex('storage-texture', 'uStorage', { group: 0, binding: 1 })] }),
          caps: capsL0,
          limits: NULL_GRAPHICS_LIMITS,
          uniformBlockSizes: {},
        }),
      'CAPABILITY_UNAVAILABLE',
    );
    const depthOk = buildWebGL2BindingPlan({
      layouts,
      vertex: EMPTY_META,
      fragment: meta({ textures: [tex('depth-texture', 'uDepth', { group: 0, binding: 0 })] }),
      caps: { ...capsL0, depthTextureSampling: true },
      limits: NULL_GRAPHICS_LIMITS,
      uniformBlockSizes: {},
    });
    expect(depthOk.textures[0]?.kind).toBe('depth-texture');
  });
});

describe('G2b 前置 — uniform buffer 范围 / 对齐与 anisotropy implemented profile', () => {
  test('resolveWebGL2UniformBindingRange：对齐、正长度、越界', () => {
    expect(
      resolveWebGL2UniformBindingRange({
        offsetBytes: 256,
        sizeBytes: 128,
        bufferSize: 512,
        alignment: 256,
        group: 0,
        binding: 0,
      }),
    ).toEqual({ offsetBytes: 256, sizeBytes: 128 });

    expectEngineError(
      () =>
        resolveWebGL2UniformBindingRange({
          offsetBytes: 128,
          sizeBytes: 128,
          bufferSize: 512,
          alignment: 256,
          group: 0,
          binding: 0,
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        resolveWebGL2UniformBindingRange({
          offsetBytes: 0,
          sizeBytes: 0,
          bufferSize: 512,
          alignment: 256,
          group: 0,
          binding: 0,
        }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () =>
        resolveWebGL2UniformBindingRange({
          offsetBytes: 256,
          sizeBytes: 512,
          bufferSize: 512,
          alignment: 256,
          group: 0,
          binding: 0,
        }),
      'INVALID_ARGUMENT',
    );
  });

  test('resolveWebGL2DeviceLimits：平台 maxAnisotropy 与 implemented profile 求交（min）', () => {
    expect(WEBGL2_L0_IMPLEMENTED_LIMITS_PROFILE.maxAnisotropy).toBe(16);

    const platform = { ...NULL_GRAPHICS_LIMITS, maxAnisotropy: 16 };
    const resolved = resolveWebGL2DeviceLimits(platform);
    expect(resolved.maxAnisotropy).toBe(16);
    expect(Object.isFrozen(resolved)).toBe(true);
    // 不修改入参
    expect(platform.maxAnisotropy).toBe(16);

    expect(resolveWebGL2DeviceLimits({ ...NULL_GRAPHICS_LIMITS, maxAnisotropy: 8 }).maxAnisotropy).toBe(8);
    expect(resolveWebGL2DeviceLimits({ ...NULL_GRAPHICS_LIMITS, maxAnisotropy: 1 }).maxAnisotropy).toBe(1);
    expect(
      resolveWebGL2DeviceLimits({ ...NULL_GRAPHICS_LIMITS, maxAnisotropy: 32 }).maxAnisotropy,
    ).toBe(16);
    // 模拟"后端尚未实现各向异性"的 profile：上限压到 1。
    expect(
      resolveWebGL2DeviceLimits({ ...NULL_GRAPHICS_LIMITS, maxAnisotropy: 16 }, { maxAnisotropy: 1 })
        .maxAnisotropy,
    ).toBe(1);
    // 非法 implemented 值按 1 处理（保守）。
    expect(
      resolveWebGL2DeviceLimits({ ...NULL_GRAPHICS_LIMITS, maxAnisotropy: 16 }, { maxAnisotropy: 0 })
        .maxAnisotropy,
    ).toBe(1);
    expect(
      resolveWebGL2DeviceLimits({ ...NULL_GRAPHICS_LIMITS, maxAnisotropy: Number.NaN }).maxAnisotropy,
    ).toBe(1);
  });
});

describe('G2b 前置 — writeTexture 行步进语义（resolveTextureWriteLayout）', () => {
  const rgba8 = { width: 4, height: 4, format: 'RGBA8', mipmaps: false, sampleCount: 1 } as const;

  test('缺省整张上传与紧凑行步进', () => {
    const layout = resolveTextureWriteLayout(rgba8, {});
    expect(layout).toMatchObject({
      mipLevel: 0,
      originX: 0,
      originY: 0,
      width: 4,
      height: 4,
      bytesPerPixel: 4,
      bytesPerRow: 16,
      rowLengthPixels: 4,
      hasRowPadding: false,
      requiredBytes: 64,
    });
  });

  test('带行填充：rowLengthPixels = bytesPerRow / bytesPerPixel', () => {
    const layout = resolveTextureWriteLayout(rgba8, { width: 2, height: 2, bytesPerRow: 12 });
    expect(layout.bytesPerRow).toBe(12);
    expect(layout.rowLengthPixels).toBe(3);
    expect(layout.hasRowPadding).toBe(true);
    expect(layout.requiredBytes).toBe(20);
  });

  test('bytesPerRow 非整像素 / 小于最小行 / 区域越界 / 非法 mip / 多重采样 → INVALID_ARGUMENT', () => {
    expectEngineError(
      () => resolveTextureWriteLayout(rgba8, { width: 2, height: 2, bytesPerRow: 10 }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(
      () => resolveTextureWriteLayout(rgba8, { width: 2, height: 2, bytesPerRow: 7 }),
      'INVALID_ARGUMENT',
    );
    expectEngineError(() => resolveTextureWriteLayout(rgba8, { originX: 3, width: 2 }), 'INVALID_ARGUMENT');
    expectEngineError(() => resolveTextureWriteLayout(rgba8, { mipLevel: 1 }), 'INVALID_ARGUMENT');
    expectEngineError(
      () =>
        resolveTextureWriteLayout(
          { ...rgba8, sampleCount: 2 },
          {},
        ),
      'INVALID_ARGUMENT',
    );
  });

  test('RGBA16F：每像素 8 字节；mip 子区域按 mip 尺寸计算', () => {
    const layout = resolveTextureWriteLayout(
      { width: 8, height: 8, format: 'RGBA16F', mipmaps: true, sampleCount: 1 },
      { mipLevel: 1, width: 2, height: 2 },
    );
    expect(layout.mipWidth).toBe(4);
    expect(layout.mipHeight).toBe(4);
    expect(layout.bytesPerPixel).toBe(8);
    expect(layout.requiredBytes).toBe(32);
  });
});

describe('G2b 前置 — 文档契约（07 §13）', () => {
  const doc = readFileSync(
    join(import.meta.dir, '..', 'docs', 'architecture', '07-graphics-abstraction.md'),
    'utf8',
  );

  test('6 项前置决议均在文档中可检索', () => {
    expect(doc).toContain('G2b 前置契约修订');
    expect(doc).toContain('buildWebGL2BindingPlan');
    expect(doc).toContain('UNIFORM_BLOCK_DATA_SIZE');
    expect(doc).toContain('maxCombinedTextureImageUnits');
    expect(doc).toContain('resolveWebGL2UniformBindingRange');
    expect(doc).toContain('assertWebGL2ShaderTextureKind');
    expect(doc).toContain('external-texture');
    expect(doc).toContain('`vertex_index`');
    expect(doc).toContain('`instance_index`');
    expect(doc).toContain('不含** `baseVertex`');
    expect(doc).toContain('context loss 设备生命周期规则');
    expect(doc).toContain('终态');
    expect(doc).toContain('resolveWebGL2DeviceLimits');
    expect(doc).toContain('WEBGL2_L0_IMPLEMENTED_LIMITS_PROFILE');
    expect(doc).toContain('resolveTextureWriteLayout');
    expect(doc).toContain('UNPACK_ROW_LENGTH');
    // 2026-12-16 ADR-0029 后状态句同步为 WebGPU 后端 L0 已落地、context restore 尚未实现
    expect(doc).toContain('WebGL2 后端的资源与管线（G2b）、draw / 帧状态机（G2c）与 readPixels / 截图（G2d，ADR-0020）已落地');
    expect(doc).toContain('context restore 尚未实现');
    expect(doc).toContain('WebGPU 后端 L0 设备/绘制/真实回读/mipmap/帧内写 COW');
  });
});
