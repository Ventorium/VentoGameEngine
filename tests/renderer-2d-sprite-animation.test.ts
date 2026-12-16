/**
 * renderer-2d：SpriteAnimation 确定性 2D 帧动画状态机契约测试（P4 垂直切片）。
 *
 * 覆盖：
 * - clip / 集合 / uvRect / 帧 / loopStartIndex / 未知字段校验矩阵（INVALID_ARGUMENT + path + hint）；
 * - 构造与初始 clip / autoplay / 别名与工厂；
 * - 循环多轮、非循环完成停在最后一帧、loopStartIndex 前导帧、精确边界、0 delta；
 * - 单次大 delta 跨多帧多轮事件顺序不丢、周期数学批量推进、事件数安全上限与失败不修改状态；
 * - pause / resume / stop / play（切换 / restart / restart:false）/ setSpeed / clip playbackRate；
 * - 初始进入不触发事件、循环每轮重复触发、完成后不再触发；
 * - 非法 delta / speed / play 参数不修改状态；
 * - 确定性重复运行与多状态机隔离；
 * - toSprite 不修改输入并复用 SpriteBatch 校验；Null SpriteBatch 集成与资源显式释放；
 * - 静态边界：renderer-2d 源码无平台 / DOM / Node / 渠道 / 后端名 / 定时器 / 随机 / 时钟 /
 *   `any` / 手写 shader；package 依赖不变；README 记录动画章节与限制。
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { EngineError } from '../packages/core/src/index';
import { NullGraphicsDevice, type TextureHandle } from '../packages/graphics/src/index';
import {
  MAX_SPRITE_ANIMATION_EVENTS_PER_UPDATE,
  OrthographicCamera2D,
  SpriteAnimation,
  SpriteAnimator,
  SpriteBatch,
  computeSpriteQuad,
  createSpriteAnimationClip,
  createSpriteAnimationSet,
  createSpriteAnimator,
  validateAnimationClip,
  validateAnimationSet,
  type Sprite,
  type SpriteAnimationClip,
  type SpriteAnimationFrame,
  type SpriteAnimationOptions,
  type SpriteAnimationPlayOptions,
  type SpriteAnimationSet,
  type SpriteBatchShader,
  type SpriteUvRect,
} from '../packages/renderer-2d/src/index';

const REPO_ROOT = join(import.meta.dir, '..');

// ── 测试夹具 ────────────────────────────────────────────────────────

function uvRect(u0: number, v0: number, u1: number, v1: number): SpriteUvRect {
  return { u0, v0, u1, v1 };
}

/** 8 列图集的一帧 UV（u 区间宽 0.125，v 覆盖 0..1）。 */
function atlasUv(index: number): SpriteUvRect {
  return uvRect(index * 0.125, 0, (index + 1) * 0.125, 1);
}

function frameAt(index: number, durationMs = 100, event?: string): SpriteAnimationFrame {
  return {
    uvRect: atlasUv(index),
    durationMs,
    ...(event === undefined ? {} : { event }),
  };
}

function makeClip(
  name: string,
  frames: readonly SpriteAnimationFrame[],
  overrides: Partial<Pick<SpriteAnimationClip, 'loop' | 'playbackRate' | 'loopStartIndex'>> = {},
): SpriteAnimationClip {
  return { name, frames, ...overrides };
}

function expectEngineError(fn: () => unknown, code: EngineError['code']): EngineError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(EngineError);
  const engineError = caught as EngineError;
  expect(engineError.code).toBe(code);
  expect(engineError.hint).toBeTruthy();
  return engineError;
}

function expectInvalid(fn: () => unknown, pathFragment?: string): EngineError {
  const error = expectEngineError(fn, 'INVALID_ARGUMENT');
  const path = error.details?.['path'];
  expect(typeof path).toBe('string');
  if (pathFragment !== undefined) {
    expect(path as string).toContain(pathFragment);
  }
  return error;
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
}

// ── 1. clip / 集合校验与规范化 ──────────────────────────────────────

describe('动画 clip 校验与规范化', () => {
  test('合法 clip：填充缺省 loop/playbackRate/loopStartIndex，返回不可变副本且不修改输入', () => {
    const input = makeClip('idle', [frameAt(0, 120), frameAt(1, 80, 'step')]);
    const snapshot = JSON.parse(JSON.stringify(input)) as SpriteAnimationClip;
    const normalized = validateAnimationClip(input);

    expect(normalized).toEqual({
      name: 'idle',
      frames: [
        { uvRect: atlasUv(0), durationMs: 120 },
        { uvRect: atlasUv(1), durationMs: 80, event: 'step' },
      ],
      loop: true,
      playbackRate: 1,
      loopStartIndex: 0,
    });
    expect(input).toEqual(snapshot);
    expect(Object.keys(input).sort()).toEqual(['frames', 'name']);

    expect(Object.isFrozen(normalized)).toBe(true);
    expect(Object.isFrozen(normalized.frames)).toBe(true);
    expect(Object.isFrozen(normalized.frames[0])).toBe(true);
    expect(Object.isFrozen(normalized.frames[0]!.uvRect)).toBe(true);
    expect(Object.isFrozen(normalized.frames[1])).toBe(true);
    expect(Object.isFrozen(input)).toBe(false);

    // 规范化返回独立副本：修改输入不影响已校验结果。
    const mutableInput = makeClip('mutable', [
      { uvRect: uvRect(0, 0, 0.5, 1), durationMs: 10 },
    ]);
    const normalizedMutable = validateAnimationClip(mutableInput);
    (mutableInput.frames[0] as { durationMs: number }).durationMs = 999;
    expect(normalizedMutable.frames[0]!.durationMs).toBe(10);

    // 可序列化：普通 JSON 往返后可重新校验且内容一致。
    const roundTrip: unknown = JSON.parse(JSON.stringify(normalized));
    expect(validateAnimationClip(roundTrip)).toEqual(normalized);
  });

  test('createSpriteAnimationClip / validateAnimationClip 等价；显式 loop/playbackRate/loopStartIndex 保留', () => {
    const input = makeClip('walk', [frameAt(0), frameAt(1), frameAt(2)], {
      loop: false,
      playbackRate: 1.5,
      loopStartIndex: 2,
    });
    const created = createSpriteAnimationClip(input);
    expect(created).toEqual(validateAnimationClip(input));
    expect(created.loop).toBe(false);
    expect(created.playbackRate).toBe(1.5);
    expect(created.loopStartIndex).toBe(2);
  });

  test('非法 clip / 帧 / uvRect / 未知字段矩阵 → INVALID_ARGUMENT（带 path 与 hint）', () => {
    const goodFrame = frameAt(0, 100, 'evt');
    const goodClip = makeClip('idle', [goodFrame]);

    const invalidClips: readonly { readonly value: unknown; readonly path: string }[] = [
      { value: null, path: 'clip' },
      { value: [], path: 'clip' },
      { value: 'idle', path: 'clip' },
      { value: { ...goodClip, unknownField: 1 }, path: 'clip.unknownField' },
      { value: { name: '', frames: [goodFrame] }, path: 'clip.name' },
      { value: { name: '   ', frames: [goodFrame] }, path: 'clip.name' },
      { value: { name: 123, frames: [goodFrame] }, path: 'clip.name' },
      { value: { name: 'idle' }, path: 'clip.frames' },
      { value: { name: 'idle', frames: [] }, path: 'clip.frames' },
      { value: { name: 'idle', frames: 'frames' }, path: 'clip.frames' },
      { value: { name: 'idle', frames: [null] }, path: 'clip.frames[0]' },
      { value: { name: 'idle', frames: [{ ...goodFrame, extra: true }] }, path: 'clip.frames[0].extra' },
      { value: { name: 'idle', frames: [{ durationMs: 100 }] }, path: 'clip.frames[0].uvRect' },
      { value: { name: 'idle', frames: [{ uvRect: null, durationMs: 100 }] }, path: 'clip.frames[0].uvRect' },
      {
        value: { name: 'idle', frames: [{ uvRect: { ...atlasUv(0), extra: 1 }, durationMs: 100 }] },
        path: 'clip.frames[0].uvRect.extra',
      },
      {
        value: { name: 'idle', frames: [{ uvRect: { u0: 0, v0: 0, u1: 1 }, durationMs: 100 }] },
        path: 'clip.frames[0].uvRect.v1',
      },
    ];

    for (const { value, path } of invalidClips) {
      expectInvalid(() => validateAnimationClip(value), path);
    }

    const uvCases: readonly [SpriteUvRect, string][] = [
      [uvRect(-0.01, 0, 0.5, 1), 'clip.frames[0].uvRect.u0'],
      [uvRect(0, 0, 1.01, 1), 'clip.frames[0].uvRect.u1'],
      [uvRect(0.5, 0, 0.5, 1), 'clip.frames[0].uvRect.u1'],
      [uvRect(0.7, 0, 0.2, 1), 'clip.frames[0].uvRect.u1'],
      [uvRect(0, -0.01, 0.5, 1), 'clip.frames[0].uvRect.v0'],
      [uvRect(0, 0, 0.5, 1.01), 'clip.frames[0].uvRect.v1'],
      [uvRect(0.5, 0, 0.5, 1), 'clip.frames[0].uvRect.u1'],
      [uvRect(0, 0.5, 1, 0.5), 'clip.frames[0].uvRect.v1'],
      [uvRect(NaN, 0, 1, 1), 'clip.frames[0].uvRect.u0'],
      [uvRect(0, 0, Infinity, 1), 'clip.frames[0].uvRect.u1'],
      [uvRect(0, 0, 1, -Infinity), 'clip.frames[0].uvRect.v1'],
    ];
    for (const [uv, path] of uvCases) {
      expectInvalid(
        () => validateAnimationClip(makeClip('idle', [{ uvRect: uv, durationMs: 100 }])),
        path,
      );
    }

    const badDurations: readonly unknown[] = [0, -1, NaN, Infinity, -Infinity, '100', undefined];
    for (const durationMs of badDurations) {
      expectInvalid(
        () =>
          validateAnimationClip(
            makeClip('idle', [
              { uvRect: atlasUv(0), durationMs: durationMs as unknown as number },
            ]),
          ),
        'clip.frames[0].durationMs',
      );
    }

    const badEvents: readonly unknown[] = ['', '   ', 123, null, {}];
    for (const event of badEvents) {
      expectInvalid(
        () =>
          validateAnimationClip(
            makeClip('idle', [
              { uvRect: atlasUv(0), durationMs: 100, event: event as unknown as string },
            ]),
          ),
        'clip.frames[0].event',
      );
    }

    for (const loop of ['yes', 1, null]) {
      expectInvalid(
        () =>
          validateAnimationClip(
            makeClip('idle', [goodFrame], { loop: loop as unknown as boolean }),
          ),
        'clip.loop',
      );
    }

    for (const playbackRate of [0, -1, NaN, Infinity, '1']) {
      expectInvalid(
        () =>
          validateAnimationClip(
            makeClip('idle', [goodFrame], {
              playbackRate: playbackRate as unknown as number,
            }),
          ),
        'clip.playbackRate',
      );
    }

    for (const loopStartIndex of [-1, 1, 1.5, NaN, Infinity, '0']) {
      expectInvalid(
        () =>
          validateAnimationClip(
            makeClip('idle', [goodFrame], {
              loopStartIndex: loopStartIndex as unknown as number,
            }),
          ),
        'clip.loopStartIndex',
      );
    }

    // 合法边界值：uvRect 贴满 [0,1]、播放速率极小 / 极大有限值、loopStartIndex = frames.length - 1。
    const boundary = validateAnimationClip({
      name: 'boundary',
      frames: [
        { uvRect: uvRect(0, 0, 1, 1), durationMs: Number.MIN_VALUE },
        { uvRect: uvRect(0.5, 0.5, 1, 1), durationMs: 1e9, event: 'edge' },
      ],
      playbackRate: 1e-6,
      loopStartIndex: 1,
    });
    expect(boundary.frames).toHaveLength(2);
    expect(boundary.loopStartIndex).toBe(1);
  });

  test('动画集合校验：非空 / 名称唯一 / 未知字段 / 嵌套路径；createSpriteAnimationSet', () => {
    const idle = makeClip('idle', [frameAt(0)]);
    const walk = makeClip('walk', [frameAt(1), frameAt(2)]);

    const valid = validateAnimationSet({ clips: [idle, walk] });
    expect(valid.clips).toHaveLength(2);
    expect(valid.clips[0]).toEqual(validateAnimationClip(idle));
    expect(Object.isFrozen(valid)).toBe(true);
    expect(Object.isFrozen(valid.clips)).toBe(true);
    expect(createSpriteAnimationSet([idle, walk])).toEqual(valid);

    expectInvalid(() => validateAnimationSet(null), 'set');
    expectInvalid(() => validateAnimationSet([]), 'set');
    expectInvalid(() => validateAnimationSet({}), 'set.clips');
    expectInvalid(() => validateAnimationSet({ clips: [] }), 'set.clips');
    expectInvalid(() => validateAnimationSet({ clips: 'x' }), 'set.clips');
    expectInvalid(() => validateAnimationSet({ clips: [idle], extra: 1 }), 'set.extra');
    expectInvalid(() => validateAnimationSet({ clips: [idle, idle] }), 'set.clips[1].name');
    expectInvalid(
      () =>
        validateAnimationSet({
          clips: [idle, makeClip('bad', [{ uvRect: atlasUv(0), durationMs: 0 }])],
        }),
      'set.clips[1].frames[0].durationMs',
    );
    expectInvalid(() => createSpriteAnimationSet([]), 'clips');
    expectInvalid(() => createSpriteAnimationSet([idle, idle]), 'clips[1].name');
  });
});

// ── 2. 构造、初始状态与初始事件规则 ─────────────────────────────────

describe('SpriteAnimation 构造与初始状态', () => {
  test('缺省初始 clip 为第一个、autoplay 默认 true、初始进入不触发事件', () => {
    const idle = makeClip('idle', [frameAt(0, 100, 'idle-enter'), frameAt(1, 100, 'idle-1')]);
    const walk = makeClip('walk', [frameAt(2, 100, 'walk-0')]);
    const anim = new SpriteAnimation([idle, walk]);

    expect(anim.currentClip).toBe('idle');
    expect(anim.frameIndex).toBe(0);
    expect(anim.frame).toEqual(validateAnimationClip(idle).frames[0]!);
    expect(anim.currentFrame).toBe(anim.frame);
    expect(anim.uvRect).toEqual(atlasUv(0));
    expect(anim.getSpriteUvRect()).toBe(anim.uvRect);
    expect(anim.elapsedMs).toBe(0);
    expect(anim.playing).toBe(true);
    expect(anim.paused).toBe(false);
    expect(anim.finished).toBe(false);
    expect(anim.completedLoops).toBe(0);
    expect(anim.loopCount).toBe(0);
    expect(anim.speed).toBe(1);
    expect(anim.playbackRate).toBe(1);
    expect(anim.clips).toHaveLength(2);

    // 初始进入帧不触发事件。
    const zero = anim.update(0);
    expect(zero).toEqual({
      changedFrame: false,
      frameIndex: 0,
      currentClip: 'idle',
      finished: false,
      events: [],
    });
    const mid = anim.update(50);
    expect(mid.changedFrame).toBe(false);
    expect(mid.events).toEqual([]);
    expect(anim.elapsedMs).toBe(50);

    // 边界进入下一帧时才触发下一帧事件。
    const entered = anim.update(50);
    expect(entered).toEqual({
      changedFrame: true,
      frameIndex: 1,
      currentClip: 'idle',
      finished: false,
      events: ['idle-1'],
    });
    expect(anim.elapsedMs).toBe(0);
    expect(anim.uvRect).toEqual(atlasUv(1));

    // 循环回绕进入第 0 帧时，首帧事件此时才触发。
    const wrapped = anim.update(100);
    expect(wrapped).toEqual({
      changedFrame: true,
      frameIndex: 0,
      currentClip: 'idle',
      finished: false,
      events: ['idle-enter'],
    });
    expect(anim.completedLoops).toBe(1);
  });

  test('initialClip 选择指定 clip；autoplay:false 停在首帧，resume/play 后开始', () => {
    const idle = makeClip('idle', [frameAt(0, 100, 'i0'), frameAt(1, 100, 'i1')]);
    const walk = makeClip('walk', [frameAt(2, 100, 'w0'), frameAt(3, 100, 'w1')]);

    const anim = new SpriteAnimation([idle, walk], { initialClip: 'walk', autoplay: false });
    expect(anim.currentClip).toBe('walk');
    expect(anim.frameIndex).toBe(0);
    expect(anim.uvRect).toEqual(atlasUv(2));
    expect(anim.playing).toBe(false);
    expect(anim.paused).toBe(true);
    expect(anim.finished).toBe(false);

    const noop = anim.update(1000);
    expect(noop).toEqual({
      changedFrame: false,
      frameIndex: 0,
      currentClip: 'walk',
      finished: false,
      events: [],
    });
    expect(anim.elapsedMs).toBe(0);
    expect(anim.uvRect).toEqual(atlasUv(2));

    anim.resume();
    expect(anim.playing).toBe(true);
    expect(anim.paused).toBe(false);
    const first = anim.update(100);
    expect(first.changedFrame).toBe(true);
    expect(first.frameIndex).toBe(1);
    expect(first.events).toEqual(['w1']);

    // play() 同样可启动 autoplay:false 的状态机。
    const anim2 = new SpriteAnimation([idle, walk], { initialClip: 'idle', autoplay: false });
    anim2.play('idle');
    expect(anim2.playing).toBe(true);
    expect(anim2.paused).toBe(false);
    expect(anim2.update(100).events).toEqual(['i1']);
  });

  test('接受 { clips } 集合、createSpriteAnimator 工厂与 SpriteAnimator 别名', () => {
    const clip = makeClip('idle', [frameAt(0)]);
    const set: SpriteAnimationSet = createSpriteAnimationSet([clip]);

    const fromArray = new SpriteAnimation([clip]);
    const fromSet = new SpriteAnimation(set);
    expect(fromSet.currentClip).toBe('idle');
    expect(fromSet.uvRect).toEqual(fromArray.uvRect);

    const viaFactory = createSpriteAnimator([clip]);
    expect(viaFactory).toBeInstanceOf(SpriteAnimation);

    const viaAlias = new SpriteAnimator([clip]);
    expect(viaAlias).toBeInstanceOf(SpriteAnimation);
    expect(SpriteAnimator).toBe(SpriteAnimation);
  });

  test('构造非法输入：clips / 选项 / 未知初始 clip → INVALID_ARGUMENT 或 NOT_FOUND', () => {
    const idle = makeClip('idle', [frameAt(0)]);
    const walk = makeClip('walk', [frameAt(1)]);

    expectInvalid(() => new SpriteAnimation([]), 'clips');
    expectInvalid(
      () => new SpriteAnimation(null as unknown as SpriteAnimationClip[]),
      'clips',
    );
    expectInvalid(
      () => new SpriteAnimation([idle, idle]),
      'clips[1].name',
    );
    expectInvalid(
      () => new SpriteAnimation({ clips: [idle, walk], extra: 1 } as unknown as SpriteAnimationSet),
      'clips.extra',
    );
    expectInvalid(
      () => new SpriteAnimation({ clips: [] } as SpriteAnimationSet),
      'clips.clips',
    );
    expectInvalid(
      () => new SpriteAnimation([makeClip('bad', [])]),
      'clips[0].frames',
    );

    expectInvalid(
      () => new SpriteAnimation([idle], null as unknown as SpriteAnimationOptions),
      'options',
    );
    expectInvalid(
      () => new SpriteAnimation([idle], [] as unknown as SpriteAnimationOptions),
      'options',
    );
    expectInvalid(
      () =>
        new SpriteAnimation([idle], {
          unknownOption: true,
        } as unknown as SpriteAnimationOptions),
      'options.unknownOption',
    );
    expectInvalid(
      () =>
        new SpriteAnimation([idle], {
          autoplay: 'yes',
        } as unknown as SpriteAnimationOptions),
      'options.autoplay',
    );
    expectInvalid(
      () =>
        new SpriteAnimation([idle], {
          initialClip: 123,
        } as unknown as SpriteAnimationOptions),
      'options.initialClip',
    );
    expectInvalid(
      () =>
        new SpriteAnimation([idle], {
          initialClip: '   ',
        }),
      'options.initialClip',
    );

    const notFound = expectEngineError(
      () => new SpriteAnimation([idle, walk], { initialClip: 'attack' }),
      'NOT_FOUND',
    );
    expect(notFound.details?.['clipName']).toBe('attack');
    expect(notFound.details?.['availableClips']).toEqual(['idle', 'walk']);
    expect(notFound.details?.['path']).toBe('options.initialClip');
  });
});

// ── 3. 播放推进、边界、循环与非循环完成 ────────────────────────────

describe('SpriteAnimation 播放推进语义', () => {
  test('循环 clip 多轮：精确边界进入下一帧 / 回绕，事件每轮重复触发且不重复', () => {
    const clip = makeClip('idle', [
      frameAt(0, 100, 'a'),
      frameAt(1, 100, 'b'),
      frameAt(2, 100, 'c'),
    ]);
    const anim = new SpriteAnimation([clip]);

    const p1 = anim.update(25);
    expect(p1.changedFrame).toBe(false);
    expect(p1.events).toEqual([]);
    expect(anim.elapsedMs).toBe(25);
    expect(anim.frameIndex).toBe(0);

    // 25 + 75 精确等于帧时长 → 进入帧 1，eloapsed 归零。
    const p2 = anim.update(75);
    expect(p2).toEqual({
      changedFrame: true,
      frameIndex: 1,
      currentClip: 'idle',
      finished: false,
      events: ['b'],
    });
    expect(anim.elapsedMs).toBe(0);
    expect(anim.uvRect).toEqual(atlasUv(1));

    const p3 = anim.update(100);
    expect(p3.frameIndex).toBe(2);
    expect(p3.events).toEqual(['c']);
    expect(anim.completedLoops).toBe(0);

    const p4 = anim.update(100);
    expect(p4).toEqual({
      changedFrame: true,
      frameIndex: 0,
      currentClip: 'idle',
      finished: false,
      events: ['a'],
    });
    expect(anim.completedLoops).toBe(1);
    expect(anim.loopCount).toBe(1);
    expect(anim.elapsedMs).toBe(0);

    const p5 = anim.update(100);
    expect(p5.frameIndex).toBe(1);
    expect(p5.events).toEqual(['b']);
    expect(anim.completedLoops).toBe(1);

    const p6 = anim.update(100);
    expect(p6.frameIndex).toBe(2);
    expect(p6.events).toEqual(['c']);

    const p7 = anim.update(100);
    expect(p7.frameIndex).toBe(0);
    expect(p7.events).toEqual(['a']);
    expect(anim.completedLoops).toBe(2);

    // 0 delta 不推进、不触发事件。
    const zero = anim.update(0);
    expect(zero).toEqual({
      changedFrame: false,
      frameIndex: 0,
      currentClip: 'idle',
      finished: false,
      events: [],
    });
    expect(anim.completedLoops).toBe(2);
  });

  test('非循环 clip：完成停在最后一帧、finished=true、不再推进 / 不触发事件', () => {
    const clip = makeClip(
      'attack',
      [frameAt(0, 100, 'a0'), frameAt(1, 100, 'a1'), frameAt(2, 100, 'a2')],
      { loop: false },
    );
    const anim = new SpriteAnimation([clip]);

    const r1 = anim.update(250);
    expect(r1).toEqual({
      changedFrame: true,
      frameIndex: 2,
      currentClip: 'attack',
      finished: false,
      events: ['a1', 'a2'],
    });
    expect(anim.elapsedMs).toBe(50);
    expect(anim.playing).toBe(true);

    // 恰好补满最后一帧：完成，停在最后一帧（不进入新帧）。
    const r2 = anim.update(50);
    expect(r2).toEqual({
      changedFrame: false,
      frameIndex: 2,
      currentClip: 'attack',
      finished: true,
      events: [],
    });
    expect(anim.playing).toBe(false);
    expect(anim.paused).toBe(false);
    expect(anim.finished).toBe(true);
    expect(anim.elapsedMs).toBe(100);
    expect(anim.uvRect).toEqual(atlasUv(2));
    expect(anim.completedLoops).toBe(0);

    const r3 = anim.update(10_000);
    expect(r3).toEqual({
      changedFrame: false,
      frameIndex: 2,
      currentClip: 'attack',
      finished: true,
      events: [],
    });
    expect(anim.elapsedMs).toBe(100);
    expect(anim.frameIndex).toBe(2);
    expect(anim.uvRect).toEqual(atlasUv(2));

    // pause / resume 对已完成状态无效果。
    anim.pause();
    expect(anim.paused).toBe(false);
    anim.resume();
    expect(anim.playing).toBe(false);
    expect(anim.finished).toBe(true);
  });

  test('非循环大 delta 一次跨多帧：收集全部进入帧事件，完成后不触发后续帧', () => {
    const clip = makeClip(
      'attack',
      [frameAt(0, 100, 'a0'), frameAt(1, 100, 'a1'), frameAt(2, 100, 'a2')],
      { loop: false },
    );

    const anim = new SpriteAnimation([clip]);
    const r = anim.update(10_000);
    expect(r).toEqual({
      changedFrame: true,
      frameIndex: 2,
      currentClip: 'attack',
      finished: true,
      events: ['a1', 'a2'],
    });
    expect(anim.elapsedMs).toBe(100);
    expect(anim.playing).toBe(false);

    const exact = new SpriteAnimation([clip]);
    expect(exact.update(300)).toEqual({
      changedFrame: true,
      frameIndex: 2,
      currentClip: 'attack',
      finished: true,
      events: ['a1', 'a2'],
    });
    expect(exact.elapsedMs).toBe(100);

    // 单帧非循环：完成时不进入新帧，changedFrame=false，初始事件不触发。
    const single = new SpriteAnimation([
      makeClip('single', [frameAt(0, 100, 'only')], { loop: false }),
    ]);
    const half = single.update(50);
    expect(half).toEqual({
      changedFrame: false,
      frameIndex: 0,
      currentClip: 'single',
      finished: false,
      events: [],
    });
    expect(single.elapsedMs).toBe(50);
    const done = single.update(50);
    expect(done).toEqual({
      changedFrame: false,
      frameIndex: 0,
      currentClip: 'single',
      finished: true,
      events: [],
    });
    expect(single.elapsedMs).toBe(100);
  });

  test('loopStartIndex 前导帧只播放一次；循环回绕到 loopStartIndex 并每轮触发事件', () => {
    const clip = makeClip(
      'intro',
      [
        frameAt(0, 100, 'f0'),
        frameAt(1, 100, 'f1'),
        frameAt(2, 100, 'f2'),
        frameAt(3, 100, 'f3'),
      ],
      { loop: true, loopStartIndex: 2 },
    );
    const anim = new SpriteAnimation([clip]);

    expect(anim.update(100).events).toEqual(['f1']);
    expect(anim.update(100).events).toEqual(['f2']);
    expect(anim.frameIndex).toBe(2);
    expect(anim.completedLoops).toBe(0);

    expect(anim.update(100).events).toEqual(['f3']);
    expect(anim.frameIndex).toBe(3);

    const wrap = anim.update(100);
    expect(wrap.frameIndex).toBe(2);
    expect(wrap.events).toEqual(['f2']);
    expect(anim.completedLoops).toBe(1);

    const twoFrames = anim.update(200);
    expect(twoFrames.frameIndex).toBe(2);
    expect(twoFrames.events).toEqual(['f3', 'f2']);
    expect(anim.completedLoops).toBe(2);
    expect(anim.elapsedMs).toBe(0);

    // 一次大 delta 跨前导帧 + 一轮循环 + 半帧。
    const big = new SpriteAnimation([clip]);
    const r = big.update(450);
    expect(r).toEqual({
      changedFrame: true,
      frameIndex: 2,
      currentClip: 'intro',
      finished: false,
      events: ['f1', 'f2', 'f3', 'f2'],
    });
    expect(big.elapsedMs).toBe(50);
    expect(big.completedLoops).toBe(1);

    // 恰好结束前导帧进入 loopStartIndex。
    const boundary = new SpriteAnimation([clip]);
    const b = boundary.update(200);
    expect(b.frameIndex).toBe(2);
    expect(b.events).toEqual(['f1', 'f2']);
    expect(boundary.elapsedMs).toBe(0);
    expect(boundary.completedLoops).toBe(0);
  });

  test('单帧循环：每次到达帧时长都回绕并触发事件', () => {
    const clip = makeClip('tick', [frameAt(0, 100, 'tick')]);
    const anim = new SpriteAnimation([clip]);

    const r1 = anim.update(100);
    expect(r1).toEqual({
      changedFrame: true,
      frameIndex: 0,
      currentClip: 'tick',
      finished: false,
      events: ['tick'],
    });
    expect(anim.completedLoops).toBe(1);
    expect(anim.elapsedMs).toBe(0);

    const r2 = anim.update(350);
    expect(r2.frameIndex).toBe(0);
    expect(r2.changedFrame).toBe(true);
    expect(r2.events).toEqual(['tick', 'tick', 'tick']);
    expect(anim.completedLoops).toBe(4);
    expect(anim.elapsedMs).toBe(50);
  });
});

// ── 4. 大 delta / 周期数学 / 事件安全上限 ───────────────────────────

describe('SpriteAnimation 大 delta 与事件顺序', () => {
  test('一次大 delta 跨 3 轮 + 1 帧：事件按时间顺序全部收集、completedLoops 正确', () => {
    const clip = makeClip('idle', [
      frameAt(0, 100, 'a'),
      frameAt(1, 100, 'b'),
      frameAt(2, 100, 'c'),
    ]);
    const anim = new SpriteAnimation([clip]);

    const r = anim.update(1000);
    expect(r.changedFrame).toBe(true);
    expect(r.frameIndex).toBe(1);
    expect(r.finished).toBe(false);
    expect(r.currentClip).toBe('idle');
    expect(r.events).toEqual(['b', 'c', 'a', 'b', 'c', 'a', 'b', 'c', 'a', 'b']);
    expect(anim.completedLoops).toBe(3);
    expect(anim.elapsedMs).toBe(0);
    expect(anim.uvRect).toEqual(atlasUv(1));
  });

  test('无事件的巨大 delta 用周期数学 O(1) 完成，结果精确', () => {
    const clip = makeClip('spin', [
      frameAt(0, 16),
      frameAt(1, 16),
      frameAt(2, 16),
      frameAt(3, 16),
    ]);
    const anim = new SpriteAnimation([clip]);

    const r = anim.update(1_000_000_000);
    expect(r.changedFrame).toBe(true);
    expect(r.frameIndex).toBe(0);
    expect(r.events).toEqual([]);
    expect(anim.completedLoops).toBe(15_625_000);
    expect(anim.elapsedMs).toBe(0);
    expect(anim.completedLoops * 64).toBe(1_000_000_000);
  });

  test('事件数超过安全上限：抛 INVALID_ARGUMENT 且状态完全不变；上限内正常收集', () => {
    const clip = makeClip('tick', [frameAt(0, 1, 'tick')]);
    const anim = new SpriteAnimation([clip]);

    const error = expectInvalid(() => anim.update(1_000_000_000), 'deltaMs');
    expect(error.details?.['maxEvents']).toBe(MAX_SPRITE_ANIMATION_EVENTS_PER_UPDATE);
    expect(anim.frameIndex).toBe(0);
    expect(anim.elapsedMs).toBe(0);
    expect(anim.completedLoops).toBe(0);
    expect(anim.playing).toBe(true);
    expect(anim.finished).toBe(false);

    const ok = anim.update(10);
    expect(ok.events).toEqual(Array.from({ length: 10 }, () => 'tick'));
    expect(anim.completedLoops).toBe(10);
    expect(anim.elapsedMs).toBe(0);

    // 多帧循环超限同样不修改状态。
    const multi = new SpriteAnimation([
      makeClip('multi', [frameAt(0, 1, 'x'), frameAt(1, 1, 'y')]),
    ]);
    expectInvalid(() => multi.update(100_000), 'deltaMs');
    expect(multi.frameIndex).toBe(0);
    expect(multi.elapsedMs).toBe(0);
    expect(multi.completedLoops).toBe(0);
    expect(multi.update(2).events).toEqual(['y', 'x']);
    expect(multi.completedLoops).toBe(1);
  });
});

// ── 5. pause / resume / stop / play / speed ─────────────────────────

describe('SpriteAnimation 控制 API 与速度', () => {
  test('pause 冻结进度、update 不推进不触发事件；resume 从原位置继续', () => {
    const clip = makeClip('idle', [
      frameAt(0, 100, 'i0'),
      frameAt(1, 100, 'i1'),
      frameAt(2, 100, 'i2'),
    ]);
    const anim = new SpriteAnimation([clip]);

    anim.update(50);
    expect(anim.elapsedMs).toBe(50);
    anim.pause();
    expect(anim.playing).toBe(false);
    expect(anim.paused).toBe(true);
    expect(anim.finished).toBe(false);

    const paused = anim.update(500);
    expect(paused).toEqual({
      changedFrame: false,
      frameIndex: 0,
      currentClip: 'idle',
      finished: false,
      events: [],
    });
    expect(anim.elapsedMs).toBe(50);
    expect(anim.frameIndex).toBe(0);

    anim.pause(); // 幂等
    expect(anim.paused).toBe(true);
    anim.resume();
    expect(anim.playing).toBe(true);
    expect(anim.paused).toBe(false);

    const resumed = anim.update(50);
    expect(resumed).toEqual({
      changedFrame: true,
      frameIndex: 1,
      currentClip: 'idle',
      finished: false,
      events: ['i1'],
    });
    expect(anim.elapsedMs).toBe(0);
  });

  test('stop 回到首帧并停止、清空进度与循环计数；resume / play 从首帧重新播放', () => {
    const clip = makeClip('idle', [frameAt(0, 100, 'i0'), frameAt(1, 100, 'i1')]);
    const anim = new SpriteAnimation([clip]);
    anim.update(100); // frame1
    anim.update(100); // wrap frame0, completedLoops=1
    expect(anim.completedLoops).toBe(1);
    anim.pause();

    anim.stop();
    expect(anim.currentClip).toBe('idle');
    expect(anim.frameIndex).toBe(0);
    expect(anim.elapsedMs).toBe(0);
    expect(anim.completedLoops).toBe(0);
    expect(anim.playing).toBe(false);
    expect(anim.paused).toBe(false);
    expect(anim.finished).toBe(false);
    expect(anim.uvRect).toEqual(atlasUv(0));

    const stopped = anim.update(1000);
    expect(stopped).toEqual({
      changedFrame: false,
      frameIndex: 0,
      currentClip: 'idle',
      finished: false,
      events: [],
    });
    expect(anim.elapsedMs).toBe(0);

    anim.resume();
    expect(anim.playing).toBe(true);
    const r = anim.update(100);
    expect(r.changedFrame).toBe(true);
    expect(r.events).toEqual(['i1']);

    // stop 也会清除非循环完成状态。
    const attack = makeClip('attack', [frameAt(2, 100, 'a0')], { loop: false });
    const combat = new SpriteAnimation([attack]);
    combat.update(100);
    expect(combat.finished).toBe(true);
    combat.stop();
    expect(combat.finished).toBe(false);
    expect(combat.frameIndex).toBe(0);
    expect(combat.elapsedMs).toBe(0);
    expect(combat.playing).toBe(false);
  });

  test('play 切换 clip / 同 clip restart / restart:false / 完成后重播 / 未知 clip 不改状态', () => {
    const idle = makeClip('idle', [frameAt(0, 100, 'i0'), frameAt(1, 100, 'i1')]);
    const walk = makeClip('walk', [frameAt(2, 100, 'w0'), frameAt(3, 100, 'w1')], {
      loop: false,
    });
    const anim = new SpriteAnimation([idle, walk], { initialClip: 'idle' });

    anim.play('walk');
    expect(anim.currentClip).toBe('walk');
    expect(anim.frameIndex).toBe(0);
    expect(anim.elapsedMs).toBe(0);
    expect(anim.playing).toBe(true);
    expect(anim.paused).toBe(false);
    expect(anim.finished).toBe(false);
    expect(anim.uvRect).toEqual(atlasUv(2));

    const entered = anim.update(100);
    expect(entered.events).toEqual(['w1']);
    expect(anim.frameIndex).toBe(1);
    anim.update(25);
    expect(anim.elapsedMs).toBe(25);

    // 同 clip + restart:false 保留进度，并可从暂停恢复。
    anim.play('walk', { restart: false });
    expect(anim.frameIndex).toBe(1);
    expect(anim.elapsedMs).toBe(25);
    expect(anim.playing).toBe(true);
    anim.pause();
    anim.play('walk', { restart: false });
    expect(anim.playing).toBe(true);
    expect(anim.paused).toBe(false);
    expect(anim.frameIndex).toBe(1);
    expect(anim.elapsedMs).toBe(25);

    // 同 clip 默认 restart:true 回到首帧，不触发首帧事件。
    anim.play('walk');
    expect(anim.frameIndex).toBe(0);
    expect(anim.elapsedMs).toBe(0);
    expect(anim.playing).toBe(true);
    expect(anim.finished).toBe(false);

    // 完成非循环后 restart:false 保持 finished；restart:true 重新播放。
    anim.update(500);
    expect(anim.finished).toBe(true);
    expect(anim.frameIndex).toBe(1);
    expect(anim.playing).toBe(false);
    anim.play('walk', { restart: false });
    expect(anim.finished).toBe(true);
    expect(anim.playing).toBe(false);
    expect(anim.frameIndex).toBe(1);

    anim.play('walk');
    expect(anim.finished).toBe(false);
    expect(anim.playing).toBe(true);
    expect(anim.frameIndex).toBe(0);
    expect(anim.elapsedMs).toBe(0);

    // 未知 clip → NOT_FOUND，状态不变（包括 speed）。
    anim.update(30);
    anim.play('idle');
    anim.update(70);
    const before = {
      clip: anim.currentClip,
      frame: anim.frameIndex,
      elapsed: anim.elapsedMs,
      playing: anim.playing,
      paused: anim.paused,
      finished: anim.finished,
      speed: anim.speed,
      loops: anim.completedLoops,
    };
    const notFound = expectEngineError(
      () => anim.play('missing', { speed: 3 }),
      'NOT_FOUND',
    );
    expect(notFound.details?.['clipName']).toBe('missing');
    expect(notFound.details?.['availableClips']).toEqual(['idle', 'walk']);
    expect({
      clip: anim.currentClip,
      frame: anim.frameIndex,
      elapsed: anim.elapsedMs,
      playing: anim.playing,
      paused: anim.paused,
      finished: anim.finished,
      speed: anim.speed,
      loops: anim.completedLoops,
    }).toEqual(before);
  });

  test('play 非法参数（clipName / options / restart / speed / 未知字段）不改状态', () => {
    const idle = makeClip('idle', [frameAt(0, 100), frameAt(1, 100)]);
    const anim = new SpriteAnimation([idle]);
    anim.update(40);
    const snapshot = {
      clip: anim.currentClip,
      frame: anim.frameIndex,
      elapsed: anim.elapsedMs,
      playing: anim.playing,
      paused: anim.paused,
      speed: anim.speed,
    };

    expectInvalid(() => anim.play(123 as unknown as string), 'clipName');
    expectInvalid(() => anim.play(''), 'clipName');
    expectInvalid(() => anim.play('   '), 'clipName');
    expectInvalid(
      () => anim.play('idle', null as unknown as SpriteAnimationPlayOptions),
      'options',
    );
    expectInvalid(
      () =>
        anim.play('idle', {
          restart: 'yes',
        } as unknown as SpriteAnimationPlayOptions),
      'options.restart',
    );
    expectInvalid(
      () =>
        anim.play('idle', {
          speed: 0,
        } as unknown as SpriteAnimationPlayOptions),
      'options.speed',
    );
    expectInvalid(
      () =>
        anim.play('idle', {
          speed: NaN,
        } as unknown as SpriteAnimationPlayOptions),
      'options.speed',
    );
    expectInvalid(
      () =>
        anim.play('idle', {
          extra: 1,
        } as unknown as SpriteAnimationPlayOptions),
      'options.extra',
    );

    expect({
      clip: anim.currentClip,
      frame: anim.frameIndex,
      elapsed: anim.elapsedMs,
      playing: anim.playing,
      paused: anim.paused,
      speed: anim.speed,
    }).toEqual(snapshot);
  });

  test('setSpeed 缩放推进量、保留已累计 elapsedMs；play options.speed 持久生效', () => {
    const walk = makeClip('walk', [frameAt(0, 100), frameAt(1, 100)]);
    const fast = makeClip('fast', [frameAt(2, 100, 'f0'), frameAt(3, 100, 'f1')], {
      playbackRate: 2,
    });
    const anim = new SpriteAnimation([walk, fast]);

    anim.setSpeed(2);
    expect(anim.speed).toBe(2);
    expect(anim.playbackRate).toBe(2);
    const r1 = anim.update(50); // 50 * 2 = 100 → 进入帧 1
    expect(r1.frameIndex).toBe(1);
    expect(r1.changedFrame).toBe(true);
    expect(anim.elapsedMs).toBe(0);

    anim.setSpeed(0.5);
    const r2 = anim.update(100); // 100 * 0.5 = 50
    expect(r2.frameIndex).toBe(1);
    expect(r2.changedFrame).toBe(false);
    expect(anim.elapsedMs).toBe(50);

    anim.setSpeed(1);
    const r3 = anim.update(25);
    expect(anim.elapsedMs).toBe(75);
    expect(r3.changedFrame).toBe(false);
    anim.setSpeed(2);
    const r4 = anim.update(12.5); // 12.5 * 2 = 25 → 75 + 25 = 100 精确边界
    expect(r4.changedFrame).toBe(true);
    expect(r4.frameIndex).toBe(0);
    expect(anim.elapsedMs).toBe(0);

    // clip.playbackRate 与 speed 相乘。
    anim.play('fast', { speed: 2 }); // 持久设置 speed=2；进入 fast 帧 0，不触发事件
    expect(anim.speed).toBe(2);
    expect(anim.currentClip).toBe('fast');
    expect(anim.frameIndex).toBe(0);
    const r5 = anim.update(25); // 25 * (2 * 2) = 100 → fast 帧 1
    expect(r5.changedFrame).toBe(true);
    expect(r5.frameIndex).toBe(1);
    expect(r5.events).toEqual(['f1']);

    const invalidSpeeds: readonly unknown[] = [0, -1, NaN, Infinity, -Infinity, '2'];
    for (const rate of invalidSpeeds) {
      expectInvalid(() => anim.setSpeed(rate as number), 'speed');
    }
    expect(anim.speed).toBe(2);
    expect(anim.frameIndex).toBe(1);
  });

  test('速率乘积或 delta × 速率溢出为非有限数：抛 INVALID_ARGUMENT 且不修改状态', () => {
    const clip = makeClip('idle', [frameAt(0, 100, 'i0'), frameAt(1, 100, 'i1')]);
    const anim = new SpriteAnimation([clip]);
    anim.setSpeed(1e308);
    const before = {
      frame: anim.frameIndex,
      elapsed: anim.elapsedMs,
      playing: anim.playing,
      finished: anim.finished,
      speed: anim.speed,
    };
    expectInvalid(() => anim.update(2), 'deltaMs');
    expect({
      frame: anim.frameIndex,
      elapsed: anim.elapsedMs,
      playing: anim.playing,
      finished: anim.finished,
      speed: anim.speed,
    }).toEqual(before);

    const overflowingClip = makeClip('overflow', [frameAt(0, 100)], { playbackRate: 1e308 });
    const overflowAnim = new SpriteAnimation([overflowingClip]);
    overflowAnim.setSpeed(1e308);
    expectInvalid(() => overflowAnim.update(1), 'speed');
    expect(overflowAnim.frameIndex).toBe(0);
    expect(overflowAnim.elapsedMs).toBe(0);
    expect(overflowAnim.playing).toBe(true);
    expect(overflowAnim.finished).toBe(false);
  });

  test('非法 deltaMs 抛 INVALID_ARGUMENT 且不修改状态', () => {
    const clip = makeClip('idle', [frameAt(0, 100, 'a'), frameAt(1, 100, 'b')]);
    const anim = new SpriteAnimation([clip]);
    anim.update(30);

    const invalidDeltas: readonly unknown[] = [-0.001, -1, NaN, Infinity, -Infinity, '10', null, undefined];
    for (const delta of invalidDeltas) {
      expectInvalid(() => anim.update(delta as number), 'deltaMs');
      expect(anim.frameIndex).toBe(0);
      expect(anim.elapsedMs).toBe(30);
      expect(anim.completedLoops).toBe(0);
      expect(anim.playing).toBe(true);
      expect(anim.finished).toBe(false);
    }

    // -0 等价于 0：no-op。
    const negZero = anim.update(-0);
    expect(negZero.changedFrame).toBe(false);
    expect(negZero.events).toEqual([]);
    expect(anim.elapsedMs).toBe(30);
  });
});

// ── 6. 确定性、状态隔离、toSprite、SpriteBatch 集成 ─────────────────

describe('SpriteAnimation 确定性与渲染集成', () => {
  test('确定性重复运行：同样 delta 序列产生完全一致的快照与事件；多状态机互相隔离', () => {
    const clips = [
      makeClip('idle', [frameAt(0, 80, 'i0'), frameAt(1, 120, 'i1')]),
      makeClip('attack', [frameAt(2, 40, 'a0'), frameAt(3, 60, 'a1'), frameAt(4, 90, 'a2')], {
        loop: false,
      }),
    ];
    const deltas = [0, 16, 33, 64, 100, 7, 250, 1, 1000, 16, 500, 0, 80, 120];

    const run = () => {
      const anim = new SpriteAnimation(clips, { initialClip: 'idle' });
      const log: unknown[] = [];
      for (const delta of deltas) {
        const update = anim.update(delta);
        log.push({
          update,
          frameIndex: anim.frameIndex,
          frame: anim.frame,
          uvRect: anim.uvRect,
          elapsedMs: anim.elapsedMs,
          playing: anim.playing,
          paused: anim.paused,
          finished: anim.finished,
          completedLoops: anim.completedLoops,
        });
        if (delta === 250) anim.pause();
        if (delta === 7) anim.resume();
      }
      anim.play('attack');
      log.push(anim.update(1000));
      anim.play('idle', { restart: true });
      log.push(anim.update(120));
      return log;
    };

    expect(run()).toEqual(run());

    // 多个状态机共享同一 clip 定义但进度互相隔离。
    const a = new SpriteAnimation(clips);
    const b = new SpriteAnimation(clips);
    a.update(150);
    a.pause();
    a.stop();
    expect(b.frameIndex).toBe(0);
    expect(b.elapsedMs).toBe(0);
    const bUpdate = b.update(80);
    expect(bUpdate.frameIndex).toBe(1);
    expect(a.frameIndex).toBe(0);
    expect(a.elapsedMs).toBe(0);
  });

  test('toSprite 返回替换 uvRect 的新对象、不修改输入，并校验 base Sprite', () => {
    const clip = makeClip('idle', [frameAt(0, 100, 'i0'), frameAt(1, 100, 'i1')]);
    const anim = new SpriteAnimation([clip]);
    anim.update(100);
    expect(anim.frameIndex).toBe(1);

    const base: Sprite = {
      texture: 9 as TextureHandle,
      x: 10,
      y: 20,
      width: 32,
      height: 48,
      originX: 0.5,
      originY: 0.5,
      rotation: 0.25,
      tint: [1, 0.5, 0.25, 1],
      uvRect: uvRect(0, 0, 0.1, 0.1),
    };
    const baseSnapshot = JSON.parse(JSON.stringify(base)) as Sprite;
    const sprite = anim.toSprite(base);

    expect(sprite).not.toBe(base);
    expect(sprite).toEqual({
      ...base,
      uvRect: atlasUv(1),
    });
    expect(sprite.uvRect).not.toBe(anim.uvRect);
    expect(base).toEqual(baseSnapshot);
    expect(sprite.uvRect).toEqual(anim.getSpriteUvRect());

    // 修改动画帧后，已生成的 sprite 保持其 uvRect 副本不变。
    anim.update(100);
    expect(anim.frameIndex).toBe(0);
    expect(sprite.uvRect).toEqual(atlasUv(1));

    // base 缺少 uvRect 时补齐当前帧并可被 SpriteBatch 校验接受。
    const noUv: Sprite = { texture: 9 as TextureHandle, x: 0, y: 0, width: 8, height: 8 };
    const completed = anim.toSprite(noUv);
    expect(completed.uvRect).toEqual(atlasUv(0));
    expect(noUv.uvRect).toBeUndefined();

    const invalidBases: readonly unknown[] = [
      null,
      { ...base, width: 0 },
      { ...base, height: -1 },
      { ...base, x: NaN },
      { ...base, originX: 2 },
      { ...base, rotation: Infinity },
      { ...base, tint: [1, 1, 1] },
      { ...base, uvRect: { u0: 0, v0: 0, u1: 1 } },
    ];
    for (const invalid of invalidBases) {
      expectEngineError(() => anim.toSprite(invalid as Sprite), 'INVALID_ARGUMENT');
    }
    expect(anim.frameIndex).toBe(0);
    expect(anim.elapsedMs).toBe(0);
  });

  test('与真实 SpriteBatch + Null 设备集成：add 接受 animator.toSprite，渲染统计正确且资源显式释放', () => {
    const shader: SpriteBatchShader = {
      vertexCode: 'fake vertex stage (Null device never compiles)',
      fragmentCode: 'fake fragment stage (Null device never compiles)',
      vertexBindings: { uniformBlocks: [], textures: [] },
      fragmentBindings: { uniformBlocks: [], textures: [] },
    };
    const device = new NullGraphicsDevice({ screenWidth: 320, screenHeight: 180 });
    const batch = new SpriteBatch(device, { shader, maxSpritesPerDraw: 4 });
    const camera = new OrthographicCamera2D({ viewportWidth: 320, viewportHeight: 180 });
    const texture = device.createTexture({
      label: 'hero-atlas',
      width: 64,
      height: 64,
      format: 'RGBA8',
      usage: ['sampled'],
    });

    const idle = makeClip('idle', [
      frameAt(0, 100, 'idle-0'),
      frameAt(1, 100, 'idle-1'),
    ]);
    const anim = new SpriteAnimation([idle], { initialClip: 'idle' });
    const update = anim.update(100);
    expect(update.events).toEqual(['idle-1']);
    expect(anim.frameIndex).toBe(1);

    const base: Sprite = { texture, x: 16, y: 24, width: 32, height: 32 };
    const sprite = anim.toSprite(base);
    expect(sprite.uvRect).toEqual(atlasUv(1));
    batch.add(sprite);

    const encoder = device.beginFrame();
    const pass = encoder.beginPass({ targets: [device.getScreenRenderTarget().id] });
    const stats = batch.render(pass, camera);
    encoder.endPass();
    device.submit(encoder);
    device.present();

    expect(stats).toEqual({
      sprites: 1,
      batches: 1,
      drawCalls: 1,
      vertices: 4,
      indices: 6,
    });
    const quad = computeSpriteQuad(sprite);
    // TL/TR/BR/BL 的 UV 使用当前帧 uvRect（v 向上）：(u0,v1)/(u1,v1)/(u1,v0)/(u0,v0)。
    expect([quad[2], quad[3], quad[10], quad[11], quad[18], quad[19], quad[26], quad[27]]).toEqual([
      atlasUv(1).u0,
      atlasUv(1).v1,
      atlasUv(1).u1,
      atlasUv(1).v1,
      atlasUv(1).u1,
      atlasUv(1).v0,
      atlasUv(1).u0,
      atlasUv(1).v0,
    ]);

    batch.dispose();
    device.destroy(texture);
    expect(device.getStats().resourcesLive).toBe(0);
  });
});

// ── 7. 静态边界与文档 ───────────────────────────────────────────────

describe('renderer-2d 动画模块静态边界', () => {
  const srcDir = join(REPO_ROOT, 'packages', 'renderer-2d', 'src');
  const sourceFiles = readdirSync(srcDir)
    .filter((name) => name.endsWith('.ts'))
    .sort();

  test('源码文件齐全；sprite-animation.ts 已由 index.ts 导出', () => {
    expect(sourceFiles).toEqual([
      'camera.ts',
      'index.ts',
      'sprite-animation.ts',
      'sprite-batch.ts',
      'validation.ts',
    ]);
    const indexSource = readFileSync(join(srcDir, 'index.ts'), 'utf8');
    expect(indexSource).toContain("from './sprite-animation'");
    expect(indexSource).toContain('SpriteAnimation');
    expect(indexSource).toContain('SpriteAnimator');
  });

  test('源码无平台 / DOM / Node / 渠道 / 后端名 / 定时器 / 随机 / 时钟 / any / 手写 shader', () => {
    const forbidden: readonly (readonly [string, RegExp])[] = [
      ['WebGL2Context', /\bWebGL2Context\b/],
      ['WebGL2GraphicsDevice', /\bWebGL2GraphicsDevice\b/],
      ['NullGraphicsDevice', /\bNullGraphicsDevice\b/],
      ['WebGPUDevice', /\bWebGPUDevice\b/],
      ['DOM', /\b(?:navigator|document|window|requestAnimationFrame)\b/],
      ['timers', /\b(?:setTimeout|setInterval|clearTimeout|clearInterval|queueMicrotask)\b/],
      ['wall clock', /\b(?:Date|performance)\b/],
      ['random', /\bMath\.random\b/],
      ['platform package', /@ventogame\/platform/],
      ['rpg package', /@ventogame\/rpg/],
      ['channel package', /@ventogame\/channel/],
      ['channel names', /\b(?:wechat|poki|adsense|crazygames|douyin|tiktok)\b/i],
      ['node import', /\bfrom\s+['"]node:/],
      ['node require', /\brequire\s*\(/],
      ['node process', /\bprocess\b/],
      ['node Buffer', /\bBuffer\b/],
      ['any type', /\bany\b/],
      ['manual shader', /#version\b/],
      ['manual shader', /\b(?:fn|void)\s+main\b/],
      ['manual shader', /@(?:vertex|fragment)\b/],
      ['backend branch', /(?:backend|Backend)\s*===?\s*['"`]/],
      ['backend branch', /['"`](?:webgpu|webgl2|null)['"`]\s*===?/],
      ['backend branch', /===\s*['"`](?:webgpu|webgl2|null)['"`]/],
    ];
    const allowedSpecifiers = new Set(['@ventogame/core', '@ventogame/graphics']);

    for (const file of sourceFiles) {
      const raw = readFileSync(join(srcDir, file), 'utf8');
      const code = stripComments(raw);
      for (const [label, pattern] of forbidden) {
        expect(code, `${file}: forbidden ${label} (${String(pattern)})`).not.toMatch(pattern);
      }
      const specifiers = [...code.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)].map(
        (match) => match[1] ?? '',
      );
      const dynamicSpecifiers = [...code.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)].map(
        (match) => match[1] ?? '',
      );
      for (const specifier of [...specifiers, ...dynamicSpecifiers]) {
        const allowed = specifier.startsWith('./') || allowedSpecifiers.has(specifier);
        expect(allowed, `${file}: unexpected import "${specifier}"`).toBe(true);
      }
    }
  });

  test('package.json 依赖不变（仅 core / graphics，无第三方 / dev 依赖）', () => {
    const raw = readFileSync(join(REPO_ROOT, 'packages', 'renderer-2d', 'package.json'), 'utf8');
    const pkg = JSON.parse(raw) as {
      readonly dependencies?: Record<string, string>;
      readonly devDependencies?: Record<string, string>;
      readonly peerDependencies?: Record<string, string>;
    };
    expect(Object.keys(pkg.dependencies ?? {}).sort()).toEqual([
      '@ventogame/core',
      '@ventogame/graphics',
    ]);
    expect(pkg.devDependencies).toBeUndefined();
    expect(pkg.peerDependencies).toBeUndefined();
  });

  test('README 记录 SpriteAnimation 章节、证据等级与限制', () => {
    const readme = readFileSync(join(REPO_ROOT, 'packages', 'renderer-2d', 'README.md'), 'utf8');
    expect(readme).toContain('SpriteAnimation');
    expect(readme).toContain('证据等级');
    expect(readme).toContain('限制');
    expect(readme).toContain('loopStartIndex');
    expect(readme).toContain('event');
  });
});
