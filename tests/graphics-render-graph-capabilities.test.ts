/**
 * RenderGraph 单项 Capability 降级 + 默认事件总线 + clear 透传测试。
 *
 * 覆盖：
 * - `requires` 单项能力判定（不因整组 Feature Level 不足而过度降级）；
 * - `requires` 类型校验与 fallback 严格变弱校验；
 * - 降级事件 `missingCapabilities`、去重与默认 `device.events`；
 * - primary / fallback 各自的 clear 透传到 `PassDesc`（RecordingDevice 验证）。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError, EventBus } from '../packages/core/src/index';
import {
  NullGraphicsDevice,
  RenderGraph,
  type FrameEncoder,
  type GraphicsCapabilities,
  type GraphicsDegradedEvent,
  type GraphicsEvents,
  type NullGraphicsDeviceOptions,
  type PassDesc,
  type RenderContext,
  type RenderPass,
  type RenderTarget,
} from '../packages/graphics/src/index';

const L1_CAPS: Partial<GraphicsCapabilities> = {
  floatRenderTarget: true,
  depthTextureSampling: true,
  msaa: 4,
  mrt: 4,
};

function expectEngineError(fn: () => unknown, code: EngineError['code']): EngineError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(EngineError);
    const engineError = error as EngineError;
    expect(engineError.code).toBe(code);
    return engineError;
  }
  throw new Error(`expected EngineError(${code}) to be thrown`);
}

function renderPass(
  name: string,
  target: RenderTarget | readonly RenderTarget[],
  inputs: readonly RenderTarget[],
  execute: (context: RenderContext) => void,
  extra: Partial<RenderPass> = {},
): RenderPass {
  return { name, target, inputs, enabled: true, execute, ...extra };
}

function offscreen(device: NullGraphicsDevice): RenderTarget {
  return device.createRenderTarget({ width: 8, height: 8, colorFormat: 'RGBA8' });
}

/**
 * 测试专用 RecordingDevice：包装 NullGraphicsDevice 的帧编码器，记录
 * `beginPass` 收到的实际 PassDesc（含 RenderGraph 条件展开后的字段）。
 */
class RecordingDevice extends NullGraphicsDevice {
  readonly beginPassDescs: PassDesc[] = [];
  private currentInner: FrameEncoder | null = null;
  private currentWrapper: FrameEncoder | null = null;

  constructor(options: NullGraphicsDeviceOptions = {}) {
    super(options);
  }

  override beginFrame(): FrameEncoder {
    const inner = super.beginFrame();
    const wrapper: FrameEncoder = {
      beginPass: (desc) => {
        this.beginPassDescs.push(desc);
        return inner.beginPass(desc);
      },
      endPass: () => {
        inner.endPass();
      },
    };
    this.currentInner = inner;
    this.currentWrapper = wrapper;
    return wrapper;
  }

  override submit(encoder: FrameEncoder): void {
    const inner =
      encoder === this.currentWrapper && this.currentInner !== null ? this.currentInner : encoder;
    super.submit(inner);
  }
}

describe('RenderGraph — requires 单项能力判定', () => {
  test('featureLevel 0 但 floatRenderTarget=true：只 require 该能力的 Pass 用主实现且不降级', () => {
    const device = new NullGraphicsDevice({ capabilities: { floatRenderTarget: true } });
    expect(device.featureLevel).toBe(0);
    expect(device.caps.floatRenderTarget).toBe(true);
    const target = offscreen(device);
    const log: string[] = [];
    const bus = new EventBus<GraphicsEvents>();
    const events: GraphicsDegradedEvent[] = [];
    bus.on('GRAPHICS_FEATURE_DEGRADED', (event) => events.push(event));

    const fallback = renderPass('hdr-l0', target, [], () => log.push('l0'));
    const primary = renderPass('hdr', target, [], () => log.push('hdr'), {
      requires: { floatRenderTarget: true },
      fallback,
    });
    const graph = new RenderGraph({ events: bus }).addPass(primary);

    const report = graph.execute(device);
    expect(log).toEqual(['hdr']);
    expect(report.executed).toEqual(['hdr']);
    expect(report.degradations).toEqual([]);
    expect(events).toEqual([]);
  });

  test('featureLevel 足够但单项能力缺失时降级，missingCapabilities 只列该项', () => {
    const device = new NullGraphicsDevice({ capabilities: L1_CAPS });
    expect(device.featureLevel).toBe(1);
    expect(device.caps.compute).toBe(false);
    const target = offscreen(device);
    const log: string[] = [];
    const events: GraphicsDegradedEvent[] = [];
    device.events.on('GRAPHICS_FEATURE_DEGRADED', (event) => events.push(event));

    const cpu = renderPass('cull-cpu', target, [], () => log.push('cpu'));
    const gpu = renderPass('cull-gpu', target, [], () => log.push('gpu'), {
      requires: { compute: true },
      fallback: cpu,
    });
    const graph = new RenderGraph().addPass(gpu);

    const report = graph.execute(device);
    expect(log).toEqual(['cpu']);
    expect(events).toEqual([
      {
        pass: 'cull-gpu',
        feature: 'cull-gpu',
        requiredFeatureLevel: 0,
        availableFeatureLevel: 1,
        backend: 'null',
        fallbackPass: 'cull-cpu',
        missingCapabilities: ['compute'],
      },
    ]);
    expect(report.degradations).toEqual(events);
  });

  test('单项能力满足但 featureLevel 不足时仍降级，missingCapabilities 只含 featureLevel', () => {
    const device = new NullGraphicsDevice({ capabilities: { floatRenderTarget: true } });
    expect(device.featureLevel).toBe(0);
    const target = offscreen(device);
    const log: string[] = [];
    const events: GraphicsDegradedEvent[] = [];
    device.events.on('GRAPHICS_FEATURE_DEGRADED', (event) => events.push(event));

    const l0 = renderPass('hdr-l0', target, [], () => log.push('l0'));
    const hdr = renderPass('hdr', target, [], () => log.push('hdr'), {
      minFeatureLevel: 1,
      requires: { floatRenderTarget: true },
      fallback: l0,
    });
    const graph = new RenderGraph().addPass(hdr);

    graph.execute(device);
    expect(log).toEqual(['l0']);
    expect(events).toEqual([
      {
        pass: 'hdr',
        feature: 'hdr',
        requiredFeatureLevel: 1,
        availableFeatureLevel: 0,
        backend: 'null',
        fallbackPass: 'hdr-l0',
        missingCapabilities: ['featureLevel:1'],
      },
    ]);
  });

  test('数值 / 数组能力按“实际值 >= 要求值 / 包含全部要求元素”判定', () => {
    // L0 设备：msaa=1、mrt=1、shaderLanguage=[wgsl, glsl-es-300]、extensions=[]。
    const device = new NullGraphicsDevice();
    const target = offscreen(device);

    const satisfied = new RenderGraph().addPass(
      renderPass('satisfied', target, [], () => {}, {
        requires: { msaa: 1, mrt: 1, shaderLanguage: ['wgsl', 'glsl-es-300'] },
        fallback: renderPass('satisfied-l0', target, [], () => {}),
      }),
    );
    expect(satisfied.compile(device).degradations).toEqual([]);

    const unmet = new RenderGraph().addPass(
      renderPass('unmet', target, [], () => {}, {
        requires: { msaa: 4, mrt: 2, extensions: ['EXT_missing'] },
        fallback: renderPass('unmet-l0', target, [], () => {}),
      }),
    );
    expect(unmet.compile(device).degradations[0]?.missingCapabilities).toEqual([
      'msaa>=4',
      'mrt>=2',
      'extensions:EXT_missing',
    ]);
  });
});

describe('RenderGraph — requires 类型校验', () => {
  test('false / 非法 msaa / 未知 key / 非法数组都报 INVALID_ARGUMENT', () => {
    const device = new NullGraphicsDevice();
    const target = offscreen(device);

    const checkInvalid = (requires: unknown, pattern: RegExp): void => {
      const graph = new RenderGraph();
      const error = expectEngineError(
        () =>
          graph.addPass(
            renderPass('bad-requires', target, [], () => {}, {
              requires: requires as Partial<GraphicsCapabilities>,
              fallback: renderPass('bad-requires-l0', target, [], () => {}),
            }),
          ),
        'INVALID_ARGUMENT',
      );
      expect(error.message).toContain('bad-requires');
      expect(error.message).toMatch(pattern);
      expect(graph.passCount).toBe(0);
    };

    checkInvalid({ floatRenderTarget: false }, /requires\.floatRenderTarget/);
    checkInvalid({ compute: false }, /requires\.compute/);
    checkInvalid({ msaa: 3 }, /requires\.msaa/);
    checkInvalid({ msaa: 0 }, /requires\.msaa/);
    checkInvalid({ mrt: -1 }, /requires\.mrt/);
    checkInvalid({ mrt: 1.5 }, /requires\.mrt/);
    checkInvalid({ shaderLanguage: ['glsl'] }, /requires\.shaderLanguage/);
    checkInvalid({ shaderLanguage: 'wgsl' }, /requires\.shaderLanguage/);
    checkInvalid({ extensions: [''] }, /requires\.extensions/);
    checkInvalid({ extensions: [42] }, /requires\.extensions/);
    checkInvalid({ unknownCapability: true }, /未知能力/);
    checkInvalid(null, /requires 必须是对象/);
  });

  test('空对象 / 省略字段等同于无要求，合法数值与数组要求可被接受', () => {
    const device = new NullGraphicsDevice();
    const target = offscreen(device);

    const empty = renderPass('empty-requires', target, [], () => {}, { requires: {} });
    expect(() => new RenderGraph().addPass(empty)).not.toThrow();

    const withUndefined = renderPass('undefined-requires', target, [], () => {}, {
      requires: { floatRenderTarget: undefined },
    });
    expect(() => new RenderGraph().addPass(withUndefined)).not.toThrow();

    const valid = renderPass('valid-requires', target, [], () => {}, {
      requires: {
        msaa: 2,
        mrt: 2,
        shaderLanguage: ['wgsl'],
        extensions: ['EXT_color_buffer_float'],
      },
      fallback: renderPass('valid-l0', target, [], () => {}),
    });
    expect(() => new RenderGraph().addPass(valid)).not.toThrow();
  });
});

describe('RenderGraph — fallback 严格变弱校验', () => {
  test('仅 requires 的有条件 Pass 也必须提供 fallback，错误带 Pass 名与原因', () => {
    const device = new NullGraphicsDevice();
    const target = offscreen(device);
    const graph = new RenderGraph();
    const error = expectEngineError(
      () =>
        graph.addPass(
          renderPass('compute-only', target, [], () => {}, {
            requires: { compute: true },
          }),
        ),
      'INVALID_ARGUMENT',
    );
    expect(error.message).toContain('compute-only');
    expect(error.message).toContain('缺少 fallback');
  });

  test('fallback 不得同级、不得新增要求、不得提高数值 / 扩大数组要求', () => {
    const device = new NullGraphicsDevice();
    const target = offscreen(device);

    const check = (primaryExtra: Partial<RenderPass>, fallbackExtra: Partial<RenderPass>, pattern: RegExp): void => {
      // fallback 自身若无条件（无 requires）则不会触发它的后续链校验。
      const fallback = renderPass('fb', target, [], () => {}, fallbackExtra);
      const primary = renderPass('primary', target, [], () => {}, {
        ...primaryExtra,
        fallback,
      });
      const error = expectEngineError(
        () => new RenderGraph().addPass(primary),
        'INVALID_ARGUMENT',
      );
      expect(error.message).toContain('primary');
      expect(error.message).toMatch(pattern);
    };

    // 完全相同的要求：不更弱。
    check({ requires: { compute: true } }, { requires: { compute: true } }, /必须严格弱于/);
    // 新增要求。
    check(
      { requires: { compute: true } },
      { requires: { compute: true, storageBuffer: true } },
      /新增了当前没有/,
    );
    // 数值要求更高。
    check({ requires: { msaa: 2 } }, { requires: { msaa: 4 } }, /msaa 要求 4 高于当前的 2/);
    // 数组要求扩大（超集）。
    check(
      { requires: { extensions: ['EXT_a'] } },
      { requires: { extensions: ['EXT_a', 'EXT_b'] } },
      /extensions 新增了当前没有的要求 "EXT_b"/,
    );
    // minFeatureLevel 更高。
    check({ minFeatureLevel: 1 }, { minFeatureLevel: 2 }, /minFeatureLevel\(2\) 不能高于/);
  });

  test('降级链必须最终落到无条件 Pass（不能停在仍带要求的实现）', () => {
    const device = new NullGraphicsDevice();
    const target = offscreen(device);
    const terminal = renderPass('still-conditional', target, [], () => {}, {
      requires: { compute: true },
    });
    const primary = renderPass('primary', target, [], () => {}, {
      requires: { compute: true, storageBuffer: true },
      fallback: terminal,
    });
    const error = expectEngineError(
      () => new RenderGraph().addPass(primary),
      'INVALID_ARGUMENT',
    );
    expect(error.message).toContain('primary');
    expect(error.message).toContain('still-conditional');
    expect(error.message).toContain('缺少 fallback');
  });

  test('自环与多 Pass 环都报 INVALID_ARGUMENT，错误信息含循环原因', () => {
    const device = new NullGraphicsDevice();
    const target = offscreen(device);

    const self = renderPass('self-cycle', target, [], () => {}, {
      requires: { compute: true },
    });
    (self as unknown as { fallback?: RenderPass }).fallback = self;
    const selfError = expectEngineError(
      () => new RenderGraph().addPass(self),
      'INVALID_ARGUMENT',
    );
    expect(selfError.message).toContain('self-cycle');
    expect(selfError.message).toContain('循环');

    const a = renderPass('cycle-a', target, [], () => {}, {
      requires: { compute: true, storageBuffer: true },
    });
    const b = renderPass('cycle-b', target, [], () => {}, {
      requires: { compute: true },
    });
    (a as unknown as { fallback?: RenderPass }).fallback = b;
    (b as unknown as { fallback?: RenderPass }).fallback = a;
    const cycleError = expectEngineError(
      () => new RenderGraph().addPass(a),
      'INVALID_ARGUMENT',
    );
    expect(cycleError.message).toContain('cycle-a');
    expect(cycleError.message).toContain('循环');
  });

  test('省略 / 降低 / 缩小的多级 requires 链合法，并可最终到无条件 Pass', () => {
    const device = new NullGraphicsDevice();
    const target = offscreen(device);

    const l0 = renderPass('l0', target, [], () => {});
    const mid = renderPass('mid', target, [], () => {}, {
      requires: { msaa: 2, extensions: ['EXT_a'] },
      fallback: l0,
    });
    const top = renderPass('top', target, [], () => {}, {
      requires: { msaa: 4, extensions: ['EXT_a', 'EXT_b'], compute: true },
      fallback: mid,
    });
    expect(() => new RenderGraph().addPass(top)).not.toThrow();
  });
});

describe('RenderGraph — 事件 missingCapabilities 与默认设备事件总线', () => {
  test('多项缺失按稳定顺序列出，compile 的计划与执行时事件一致，重复 execute 去重', () => {
    const device = new NullGraphicsDevice({ capabilities: { shaderLanguage: ['wgsl'] } });
    const target = offscreen(device);
    const events: GraphicsDegradedEvent[] = [];
    device.events.on('GRAPHICS_FEATURE_DEGRADED', (event) => events.push(event));

    const fallback = renderPass('scene-l0', target, [], () => {});
    const primary = renderPass('scene', target, [], () => {}, {
      minFeatureLevel: 2,
      requires: {
        msaa: 4,
        mrt: 2,
        compute: true,
        asyncPipelineCompile: true,
        floatRenderTarget: true,
        shaderLanguage: ['glsl-es-300'],
        extensions: ['EXT_foo'],
      },
      fallback,
    });
    const graph = new RenderGraph().addPass(primary);

    const plan = graph.compile(device);
    expect(events).toEqual([]); // compile 不产生事件
    expect(plan.degradations).toHaveLength(1);
    const expectedMissing = [
      'featureLevel:2',
      'floatRenderTarget',
      'msaa>=4',
      'mrt>=2',
      'compute',
      'asyncPipelineCompile',
      'shaderLanguage:glsl-es-300',
      'extensions:EXT_foo',
    ];
    expect(plan.degradations[0]?.missingCapabilities).toEqual(expectedMissing);

    const first = graph.execute(device);
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({
      pass: 'scene',
      feature: 'scene',
      requiredFeatureLevel: 2,
      availableFeatureLevel: 0,
      backend: 'null',
      fallbackPass: 'scene-l0',
      missingCapabilities: expectedMissing,
    });
    expect(first.degradations).toEqual(plan.degradations);

    graph.execute(device);
    expect(events).toHaveLength(1);
  });

  test('不传 events 时发到 device.events；显式 events 只发到该总线', () => {
    const defaultDevice = new NullGraphicsDevice();
    const defaultTarget = offscreen(defaultDevice);
    const defaultEvents: GraphicsDegradedEvent[] = [];
    defaultDevice.events.on('GRAPHICS_FEATURE_DEGRADED', (event) => defaultEvents.push(event));
    const defaultGraph = new RenderGraph().addPass(
      renderPass('hdr', defaultTarget, [], () => {}, {
        requires: { floatRenderTarget: true },
        fallback: renderPass('hdr-l0', defaultTarget, [], () => {}),
      }),
    );
    defaultGraph.execute(defaultDevice);
    expect(defaultEvents).toHaveLength(1);
    expect(defaultEvents[0]?.missingCapabilities).toEqual(['floatRenderTarget']);

    const explicitDevice = new NullGraphicsDevice();
    const explicitTarget = offscreen(explicitDevice);
    const deviceEvents: GraphicsDegradedEvent[] = [];
    explicitDevice.events.on('GRAPHICS_FEATURE_DEGRADED', (event) => deviceEvents.push(event));
    const explicitEvents: GraphicsDegradedEvent[] = [];
    const bus = new EventBus<GraphicsEvents>();
    bus.on('GRAPHICS_FEATURE_DEGRADED', (event) => explicitEvents.push(event));
    const explicitGraph = new RenderGraph({ events: bus }).addPass(
      renderPass('hdr', explicitTarget, [], () => {}, {
        requires: { floatRenderTarget: true },
        fallback: renderPass('hdr-l0', explicitTarget, [], () => {}),
      }),
    );
    explicitGraph.execute(explicitDevice);
    expect(explicitEvents).toHaveLength(1);
    expect(deviceEvents).toEqual([]);
  });
});

describe('RenderGraph — clear 透传', () => {
  test('选中主 Pass 时透传主 Pass 的 clear', () => {
    const device = new RecordingDevice({ capabilities: L1_CAPS });
    expect(device.featureLevel).toBe(1);
    const target = offscreen(device);

    const primary = renderPass('hdr', target, [], () => {}, {
      requires: { floatRenderTarget: true },
      clearColor: [0.25, 0.5, 0.75, 1],
      clearDepth: 0.5,
      clearStencil: 7,
      fallback: renderPass('hdr-l0', target, [], () => {}, {
        clearColor: [1, 0, 0, 1],
        clearDepth: 1,
      }),
    });
    new RenderGraph().addPass(primary).execute(device);

    expect(device.beginPassDescs).toEqual([
      {
        label: 'hdr',
        targets: [target.id],
        clearColor: [0.25, 0.5, 0.75, 1],
        clearDepth: 0.5,
        clearStencil: 7,
      },
    ]);
  });

  test('降级到 fallback 时使用 fallback 自己的 clear，主 Pass 的 clear 不泄漏', () => {
    const device = new RecordingDevice();
    const target = offscreen(device);

    const fallback = renderPass('hdr-l0', target, [], () => {}, {
      clearColor: [0, 0, 1, 1],
      clearDepth: 1,
    });
    const primary = renderPass('hdr', target, [], () => {}, {
      requires: { floatRenderTarget: true },
      clearColor: [1, 0, 0, 1],
      clearDepth: 0.25,
      clearStencil: 3,
      fallback,
    });
    const report = new RenderGraph().addPass(primary).execute(device);

    expect(report.executed).toEqual(['hdr']);
    expect(device.beginPassDescs).toEqual([
      {
        label: 'hdr-l0',
        targets: [target.id],
        clearColor: [0, 0, 1, 1],
        clearDepth: 1,
      },
    ]);
    expect('clearStencil' in device.beginPassDescs[0]!).toBe(false);
  });

  test('未提供 clear 时 PassDesc 不带 undefined 字段', () => {
    const device = new RecordingDevice();
    const target = offscreen(device);

    new RenderGraph()
      .addPass(renderPass('plain', target, [], () => {}))
      .execute(device);

    const desc = device.beginPassDescs[0]!;
    expect(desc).toEqual({ label: 'plain', targets: [target.id] });
    expect('clearColor' in desc).toBe(false);
    expect('clearDepth' in desc).toBe(false);
    expect('clearStencil' in desc).toBe(false);
  });
});
