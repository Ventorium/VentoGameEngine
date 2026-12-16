/**
 * Engine 商业化运行时基础测试（P4 垂直切片）。
 *
 * 覆盖：
 * - AdState：挂起主循环 / 帧请求不泄漏 / 输入屏蔽 / 静音钩子 / 幂等 / 与 pause/stop/start/resume
 *   和平台 onHide/onShow 叠加 / dispose 清理；
 * - gameplay-state 上报点：gameplayStart/Stop 序列、显式 loading / happyTime、异常隔离；
 * - 与真实 InputState 集成；
 * - 静态边界：Engine 不依赖 platform-services / DOM / 渠道名，无系统时钟 / 随机数。
 */

import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as ts from 'typescript';

import { EngineError, type LogRecord } from '../packages/core/src/index';
import {
  AdState,
  Engine,
  type EngineOptions,
  type GameplayStateSink,
  type InputShieldTarget,
} from '../packages/engine/src/index';
import { InputState } from '../packages/input/src/index';
import { HeadlessPlatform } from '../packages/platform/src/index';

const NOOP_SINK = { write(): void {} };

function captureError(fn: () => unknown): EngineError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(EngineError);
    return err as EngineError;
  }
  throw new Error('expected function to throw');
}

function createEngine(overrides: Partial<EngineOptions> = {}): {
  engine: Engine;
  platform: HeadlessPlatform;
} {
  const platform = new HeadlessPlatform({ frameDeltaMs: 16 });
  const engine = new Engine({
    platform,
    logSink: NOOP_SINK,
    loop: { fixedStepMs: 16 },
    ...overrides,
  });
  return { engine, platform };
}

interface RecordingGameplaySink extends GameplayStateSink {
  readonly log: string[];
}

function createGameplaySink(): RecordingGameplaySink {
  const log: string[] = [];
  return {
    log,
    loadingStart() {
      log.push('loadingStart');
    },
    loadingStop() {
      log.push('loadingStop');
    },
    gameplayStart() {
      log.push('gameplayStart');
    },
    gameplayStop() {
      log.push('gameplayStop');
    },
    happyTime() {
      log.push('happyTime');
    },
  };
}

describe('AdState 独立控制器', () => {
  test('幂等 enter / exit，inputShield 与 audioMute 各调用一次', () => {
    const shieldLog: boolean[] = [];
    const muteLog: boolean[] = [];
    const state = new AdState({
      inputShield: {
        setSuspended(suspended) {
          shieldLog.push(suspended);
        },
      },
      audioMute: (muted) => muteLog.push(muted),
    });

    expect(state.active).toBe(false);
    expect(state.inputShielded).toBe(false);
    expect(state.audioMuted).toBe(false);

    expect(state.enter()).toBe(true);
    expect(state.enter()).toBe(false);
    expect(state.active).toBe(true);
    expect(state.inputShielded).toBe(true);
    expect(state.audioMuted).toBe(true);
    expect(shieldLog).toEqual([true]);
    expect(muteLog).toEqual([true]);

    expect(state.exit()).toBe(true);
    expect(state.exit()).toBe(false);
    expect(state.active).toBe(false);
    expect(state.inputShielded).toBe(false);
    expect(state.audioMuted).toBe(false);
    expect(shieldLog).toEqual([true, false]);
    expect(muteLog).toEqual([true, false]);
  });

  test('静音 = active || hidden：hide/public 叠加不重复调用', () => {
    const muteLog: boolean[] = [];
    const state = new AdState({ audioMute: { setMuted: (muted) => muteLog.push(muted) } });

    state.setHidden(true);
    expect(state.audioMuted).toBe(true);
    state.setHidden(true);
    expect(muteLog).toEqual([true]);

    state.enter();
    expect(muteLog).toEqual([true]);
    state.setHidden(false);
    expect(state.audioMuted).toBe(true);
    expect(muteLog).toEqual([true]);

    state.exit();
    expect(state.audioMuted).toBe(false);
    expect(muteLog).toEqual([true, false]);

    state.setHidden(true);
    state.exit(); // 未激活时 exit 无副作用且不改 hidden 静音
    expect(state.audioMuted).toBe(true);
    expect(muteLog).toEqual([true, false, true]);

    state.dispose();
    expect(state.audioMuted).toBe(false);
    expect(state.hidden).toBe(false);
    expect(muteLog).toEqual([true, false, true, false]);
  });

  test('支持 suspend()/resume() 目标；钩子抛错被隔离并回调 onHookError', () => {
    const calls: string[] = [];
    const errors: string[] = [];
    const target: InputShieldTarget = {
      suspend() {
        calls.push('suspend');
        throw new Error('shield boom');
      },
      resume() {
        calls.push('resume');
      },
    };
    const state = new AdState({
      inputShield: target,
      audioMute: () => {
        throw new Error('mute boom');
      },
      onHookError: (failure) => {
        errors.push(failure.source);
        throw new Error('logger boom');
      },
    });

    expect(() => state.enter()).not.toThrow();
    expect(state.active).toBe(true);
    expect(state.inputShielded).toBe(true);
    expect(state.audioMuted).toBe(true);
    expect(() => state.exit()).not.toThrow();
    expect(state.active).toBe(false);
    expect(calls).toEqual(['suspend', 'resume']);
    expect(errors).toEqual(['input-shield', 'audio-mute', 'audio-mute']);
  });

  test('同时提供 setSuspended 与 suspend/resume 时只走 setSuspended', () => {
    const calls: string[] = [];
    const state = new AdState({
      inputShield: {
        setSuspended(suspended) {
          calls.push(`set:${suspended}`);
        },
        suspend() {
          calls.push('suspend');
        },
        resume() {
          calls.push('resume');
        },
      },
    });
    state.enter();
    state.exit();
    expect(calls).toEqual(['set:true', 'set:false']);
  });

  test('非法钩子形状 / 参数抛 INVALID_ARGUMENT', () => {
    expect(captureError(() => new AdState({ inputShield: {} as InputShieldTarget })).code).toBe(
      'INVALID_ARGUMENT',
    );
    expect(captureError(() => new AdState({ inputShield: {} as InputShieldTarget })).details?.path).toBe(
      'inputShield',
    );
    const badMute = captureError(() => new AdState({ audioMute: {} as unknown as (m: boolean) => void }));
    expect(badMute.code).toBe('INVALID_ARGUMENT');
    expect(badMute.details?.path).toBe('audioMute');

    const state = new AdState();
    const badHidden = captureError(() => state.setHidden('yes' as unknown as boolean));
    expect(badHidden.code).toBe('INVALID_ARGUMENT');
    expect(badHidden.details?.path).toBe('hidden');
  });
});

describe('Engine AdState：挂起主循环与帧调度', () => {
  function setupWithMetrics() {
    let fixedCalls = 0;
    let frameTaskCalls = 0;
    let renderCalls = 0;
    let frameEvents = 0;
    const platform = new HeadlessPlatform({ frameDeltaMs: 16 });
    const engine = new Engine({
      platform,
      logSink: NOOP_SINK,
      loop: { fixedStepMs: 16 },
      renderer: {
        render() {
          renderCalls += 1;
        },
      },
    });
    engine.scheduler.add(
      () => {
        fixedCalls += 1;
      },
      { phase: 'fixed', name: 'test-fixed' },
    );
    engine.scheduler.add(
      () => {
        frameTaskCalls += 1;
      },
      { phase: 'frame', name: 'test-frame' },
    );
    engine.events.on('frame', () => {
      frameEvents += 1;
    });
    return {
      engine,
      platform,
      metrics: () => ({ fixedCalls, frameTaskCalls, renderCalls, frameEvents }),
    };
  }

  test('广告态期间不步进 / 不渲染 / 不计帧 / 帧请求不泄漏，退出后继续', () => {
    const { engine, platform, metrics } = setupWithMetrics();
    const adEvents: Array<{ active: boolean; previous: boolean }> = [];
    engine.events.on('adStateChanged', (event) => adEvents.push(event));

    engine.start();
    platform.pump(3);
    const before = metrics();
    const framesBefore = engine.loop.frameCount;
    expect(before.fixedCalls).toBeGreaterThan(0);
    expect(before.frameTaskCalls).toBe(3);
    expect(before.renderCalls).toBe(3);
    expect(before.frameEvents).toBe(3);
    expect(framesBefore).toBe(3);
    expect(platform.frame.pendingCount).toBe(1);

    engine.enterAdState();
    expect(engine.adActive).toBe(true);
    expect(engine.inputShielded).toBe(true);
    expect(engine.audioMuted).toBe(true);
    expect(platform.frame.pendingCount).toBe(0);
    expect(adEvents).toEqual([{ active: true, previous: false }]);

    // 广告期间平台帧泵推进时间，但不执行引擎 tick
    expect(platform.pump(10)).toBe(0);
    expect(metrics()).toEqual(before);
    expect(engine.loop.frameCount).toBe(framesBefore);
    expect(engine.loop.stats.fixedSteps).toBeGreaterThan(0);
    const fixedStepsDuringAd = engine.loop.stats.fixedSteps;
    expect(platform.frame.pendingCount).toBe(0);

    // 手动 step 也被挂起（空操作）
    engine.step(10_000);
    expect(metrics()).toEqual(before);
    expect(engine.loop.frameCount).toBe(framesBefore);

    engine.exitAdState();
    expect(engine.adActive).toBe(false);
    expect(adEvents).toEqual([
      { active: true, previous: false },
      { active: false, previous: true },
    ]);
    expect(platform.frame.pendingCount).toBe(1);

    const executed = platform.pump(2);
    expect(executed).toBe(2);
    expect(engine.loop.frameCount).toBe(framesBefore + 2);
    const after = metrics();
    expect(after.frameTaskCalls).toBe(before.frameTaskCalls + 2);
    expect(after.renderCalls).toBe(before.renderCalls + 2);
    expect(after.frameEvents).toBe(before.frameEvents + 2);
    expect(after.fixedCalls).toBeGreaterThan(before.fixedCalls);
    expect(engine.loop.stats.fixedSteps).toBeGreaterThan(fixedStepsDuringAd);
    expect(platform.frame.pendingCount).toBe(1);

    engine.dispose();
    expect(platform.frame.pendingCount).toBe(0);
  });

  test('重复 enter / exit 完全幂等（钩子与事件只触发一次）', () => {
    const log: string[] = [];
    const { engine } = createEngine({
      inputShield: {
        setSuspended(suspended) {
          log.push(`shield:${suspended}`);
        },
      },
      audioMute: (muted) => log.push(`mute:${muted}`),
      gameplayState: {
        gameplayStart() {
          log.push('gameplayStart');
        },
        gameplayStop() {
          log.push('gameplayStop');
        },
      },
    });
    engine.events.on('adStateChanged', (event) => log.push(`ad:${event.active}:${event.previous}`));

    engine.start();
    log.length = 0;

    engine.enterAdState();
    engine.enterAdState();
    engine.enterAdState();
    expect(log).toEqual(['shield:true', 'mute:true', 'gameplayStop', 'ad:true:false']);

    log.length = 0;
    engine.exitAdState();
    engine.exitAdState();
    expect(log).toEqual(['shield:false', 'mute:false', 'gameplayStart', 'ad:false:true']);

    // 再次进入仍可工作
    log.length = 0;
    engine.enterAdState();
    expect(log).toEqual(['shield:true', 'mute:true', 'gameplayStop', 'ad:true:false']);
    engine.dispose();
  });

  test('进入广告前 paused / created / stopped → 退出后不自动运行', () => {
    // created
    {
      const { engine, platform } = createEngine();
      engine.enterAdState();
      engine.exitAdState();
      expect(engine.state).toBe('created');
      expect(platform.frame.pendingCount).toBe(0);
      platform.pump(2);
      expect(engine.loop.frameCount).toBe(0);
      engine.dispose();
    }
    // paused
    {
      const { engine, platform } = createEngine();
      engine.start();
      platform.pump(1);
      engine.pause();
      engine.enterAdState();
      engine.exitAdState();
      expect(engine.state).toBe('paused');
      expect(platform.frame.pendingCount).toBe(0);
      platform.pump(3);
      expect(engine.loop.frameCount).toBe(1);
      engine.resume();
      platform.pump(1);
      expect(engine.loop.frameCount).toBe(2);
      engine.dispose();
    }
    // stopped
    {
      const { engine, platform } = createEngine();
      engine.start();
      engine.stop();
      engine.enterAdState();
      engine.exitAdState();
      expect(engine.state).toBe('stopped');
      expect(platform.frame.pendingCount).toBe(0);
      engine.dispose();
    }
  });

  test('广告期间 pause / resume / stop / start 组合：广告期间不恢复帧循环，退出按最新状态', () => {
    // pause during ad → exit stays paused → resume resumes
    {
      const sink = createGameplaySink();
      const platform2 = new HeadlessPlatform({ frameDeltaMs: 16 });
      const engine2 = new Engine({ platform: platform2, logSink: NOOP_SINK, gameplayState: sink });
      engine2.start();
      expect(sink.log).toEqual(['gameplayStart']);
      engine2.enterAdState();
      expect(sink.log).toEqual(['gameplayStart', 'gameplayStop']);
      engine2.pause();
      expect(sink.log).toEqual(['gameplayStart', 'gameplayStop']);
      expect(platform2.frame.pendingCount).toBe(0);
      engine2.exitAdState();
      expect(engine2.state).toBe('paused');
      expect(sink.log).toEqual(['gameplayStart', 'gameplayStop']);
      expect(platform2.frame.pendingCount).toBe(0);
      platform2.pump(3);
      expect(engine2.loop.frameCount).toBe(0);
      engine2.resume();
      expect(sink.log).toEqual(['gameplayStart', 'gameplayStop', 'gameplayStart']);
      expect(platform2.frame.pendingCount).toBe(1);
      engine2.dispose();
    }

    // resume during ad → state running but no frames until exit
    {
      const sink = createGameplaySink();
      const platform2 = new HeadlessPlatform({ frameDeltaMs: 16 });
      const engine2 = new Engine({ platform: platform2, logSink: NOOP_SINK, gameplayState: sink });
      engine2.start();
      engine2.pause();
      expect(sink.log).toEqual(['gameplayStart', 'gameplayStop']);
      engine2.enterAdState();
      expect(sink.log).toEqual(['gameplayStart', 'gameplayStop']);
      engine2.resume();
      expect(engine2.state).toBe('running');
      expect(sink.log).toEqual(['gameplayStart', 'gameplayStop']);
      expect(platform2.frame.pendingCount).toBe(0);
      platform2.pump(3);
      expect(engine2.loop.frameCount).toBe(0);
      engine2.exitAdState();
      expect(sink.log).toEqual(['gameplayStart', 'gameplayStop', 'gameplayStart']);
      expect(platform2.frame.pendingCount).toBe(1);
      platform2.pump(1);
      expect(engine2.loop.frameCount).toBe(1);
      engine2.dispose();
    }

    // stop during ad → exit stays stopped
    {
      const { engine, platform } = createEngine();
      engine.start();
      engine.enterAdState();
      engine.stop();
      engine.exitAdState();
      expect(engine.state).toBe('stopped');
      expect(platform.frame.pendingCount).toBe(0);
      engine.dispose();
    }

    // start during ad (from created) → running but no frames / no gameplayStart until exit
    {
      const sink = createGameplaySink();
      const platform = new HeadlessPlatform({ frameDeltaMs: 16 });
      const engine = new Engine({ platform, logSink: NOOP_SINK, gameplayState: sink });
      engine.enterAdState();
      engine.start();
      expect(engine.state).toBe('running');
      expect(sink.log).toEqual([]);
      expect(platform.frame.pendingCount).toBe(0);
      platform.pump(2);
      expect(engine.loop.frameCount).toBe(0);
      engine.exitAdState();
      expect(sink.log).toEqual(['gameplayStart']);
      expect(platform.frame.pendingCount).toBe(1);
      platform.pump(1);
      expect(engine.loop.frameCount).toBe(1);
      engine.dispose();
    }
  });

  test('autoLifecycle onHide/onShow 与广告态叠加', () => {
    const log: string[] = [];
    const platform = new HeadlessPlatform({ frameDeltaMs: 16 });
    const engine = new Engine({
      platform,
      logSink: NOOP_SINK,
      inputShield: {
        setSuspended(suspended) {
          log.push(`shield:${suspended}`);
        },
      },
      audioMute: (muted) => log.push(`mute:${muted}`),
      gameplayState: {
        gameplayStart() {
          log.push('gameplayStart');
        },
        gameplayStop() {
          log.push('gameplayStop');
        },
      },
    });
    engine.events.on('stateChanged', (event) => log.push(`state:${event.to}`));
    engine.events.on('adStateChanged', (event) => log.push(`ad:${event.active}`));

    engine.start();
    log.length = 0;
    expect(engine.visible).toBe(true);

    engine.enterAdState();
    expect(log).toEqual(['shield:true', 'mute:true', 'gameplayStop', 'ad:true']);
    log.length = 0;

    // onHide during ad：paused + 保持静音（不重复调用）
    platform.lifecycle.emitHide();
    expect(engine.visible).toBe(false);
    expect(engine.state).toBe('paused');
    expect(engine.audioMuted).toBe(true);
    expect(log).toEqual(['state:paused']);
    expect(platform.frame.pendingCount).toBe(0);

    // onShow while still in ad：resume 逻辑状态 running，但不得恢复帧循环 / gameplayStart / 解除静音
    log.length = 0;
    platform.lifecycle.emitShow();
    expect(engine.visible).toBe(true);
    expect(engine.state).toBe('running');
    expect(engine.adActive).toBe(true);
    expect(engine.audioMuted).toBe(true);
    expect(platform.frame.pendingCount).toBe(0);
    expect(log).toEqual(['state:running']);
    platform.pump(3);
    expect(engine.loop.frameCount).toBe(0);

    // 退出广告且可见 → 恢复静音、屏蔽、帧调度与 gameplayStart
    log.length = 0;
    engine.exitAdState();
    expect(log).toEqual(['shield:false', 'mute:false', 'gameplayStart', 'ad:false']);
    expect(engine.audioMuted).toBe(false);
    expect(engine.inputShielded).toBe(false);
    expect(platform.frame.pendingCount).toBe(1);
    platform.pump(1);
    expect(engine.loop.frameCount).toBe(1);
    engine.dispose();
  });

  test('广告中隐藏 → 广告退出（仍隐藏）不恢复；onShow 后才恢复主循环与声音', () => {
    const log: string[] = [];
    const platform = new HeadlessPlatform({ frameDeltaMs: 16 });
    const engine = new Engine({
      platform,
      logSink: NOOP_SINK,
      audioMute: (muted) => log.push(`mute:${muted}`),
      inputShield: {
        setSuspended(suspended) {
          log.push(`shield:${suspended}`);
        },
      },
      gameplayState: {
        gameplayStart() {
          log.push('gameplayStart');
        },
        gameplayStop() {
          log.push('gameplayStop');
        },
      },
    });
    engine.events.on('stateChanged', (event) => log.push(`state:${event.to}`));
    engine.events.on('adStateChanged', (event) => log.push(`ad:${event.active}`));

    engine.start();
    engine.enterAdState();
    log.length = 0;

    platform.lifecycle.emitHide();
    expect(engine.visible).toBe(false);
    expect(engine.state).toBe('paused');
    expect(engine.audioMuted).toBe(true);
    expect(log).toEqual(['state:paused']);

    log.length = 0;
    engine.exitAdState();
    // 仍隐藏：保持静音、无 gameplayStart、无帧请求
    expect(log).toEqual(['shield:false', 'ad:false']);
    expect(engine.audioMuted).toBe(true);
    expect(engine.gameplayReported).toBe(false);
    expect(platform.frame.pendingCount).toBe(0);
    expect(engine.state).toBe('paused');

    log.length = 0;
    platform.lifecycle.emitShow();
    expect(engine.visible).toBe(true);
    expect(engine.audioMuted).toBe(false);
    expect(engine.state).toBe('running');
    expect(engine.gameplayReported).toBe(true);
    expect(platform.frame.pendingCount).toBe(1);
    expect(log).toEqual(['mute:false', 'state:running', 'gameplayStart']);
    platform.pump(1);
    expect(engine.loop.frameCount).toBe(1);
    engine.dispose();
  });

  test('无广告时 onHide 静音并暂停，onShow 恢复（audioMute 钩子）', () => {
    const log: string[] = [];
    const { engine, platform } = createEngine({
      audioMute: (muted) => log.push(`mute:${muted}`),
    });
    engine.start();
    expect(platform.frame.pendingCount).toBe(1);
    platform.lifecycle.emitHide();
    expect(log).toEqual(['mute:true']);
    expect(engine.audioMuted).toBe(true);
    expect(engine.state).toBe('paused');
    expect(platform.frame.pendingCount).toBe(0);
    platform.lifecycle.emitShow();
    expect(log).toEqual(['mute:true', 'mute:false']);
    expect(engine.audioMuted).toBe(false);
    expect(engine.state).toBe('running');
    expect(platform.frame.pendingCount).toBe(1);
    engine.dispose();
  });

  test('autoLifecycle=false 时 onHide/onShow 不暂停、不静音、不阻断帧调度', () => {
    const log: string[] = [];
    const { engine, platform } = createEngine({
      autoLifecycle: false,
      audioMute: (muted) => log.push(`mute:${muted}`),
    });
    engine.start();
    platform.lifecycle.emitHide();
    expect(engine.visible).toBe(false);
    expect(engine.state).toBe('running');
    expect(engine.audioMuted).toBe(false);
    expect(log).toEqual([]);
    expect(platform.frame.pendingCount).toBe(1);
    platform.pump(1);
    expect(engine.loop.frameCount).toBe(1);
    platform.lifecycle.emitShow();
    expect(engine.visible).toBe(true);
    engine.dispose();
  });

  test('audioMute / inputShield 钩子抛错被隔离（不崩溃、记日志、状态保持正确）', () => {
    const logs: LogRecord[] = [];
    const calls: string[] = [];
    const platform = new HeadlessPlatform({ frameDeltaMs: 16 });
    const engine = new Engine({
      platform,
      logSink: {
        write(record) {
          logs.push(record);
        },
      },
      inputShield: {
        setSuspended(suspended) {
          calls.push(`shield:${suspended}`);
          throw new Error('shield failure');
        },
      },
      audioMute: () => {
        calls.push('mute');
        throw new Error('mute failure');
      },
    });
    engine.start();
    expect(() => engine.enterAdState()).not.toThrow();
    expect(engine.adActive).toBe(true);
    expect(engine.inputShielded).toBe(true);
    expect(engine.audioMuted).toBe(true);
    expect(platform.frame.pendingCount).toBe(0);
    expect(() => engine.exitAdState()).not.toThrow();
    expect(engine.adActive).toBe(false);
    expect(engine.audioMuted).toBe(false);
    expect(calls).toEqual(['shield:true', 'mute', 'shield:false', 'mute']);
    expect(logs.filter((record) => record.level === 'warn').length).toBeGreaterThanOrEqual(4);
    engine.dispose();
  });

  test('adStateChanged 监听器抛错不中断 enter/exit', () => {
    const { engine } = createEngine();
    const seen: boolean[] = [];
    engine.events.on('adStateChanged', () => {
      throw new Error('listener boom');
    });
    engine.events.on('adStateChanged', (event) => seen.push(event.active));
    engine.start();
    // EventBus 在第一个抛错监听器处中断，但 enterAdState 自身不抛错
    expect(() => engine.enterAdState()).not.toThrow();
    expect(engine.adActive).toBe(true);
    expect(() => engine.exitAdState()).not.toThrow();
    expect(engine.adActive).toBe(false);
    expect(seen).toEqual([]);
    engine.dispose();
  });

  test('dispose 在广告态强制清理输入屏蔽与静音', () => {
    const log: string[] = [];
    const { engine, platform } = createEngine({
      inputShield: {
        setSuspended(suspended) {
          log.push(`shield:${suspended}`);
        },
      },
      audioMute: (muted) => log.push(`mute:${muted}`),
    });
    engine.start();
    engine.enterAdState();
    expect(log).toEqual(['shield:true', 'mute:true']);
    expect(() => engine.dispose()).not.toThrow();
    expect(log).toEqual(['shield:true', 'mute:true', 'shield:false', 'mute:false']);
    expect(engine.state).toBe('stopped');
    expect(engine.adActive).toBe(false);
    expect(platform.frame.pendingCount).toBe(0);
    // 再次 dispose 安全
    expect(() => engine.dispose()).not.toThrow();
    expect(log).toEqual(['shield:true', 'mute:true', 'shield:false', 'mute:false']);
  });
});

describe('Engine 与真实 InputState 集成', () => {
  test('挂起期间输入被忽略、快照清空，恢复后不产生陈旧 pressed 边沿', () => {
    const input = new InputState();
    const { engine } = createEngine({ inputShield: input });
    engine.start();

    input.handleInput({
      kind: 'key',
      phase: 'down',
      code: 'KeyW',
      key: 'w',
      repeat: false,
      timestampMs: 1,
    });
    input.handleInput({
      kind: 'pointer',
      pointerId: 1,
      pointerType: 'touch',
      phase: 'down',
      x: 10,
      y: 20,
      button: 0,
      buttons: 1,
      pressure: 0.5,
      timestampMs: 2,
    });
    input.handleInput({ kind: 'wheel', deltaX: 3, deltaY: 4, x: 10, y: 20, timestampMs: 3 });
    expect(input.isKeyDown('KeyW')).toBe(true);
    expect(input.isPointerDown(0)).toBe(true);
    input.endFrame();

    engine.enterAdState();
    expect(input.suspended).toBe(true);
    expect(input.isKeyDown('KeyW')).toBe(false);
    expect(input.getPressedKeys()).toEqual([]);
    expect(input.isPointerDown(0)).toBe(false);
    expect(input.getPointers()).toEqual([]);
    expect(input.getWheelDelta()).toEqual({ x: 0, y: 0 });
    expect(input.getEvents()).toEqual([]);
    expect(input.wasKeyPressed('KeyW')).toBe(false);

    // 广告期间输入（包括非法事件）全部被忽略，不更新也不抛错
    input.handleInput({
      kind: 'key',
      phase: 'down',
      code: 'Space',
      key: ' ',
      repeat: false,
      timestampMs: 10,
    });
    input.handleInput({
      kind: 'pointer',
      pointerId: 2,
      pointerType: 'mouse',
      phase: 'down',
      x: 1,
      y: 2,
      button: 0,
      buttons: 1,
      pressure: 1,
      timestampMs: 11,
    });
    input.handleInput({ kind: 'wheel', deltaX: 1, deltaY: 1, x: 0, y: 0, timestampMs: 12 });
    input.handleInput(null as unknown as Parameters<InputState['handleInput']>[0]);
    expect(input.isKeyDown('Space')).toBe(false);
    expect(input.wasKeyPressed('Space')).toBe(false);
    expect(input.isPointerDown(0)).toBe(false);
    expect(input.getWheelDelta()).toEqual({ x: 0, y: 0 });
    expect(input.getEvents()).toEqual([]);
    input.endFrame();

    engine.exitAdState();
    expect(input.suspended).toBe(false);
    // 恢复后旧按键不会产生 pressed 边沿 / 释放边沿
    expect(input.isKeyDown('KeyW')).toBe(false);
    expect(input.wasKeyPressed('KeyW')).toBe(false);
    expect(input.wasKeyReleased('KeyW')).toBe(false);
    expect(input.isPointerDown(0)).toBe(false);
    expect(input.wasPointerPressed(0)).toBe(false);
    expect(input.wasPointerReleased(0)).toBe(false);
    expect(input.getPointer(1)).toBeNull();
    expect(input.isKeyDown('Space')).toBe(false);

    // 恢复后新输入正常
    input.handleInput({
      kind: 'key',
      phase: 'down',
      code: 'KeyA',
      key: 'a',
      repeat: false,
      timestampMs: 20,
    });
    expect(input.isKeyDown('KeyA')).toBe(true);
    expect(input.wasKeyPressed('KeyA')).toBe(true);
    engine.dispose();
  });

  test('支持仅提供 suspend/resume 的结构化目标', () => {
    const calls: string[] = [];
    const { engine } = createEngine({
      inputShield: {
        suspend() {
          calls.push('suspend');
        },
        resume() {
          calls.push('resume');
        },
      },
    });
    engine.enterAdState();
    engine.enterAdState();
    engine.exitAdState();
    engine.exitAdState();
    expect(calls).toEqual(['suspend', 'resume']);
    engine.dispose();
  });
});

describe('Engine gameplay-state 上报点', () => {
  test('start / pause / resume / stop 序列与幂等', () => {
    const sink = createGameplaySink();
    const { engine, platform } = createEngine({ gameplayState: sink });

    expect(engine.gameplayReported).toBe(false);
    engine.start();
    expect(sink.log).toEqual(['gameplayStart']);
    expect(engine.gameplayReported).toBe(true);

    engine.start(); // 已 running：不重复
    expect(sink.log).toEqual(['gameplayStart']);

    engine.pause();
    expect(sink.log).toEqual(['gameplayStart', 'gameplayStop']);
    expect(engine.gameplayReported).toBe(false);
    engine.pause(); // 已 paused：不重复
    expect(sink.log).toEqual(['gameplayStart', 'gameplayStop']);

    engine.resume();
    expect(sink.log).toEqual(['gameplayStart', 'gameplayStop', 'gameplayStart']);
    engine.resume();
    expect(sink.log).toEqual(['gameplayStart', 'gameplayStop', 'gameplayStart']);

    engine.stop();
    expect(sink.log).toEqual(['gameplayStart', 'gameplayStop', 'gameplayStart', 'gameplayStop']);
    expect(() => engine.stop()).not.toThrow();
    expect(sink.log).toHaveLength(4);
    expect(sink.log[sink.log.length - 1]).toBe('gameplayStop');

    platform.pump(2);
    expect(engine.loop.frameCount).toBe(0);
    engine.dispose();
  });

  test('广告态与 gameplay 序列：enter → stop，exit → start，期间 pause/resume 不误报', () => {
    const sink = createGameplaySink();
    const { engine } = createEngine({ gameplayState: sink });

    engine.start();
    engine.enterAdState();
    engine.enterAdState();
    expect(sink.log).toEqual(['gameplayStart', 'gameplayStop']);

    engine.pause();
    expect(sink.log).toEqual(['gameplayStart', 'gameplayStop']);
    engine.enterAdState(); // 重复 enter 仍无副作用
    expect(sink.log).toEqual(['gameplayStart', 'gameplayStop']);

    engine.exitAdState();
    engine.exitAdState();
    expect(sink.log).toEqual(['gameplayStart', 'gameplayStop']);

    engine.resume();
    expect(sink.log).toEqual(['gameplayStart', 'gameplayStop', 'gameplayStart']);
    engine.dispose();
    expect(sink.log).toEqual(['gameplayStart', 'gameplayStop', 'gameplayStart', 'gameplayStop']);
  });

  test('广告退出恢复 running 时上报 gameplayStart；已暂停/停止退出不上报', () => {
    const sink = createGameplaySink();
    const { engine } = createEngine({ gameplayState: sink });
    engine.start();
    engine.enterAdState();
    engine.exitAdState();
    expect(sink.log).toEqual(['gameplayStart', 'gameplayStop', 'gameplayStart']);

    engine.stop();
    engine.enterAdState();
    engine.exitAdState();
    expect(sink.log).toEqual(['gameplayStart', 'gameplayStop', 'gameplayStart', 'gameplayStop']);
    engine.dispose();
  });

  test('平台 onHide/onShow 与广告态叠加时的 gameplay 上报', () => {
    const sink = createGameplaySink();
    const { engine, platform } = createEngine({ gameplayState: sink });

    engine.start();
    expect(sink.log).toEqual(['gameplayStart']);

    platform.lifecycle.emitHide();
    expect(sink.log).toEqual(['gameplayStart', 'gameplayStop']);

    engine.enterAdState(); // 已暂停：不额外上报
    expect(sink.log).toEqual(['gameplayStart', 'gameplayStop']);

    platform.lifecycle.emitShow(); // 广告中：不恢复 gameplay
    expect(sink.log).toEqual(['gameplayStart', 'gameplayStop']);

    engine.exitAdState(); // 可见且 running → 恢复 gameplay
    expect(sink.log).toEqual(['gameplayStart', 'gameplayStop', 'gameplayStart']);
    engine.dispose();
  });

  test('显式 loadingStart/Stop 幂等，happyTime 每次转发；未提供 sink 无副作用', () => {
    const sink = createGameplaySink();
    const { engine } = createEngine({ gameplayState: sink });

    engine.reportLoadingStart();
    engine.reportLoadingStart();
    engine.reportLoadingStop();
    engine.reportLoadingStop();
    engine.reportLoadingStop();
    expect(sink.log).toEqual(['loadingStart', 'loadingStop']);

    engine.reportLoadingStart();
    expect(sink.log).toEqual(['loadingStart', 'loadingStop', 'loadingStart']);
    engine.reportLoadingStop();

    engine.notifyHappyTime();
    engine.notifyHappyTime();
    expect(sink.log).toEqual([
      'loadingStart',
      'loadingStop',
      'loadingStart',
      'loadingStop',
      'happyTime',
      'happyTime',
    ]);
    engine.dispose();

    // 无 sink：全部安全
    const { engine: bare } = createEngine();
    expect(() => {
      bare.reportLoadingStart();
      bare.reportLoadingStop();
      bare.notifyHappyTime();
      bare.start();
      bare.pause();
      bare.resume();
      bare.stop();
      bare.dispose();
    }).not.toThrow();
  });

  test('结构兼容 GameplayStateService（带 caps 与可选方法）', () => {
    const calls: string[] = [];
    const serviceLike = {
      caps: { loading: { status: 'available' }, gameplay: { status: 'available' }, happyTime: { status: 'available' } },
      gameplayStart() {
        calls.push('gameplayStart');
      },
      happyTime() {
        calls.push('happyTime');
      },
    };
    const { engine } = createEngine({ gameplayState: serviceLike });
    engine.start();
    engine.notifyHappyTime();
    engine.reportLoadingStart();
    engine.reportLoadingStop();
    expect(calls).toEqual(['gameplayStart', 'happyTime']);
    engine.dispose();
    expect(calls).toEqual(['gameplayStart', 'happyTime']);
  });

  test('sink 抛错被隔离：不中断生命周期、不重复上报、仍记录于日志', () => {
    const logs: LogRecord[] = [];
    const calls: string[] = [];
    const sink: GameplayStateSink = {
      gameplayStart() {
        calls.push('gameplayStart');
        throw new Error('start boom');
      },
      gameplayStop() {
        calls.push('gameplayStop');
        throw new Error('stop boom');
      },
      loadingStart() {
        calls.push('loadingStart');
        throw new Error('loading boom');
      },
      loadingStop() {
        calls.push('loadingStop');
        throw new Error('loading stop boom');
      },
      happyTime() {
        calls.push('happyTime');
        throw new Error('happy boom');
      },
    };
    const { engine, platform } = createEngine({
      gameplayState: sink,
      logSink: {
        write(record) {
          logs.push(record);
        },
      },
    });

    expect(() => engine.start()).not.toThrow();
    expect(engine.gameplayReported).toBe(true);
    expect(() => engine.enterAdState()).not.toThrow();
    expect(engine.gameplayReported).toBe(false);
    expect(() => engine.exitAdState()).not.toThrow();
    expect(engine.gameplayReported).toBe(true);
    expect(() => platform.lifecycle.emitHide()).not.toThrow();
    expect(engine.gameplayReported).toBe(false);
    expect(() => platform.lifecycle.emitShow()).not.toThrow();
    expect(engine.gameplayReported).toBe(true);
    expect(() => engine.pause()).not.toThrow();
    expect(() => engine.resume()).not.toThrow();
    expect(() => engine.stop()).not.toThrow();
    expect(() => engine.reportLoadingStart()).not.toThrow();
    expect(() => engine.reportLoadingStop()).not.toThrow();
    expect(() => engine.notifyHappyTime()).not.toThrow();

    expect(calls).toEqual([
      'gameplayStart',
      'gameplayStop',
      'gameplayStart',
      'gameplayStop',
      'gameplayStart',
      'gameplayStop',
      'gameplayStart',
      'gameplayStop',
      'loadingStart',
      'loadingStop',
      'happyTime',
    ]);
    expect(logs.filter((record) => record.level === 'warn').length).toBe(calls.length);
    engine.dispose();
  });

  test('非法选项抛 INVALID_ARGUMENT（带 path/hint）', () => {
    const platform = new HeadlessPlatform();
    const badSink = captureError(
      () =>
        new Engine({
          platform,
          gameplayState: { gameplayStart: 'nope' } as unknown as GameplayStateSink,
        }),
    );
    expect(badSink.code).toBe('INVALID_ARGUMENT');
    expect(badSink.details?.path).toBe('gameplayState.gameplayStart');
    expect(badSink.hint).toBeDefined();

    const nonObject = captureError(
      () => new Engine({ platform, gameplayState: 42 as unknown as GameplayStateSink }),
    );
    expect(nonObject.code).toBe('INVALID_ARGUMENT');
    expect(nonObject.details?.path).toBe('gameplayState');

    const badShield = captureError(
      () => new Engine({ platform, inputShield: {} as InputShieldTarget }),
    );
    expect(badShield.code).toBe('INVALID_ARGUMENT');
    expect(badShield.details?.path).toBe('inputShield');

    const badMute = captureError(
      () => new Engine({ platform, audioMute: { nope: true } as unknown as (m: boolean) => void }),
    );
    expect(badMute.code).toBe('INVALID_ARGUMENT');
    expect(badMute.details?.path).toBe('audioMute');
  });

  test('未提供新选项 / 未调用新 API 时行为与既有引擎一致', () => {
    const { engine, platform } = createEngine();
    expect(engine.adActive).toBe(false);
    expect(engine.inputShielded).toBe(false);
    expect(engine.audioMuted).toBe(false);
    expect(engine.visible).toBe(true);
    expect(engine.gameplayReported).toBe(false);

    engine.start();
    platform.pump(2);
    expect(engine.loop.frameCount).toBe(2);
    expect(engine.state).toBe('running');
    engine.pause();
    expect(engine.state).toBe('paused');
    engine.resume();
    platform.pump(1);
    expect(engine.loop.frameCount).toBe(3);
    engine.stop();
    expect(engine.state).toBe('stopped');
    engine.dispose();
  });
});

describe('@ventogame/engine 商业化静态边界', () => {
  const repoRoot = resolve(import.meta.dir, '..');
  const srcDir = resolve(repoRoot, 'packages', 'engine', 'src');

  test('源码不导入 platform-services / DOM，不出现渠道名 / 系统时钟 / 随机数', () => {
    const files = readdirSync(srcDir).filter((name) => name.endsWith('.ts'));
    expect(files.length).toBeGreaterThan(0);
    const allowedSpecifiers = new Set([
      '@ventogame/core',
      '@ventogame/platform',
      '@ventogame/scene',
      './ad-state',
      './engine',
      './loop',
      './scene-manager',
    ]);
    const bannedIdentifiers = new Set(['window', 'document', 'navigator', 'localStorage', 'fetch']);
    const channelNames = [
      'wechat',
      'douyin',
      'poki',
      'adsense',
      'crazygames',
      'gamedistribution',
      'yandex',
      'playgama',
    ];

    for (const file of files) {
      const path = resolve(srcDir, file);
      const source = readFileSync(path, 'utf8');
      const sourceFile = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      const specifiers: string[] = [];
      const badIdentifiers: string[] = [];

      const visit = (node: ts.Node): void => {
        if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
          specifiers.push(node.moduleSpecifier.text);
        }
        if (ts.isIdentifier(node) && bannedIdentifiers.has(node.text)) {
          badIdentifiers.push(node.text);
        }
        ts.forEachChild(node, visit);
      };
      visit(sourceFile);

      expect(badIdentifiers).toEqual([]);
      for (const specifier of specifiers) {
        if (specifier.startsWith('.')) continue;
        expect(allowedSpecifiers.has(specifier)).toBe(true);
      }
      expect(specifiers).not.toContain('@ventogame/platform-services');
      expect(source).not.toMatch(/Date\.now|performance\.now|Math\.random|new Date\(/);
      const lower = source.toLowerCase();
      for (const channel of channelNames) {
        expect(lower).not.toContain(channel);
      }
    }
  });

  test('package.json 依赖不新增 platform-services 或第三方', () => {
    const pkg = JSON.parse(
      readFileSync(resolve(repoRoot, 'packages', 'engine', 'package.json'), 'utf8'),
    ) as {
      readonly dependencies?: Readonly<Record<string, string>>;
      readonly devDependencies?: Readonly<Record<string, string>>;
    };
    expect(Object.keys(pkg.dependencies ?? {}).sort()).toEqual([
      '@ventogame/core',
      '@ventogame/platform',
      '@ventogame/scene',
    ]);
    expect(pkg.devDependencies).toBeUndefined();
  });
});
