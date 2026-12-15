/**
 * P1 切片 A：Feature Level 推导测试。
 *
 * 重点验证"由 Capability 集合推导，不由后端名推导"：
 * 同一后端在不同宿主上能力不同时，必须得到不同级别。
 */

import { describe, expect, test } from 'bun:test';

import {
  deriveFeatureLevel,
  hasBaselineCapabilities,
  L0_CAPABILITIES,
  type GraphicsCapabilities,
} from '../packages/graphics/src/index';

const L1_OVERRIDES: Partial<GraphicsCapabilities> = {
  floatRenderTarget: true,
  depthTextureSampling: true,
  msaa: 4,
  mrt: 4,
};

const L2_OVERRIDES: Partial<GraphicsCapabilities> = {
  ...L1_OVERRIDES,
  compute: true,
  storageBuffer: true,
  storageTexture: true,
  indirectDraw: true,
  timestampQuery: true,
};

function caps(overrides: Partial<GraphicsCapabilities> = {}): GraphicsCapabilities {
  return { ...L0_CAPABILITIES, ...overrides };
}

describe('GraphicsCapabilities / Feature Level', () => {
  test('L0 基线推导为 0', () => {
    expect(deriveFeatureLevel(L0_CAPABILITIES)).toBe(0);
    expect(hasBaselineCapabilities(L0_CAPABILITIES)).toBe(true);
  });

  test('L1 四项能力齐全推导为 1', () => {
    expect(deriveFeatureLevel(caps(L1_OVERRIDES))).toBe(1);
  });

  test('L2 五项能力齐全推导为 2', () => {
    expect(deriveFeatureLevel(caps(L2_OVERRIDES))).toBe(2);
  });

  test('L3 需要 L2 + 扩展特性', () => {
    expect(deriveFeatureLevel(caps({ ...L2_OVERRIDES, extensions: ['timestamp-query'] }))).toBe(3);
    expect(deriveFeatureLevel(caps({ ...L1_OVERRIDES, extensions: ['ext'] }))).toBe(1);
  });

  test('低一级能力缺失时级别封顶（连续推导）', () => {
    expect(deriveFeatureLevel(caps({ ...L2_OVERRIDES, timestampQuery: false }))).toBe(1);
    expect(deriveFeatureLevel(caps({ ...L2_OVERRIDES, compute: false }))).toBe(1);
    expect(deriveFeatureLevel(caps({ ...L2_OVERRIDES, mrt: 1 }))).toBe(0);
    expect(deriveFeatureLevel(caps({ ...L2_OVERRIDES, floatRenderTarget: false }))).toBe(0);
    expect(deriveFeatureLevel(caps({ ...L2_OVERRIDES, msaa: 2 }))).toBe(0);
  });

  test('缺少 L0 基线的设备不可能进入 L1/L2', () => {
    const broken = caps({ ...L2_OVERRIDES, uniformBuffer: false });
    expect(hasBaselineCapabilities(broken)).toBe(false);
    expect(deriveFeatureLevel(broken)).toBe(0);
  });

  test('同一个 WebGPU 后端在微信小游戏（无 MRT）不能被当作 L1/L2', () => {
    // 模拟微信小游戏 WebGPU 的限制：无 MRT、无异步管线编译、无 errorScope、无 timestampWrites。
    const wechatWebGpu = caps({
      ...L2_OVERRIDES,
      mrt: 1,
      asyncPipelineCompile: false,
      errorScope: false,
      timestampQuery: false,
    });
    expect(deriveFeatureLevel(wechatWebGpu)).toBe(0);
    // 单项能力仍然如实保留，供各 Pass 单独降级时读取。
    expect(wechatWebGpu.compute).toBe(true);
    expect(wechatWebGpu.mrt).toBe(1);
    expect(wechatWebGpu.asyncPipelineCompile).toBe(false);
  });
});
