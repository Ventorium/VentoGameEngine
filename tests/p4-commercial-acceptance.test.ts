/**
 * P4 商业化 Headless 全流程示例验收测试（证据等级 1：Headless / Mock / 假帧调度）。
 *
 * 覆盖：
 * - 示例 CLI：`--json` / 默认摘要 / `--help` / 未知参数退出码与确定性（两次字节一致）；
 * - `examples/commercial-headless/services/ads.json` 走真实 agent-sdk Schema 校验与规范化 JSON；
 * - 示例结果中的点位全部来自声明、Mock 服务行为与四态脚本一致、四态未压成 boolean；
 * - 真实 Engine 广告态挂起/恢复、幂等 enter/exit、gameplayState 上报序列；
 * - RewardGuard 频控（minIntervalMs / maxPerSession）、幂等 token、高价值奖励未服务端校验拒绝；
 * - 非 viewed 不发奖、横幅 show/hide、RPG 金币账本；
 * - 补充 Engine 边界：广告前/广告期间暂停或停止，退出后不自动恢复；异常 sink/钩子隔离；
 * - 静态边界：允许的导入、无真实渠道名、无系统时钟/随机/计时器/帧动画/网络、无绝对路径；
 * - README 包含证据等级 1 / 非真机 / 命令 / 限制 / P4 验收映射。
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  HELP_TEXT,
  formatSummary,
  parseExampleArgs,
  runScenario,
  type CommercialScenarioResult,
} from '../examples/commercial-headless/main';
import { ADS_SCHEMA_ID, parseAdsConfig, validateAdsConfig } from '../packages/agent-sdk/src/ads';
import { isCanonical } from '../packages/agent-sdk/src/json';
import { canonicalOptionsOf, schemaRootOf } from '../packages/agent-sdk/src/project/schema-utils';
import { SchemaRegistry } from '../packages/agent-sdk/src/schema';
import { createMockAdsService } from '../packages/channel-mock/src/index';
import { Engine } from '../packages/engine/src/index';
import type { EngineOptions } from '../packages/engine/src/index';
import { HeadlessPlatform } from '../packages/platform/src/index';

const ROOT = join(import.meta.dir, '..');
const ENTRY = 'examples/commercial-headless/main.ts';
const EXAMPLE_DIR = join(ROOT, 'examples/commercial-headless');
const ADS_PATH = join(EXAMPLE_DIR, 'services/ads.json');
const MAIN_TS_PATH = join(EXAMPLE_DIR, 'main.ts');
const README_PATH = join(EXAMPLE_DIR, 'README.md');
const SPECS_DIR = join(ROOT, 'specs');
const NOOP_SINK = { write(): void {} };

interface RunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

function runExample(args: readonly string[] = []): RunResult {
  const proc = Bun.spawnSync({
    cmd: [process.execPath, 'run', ENTRY, ...args],
    cwd: ROOT,
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 20_000,
  });
  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

let cachedJsonRun: RunResult | undefined;

function jsonRun(): RunResult {
  cachedJsonRun ??= runExample(['--json']);
  return cachedJsonRun;
}

function parsedJson(): CommercialScenarioResult {
  const run = jsonRun();
  expect(run.exitCode).toBe(0);
  expect(run.stderr).toBe('');
  return JSON.parse(run.stdout) as CommercialScenarioResult;
}

function importedSpecifiers(source: string): string[] {
  const stripped = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
  const specifiers: string[] = [];
  for (const pattern of [/\bfrom\s+['"]([^'"]+)['"]/g, /\bimport\s+['"]([^'"]+)['"]/g]) {
    for (const match of stripped.matchAll(pattern)) {
      const specifier = match[1];
      if (specifier !== undefined) specifiers.push(specifier);
    }
  }
  return specifiers;
}

describe('commercial-headless 示例 CLI', () => {
  test('--json 退出码 0、stderr 为空、两次运行字节级一致、纯 JSON 无绝对路径/ANSI', () => {
    const first = runExample(['--json']);
    const second = runExample(['--json']);
    cachedJsonRun = first;

    for (const run of [first, second]) {
      expect(run.exitCode).toBe(0);
      expect(run.stderr).toBe('');
      expect(run.stdout.length).toBeGreaterThan(5_000);
      expect(run.stdout.endsWith('\n')).toBe(true);
      expect(run.stdout).not.toContain('\r');
      expect(run.stdout).not.toContain('/Users/');
      expect(run.stdout).not.toContain(ROOT);
      expect(run.stdout).not.toMatch(/\u001b\[/);
      const user = process.env['USER'];
      if (user !== undefined && user.length >= 3) {
        expect(run.stdout).not.toContain(user);
      }
    }
    expect(Buffer.from(first.stdout).equals(Buffer.from(second.stdout))).toBe(true);

    const data = JSON.parse(first.stdout) as CommercialScenarioResult;
    expect(data.scenario).toBe('commercial-headless');
    expect(data.evidenceLevel).toBe(1);
    expect(data.evidenceNote).toContain('Headless');
    expect(data.evidenceNote).toContain('MockAdsService');
    expect(data.evidenceNote.toLowerCase()).toContain('not a real ad sdk');
  });

  test('--help 退出码 0 输出用法；未知参数退出码 1、stderr 诊断且不泄漏绝对路径', () => {
    const help = runExample(['--help']);
    expect(help.exitCode).toBe(0);
    expect(help.stderr).toBe('');
    expect(help.stdout).toContain('Usage:');
    expect(help.stdout).toContain('--json');
    expect(help.stdout).toContain('--help');
    expect(help.stdout).not.toContain('/Users/');

    const unknown = runExample(['--definitely-unknown']);
    expect(unknown.exitCode).toBe(1);
    expect(unknown.stdout).toBe('');
    expect(unknown.stderr).toContain('commercial-headless failed');
    expect(unknown.stderr).toContain('unknown option: --definitely-unknown');
    expect(unknown.stderr).not.toContain('/Users/');
    expect(unknown.stderr).not.toContain(ROOT);
  });

  test('默认人类可读摘要退出码 0、确定性且包含关键流程行', () => {
    const first = runExample();
    const second = runExample();
    expect(first.exitCode).toBe(0);
    expect(second.exitCode).toBe(0);
    expect(first.stderr).toBe('');
    expect(second.stderr).toBe('');
    expect(first.stdout).toBe(second.stdout);
    expect(first.stdout).not.toContain('/Users/');
    expect(first.stdout).not.toContain(ROOT);
    expect(first.stdout).not.toMatch(/\u001b\[/);

    const lines = first.stdout.trimEnd().split('\n');
    expect(lines[0]).toBe('Commercial Headless Scenario (evidence level 1)');
    expect(first.stdout).toContain(
      'ads config: examples/commercial-headless/services/ads.json version=1 placements=4',
    );
    expect(first.stdout).toContain('outcomes (7): viewed=4 dismissed=1 notShown=1 error=1');
    expect(first.stdout).toContain('framesDuringAd=0 framesAfterAd=21 fixedStepsDuringAd=0 renderCallsDuringAd=0');
    expect(first.stdout).toContain(
      'gameplay state: loadingStart -> loadingStop -> gameplayStart -> gameplayStop -> gameplayStart -> happyTime',
    );
    expect(first.stdout).toContain(
      'reward ledger: start=10 afterViewed=110 afterDuplicate=110 afterDismissed=110 afterNotShown=110 afterError=110 afterSecondViewed=210 frequencyBlocked=210 final=210 reviveTokens=2',
    );
    expect(first.stdout).toContain('banner: shop-banner show=true handle=mock-banner-1 hide=true');
    expect(first.stdout).toContain('checks: 20/20 passed');
  });

  test('导出的 runScenario / formatSummary / parseExampleArgs 与 CLI 一致（无隐藏状态）', async () => {
    expect(parseExampleArgs([])).toEqual({ json: false, help: false });
    expect(parseExampleArgs(['--json'])).toEqual({ json: true, help: false });
    expect(parseExampleArgs(['--help'])).toEqual({ json: false, help: true });
    expect(parseExampleArgs(['-h'])).toEqual({ json: false, help: true });
    expect(() => parseExampleArgs(['--bogus'])).toThrow(/unknown option: --bogus/);
    expect(HELP_TEXT).toContain('--json');
    expect(HELP_TEXT).toContain('--help');

    const cliRun = jsonRun();
    const result = await runScenario();
    expect(JSON.stringify(result, null, 2) + '\n').toBe(cliRun.stdout);

    const summary = formatSummary(result);
    const summaryRun = runExample();
    expect(summary + '\n').toBe(summaryRun.stdout);
  });
});

describe('services/ads.json 真实 Schema 校验与声明同源', () => {
  test('示例 ads.json 通过 agent-sdk parseAdsConfig / validateAdsConfig 且为规范化 JSON', async () => {
    const registry = await SchemaRegistry.load(SPECS_DIR);
    expect(registry.has(ADS_SCHEMA_ID)).toBe(true);
    const text = readFileSync(ADS_PATH, 'utf8');
    expect(text.endsWith('\n')).toBe(true);
    expect(text).not.toContain('\r');

    const parsed = parseAdsConfig(registry, text, 'services/ads.json');
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.version).toBe(1);
    expect(validateAdsConfig(registry, JSON.parse(text) as unknown, 'services/ads.json')).toEqual([]);
    expect(registry.get(ADS_SCHEMA_ID).validate(JSON.parse(text) as unknown)).toEqual([]);
    expect(
      isCanonical(
        text,
        schemaRootOf(registry, ADS_SCHEMA_ID),
        canonicalOptionsOf(registry, ADS_SCHEMA_ID),
      ),
    ).toBe(true);

    const placements = parsed.value.placements;
    const ids = placements.map((placement) => placement.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(placements).toHaveLength(4);
    expect(
      placements.some(
        (placement) =>
          placement.type === 'rewarded' && placement.reward?.grant.policy === 'client-acknowledged',
      ),
    ).toBe(true);
    expect(
      placements.some(
        (placement) =>
          placement.type === 'rewarded' &&
          placement.reward?.grant.policy === 'server-verification-required',
      ),
    ).toBe(true);
    expect(placements.some((placement) => placement.type === 'interstitial')).toBe(true);
    expect(placements.some((placement) => placement.type === 'banner')).toBe(true);
    expect(
      placements.some(
        (placement) =>
          placement.frequencyCap?.maxPerSession !== undefined &&
          placement.frequencyCap?.minIntervalMs !== undefined,
      ),
    ).toBe(true);
    for (const placement of placements) {
      if (placement.type === 'rewarded') {
        expect(placement.reward).toBeDefined();
      } else {
        expect(placement.reward).toBeUndefined();
      }
    }
  });

  test('示例结果点位全部来自声明，MockAdsService 声明与调用历史一致', async () => {
    const registry = await SchemaRegistry.load(SPECS_DIR);
    const parsed = parseAdsConfig(registry, readFileSync(ADS_PATH, 'utf8'));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const declared = parsed.value.placements;
    const declaredIds = declared.map((placement) => placement.id);
    const declaredSet = new Set(declaredIds);
    const data = parsedJson();

    expect(data.adsConfig.source).toBe('examples/commercial-headless/services/ads.json');
    expect(data.adsConfig.version).toBe(1);
    expect(data.adsConfig.count).toBe(declared.length);
    expect(data.adsConfig.placements).toEqual(declared);

    expect(data.mockService.implementation).toBe('MockAdsService');
    expect(data.mockService.listedPlacementIds).toEqual(declaredIds);
    const fresh = createMockAdsService({ config: parsed.value });
    expect(data.mockService.capabilities).toEqual(fresh.caps);
    expect(fresh.caps.serverVerifiedReward.status).toBe('unavailable');
    expect(fresh.listPlacements().map((placement) => placement.id)).toEqual(declaredIds);
    expect(data.mockService.callCount).toBe(data.mockService.calls.length);

    expect(data.outcomes.every((outcome) => declaredSet.has(outcome.placementId))).toBe(true);
    expect(data.adState.sessions.every((session) => declaredSet.has(session.placementId))).toBe(true);
    expect(
      data.mockService.calls.every(
        (call) => call.placementId === undefined || declaredSet.has(call.placementId),
      ),
    ).toBe(true);

    const showCalls = data.mockService.calls.filter(
      (call) => call.method === 'showRewarded' || call.method === 'showInterstitial',
    );
    expect(showCalls).toHaveLength(data.outcomes.length);
    for (let index = 0; index < showCalls.length; index += 1) {
      const call = showCalls[index]!;
      const outcome = data.outcomes[index]!;
      expect(call.placementId).toBe(outcome.placementId);
      expect(call.method).toBe(outcome.showMethod);
      expect(call.outcome).toBe(outcome.outcome);
      if (outcome.outcome === 'not_shown') expect(call.reason).toBe(outcome.reason);
      if (outcome.outcome === 'error') expect(call.errorCode).toBe(outcome.errorCode);
    }
    expect(data.mockService.callCount).toBe(showCalls.length + 2);
    expect(data.mockService.calls.filter((call) => call.method === 'showBanner')).toHaveLength(1);
    expect(data.mockService.calls.filter((call) => call.method === 'hideBanner')).toHaveLength(1);
  });
});

describe('四态广告结果与处理分支', () => {
  test('viewed / dismissed / not_shown / error 均出现且字段完整，未压成 boolean', () => {
    const data = parsedJson();
    expect(data.outcomes).toHaveLength(7);
    expect(data.outcomes.slice(0, 4).map((outcome) => outcome.outcome)).toEqual([
      'viewed',
      'dismissed',
      'not_shown',
      'error',
    ]);
    expect(new Set(data.outcomes.map((outcome) => outcome.outcome))).toEqual(
      new Set(['viewed', 'dismissed', 'not_shown', 'error']),
    );
    expect(data.summary.outcomes).toEqual({ viewed: 4, dismissed: 1, notShown: 1, error: 1 });

    for (const outcome of data.outcomes) {
      expect(['viewed', 'dismissed', 'not_shown', 'error']).toContain(outcome.outcome);
      expect(Object.prototype.hasOwnProperty.call(outcome, 'rewarded')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(outcome, 'success')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(outcome, 'isRewarded')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(outcome, 'hasReward')).toBe(false);
    }

    const dismissed = data.outcomes.find((outcome) => outcome.outcome === 'dismissed')!;
    expect(dismissed.placementId).toBe('battle-revive');
    expect(dismissed.platformCode).toBe(1002);
    expect(dismissed.platformMessage).toBe('user closed before completion');
    expect(dismissed.rewardGrant).toBeUndefined();
    expect(dismissed.rewardApplied).toBeUndefined();
    expect('reason' in dismissed).toBe(false);
    expect('errorCode' in dismissed).toBe(false);

    const notShown = data.outcomes.find((outcome) => outcome.outcome === 'not_shown')!;
    expect(notShown.placementId).toBe('between-waves');
    expect(notShown.reason).toBe('no-fill');
    expect(notShown.rewardGrant).toBeUndefined();
    expect(notShown.rewardApplied).toBeUndefined();
    expect('errorCode' in notShown).toBe(false);

    const error = data.outcomes.find((outcome) => outcome.outcome === 'error')!;
    expect(error.placementId).toBe('shop-gold-pack');
    expect(error.errorCode).toBe('AD_NOT_READY');
    expect(error.platformCode).toBe(1004);
    expect(error.platformMessage).toBe('startup blocked');
    expect(error.rewardGrant).toBeUndefined();
    expect(error.rewardApplied).toBeUndefined();
    expect('reason' in error).toBe(false);
  });

  test('viewed 奖励结果与点位 reward.grant 策略一致（client-only / server-required；插屏不发奖）', () => {
    const data = parsedJson();
    const placementById = new Map(
      data.adsConfig.placements.map((placement) => [placement.id, placement] as const),
    );
    const viewed = data.outcomes.filter((outcome) => outcome.outcome === 'viewed');
    expect(viewed).toHaveLength(4);

    for (const outcome of viewed) {
      const placement = placementById.get(outcome.placementId)!;
      if (placement.type === 'rewarded') {
        expect(placement.reward).toBeDefined();
        expect(outcome.rewardPolicy).toBe(placement.reward!.grant.policy);
        expect(outcome.rewardKind).toBe(placement.reward!.kind);
        if (placement.reward!.grant.policy === 'client-acknowledged') {
          expect(outcome.rewardVerification).toBe('client-only');
          expect(outcome.rewardGrant?.status).toBe('granted');
          expect(outcome.rewardGrant?.first).toBe(true);
          expect(outcome.rewardApplied?.rewardKind).toBe(placement.reward!.kind);
        } else {
          expect(outcome.rewardVerification).toBe('server-required');
          expect(outcome.rewardBlocked).toMatchObject({
            reason: 'server-verification-required',
            errorCode: 'CAPABILITY_UNAVAILABLE',
          });
          expect(outcome.rewardToken).toBe('mock-token-shop-gold-pack-1');
          expect(outcome.rewardGrant).toBeUndefined();
          expect(outcome.rewardApplied).toBeUndefined();
        }
      } else {
        expect(placement.type).toBe('interstitial');
        expect(placement.reward).toBeUndefined();
        expect(outcome.rewardPolicy).toBeUndefined();
        expect(outcome.rewardGrant).toBeUndefined();
        expect(outcome.rewardApplied).toBeUndefined();
        expect(outcome.rewardBlocked).toBeUndefined();
      }
    }

    for (const outcome of data.outcomes.filter((entry) => entry.outcome !== 'viewed')) {
      expect(outcome.rewardVerification).toBeUndefined();
      expect(outcome.rewardPolicy).toBeUndefined();
      expect(outcome.rewardGrant).toBeUndefined();
      expect(outcome.rewardApplied).toBeUndefined();
      expect(outcome.duplicateGrant).toBeUndefined();
    }
  });
});

describe('广告态主循环挂起与恢复', () => {
  test('每个广告会话期间帧/固定步/渲染为 0，退出后恢复；重复 enter/exit 幂等', () => {
    const data = parsedJson();
    const { adState } = data;
    const expectedSequence = [false, true, true, true, false, false];
    expect(adState.sessions).toHaveLength(7);
    expect(adState.sessions.length).toBe(data.outcomes.length);

    const sums = {
      framesBeforeAd: 0,
      framesDuringAd: 0,
      framesAfterAd: 0,
      fixedStepsBeforeAd: 0,
      fixedStepsDuringAd: 0,
      fixedStepsAfterAd: 0,
      renderCallsBeforeAd: 0,
      renderCallsDuringAd: 0,
      renderCallsAfterAd: 0,
    };
    for (const session of adState.sessions) {
      expect(session.framesBeforeAd).toBeGreaterThan(0);
      expect(session.framesDuringAd).toBe(0);
      expect(session.framesAfterAd).toBe(3);
      expect(session.fixedStepsBeforeAd).toBeGreaterThan(0);
      expect(session.fixedStepsDuringAd).toBe(0);
      expect(session.fixedStepsAfterAd).toBeGreaterThan(0);
      expect(session.renderCallsBeforeAd).toBe(3);
      expect(session.renderCallsDuringAd).toBe(0);
      expect(session.renderCallsAfterAd).toBe(3);
      expect(session.pendingFrameRequestsWhileAd).toBe(0);
      expect(session.pendingFrameRequestAfterExit).toBe(1);
      expect(session.engineStateBeforeAd).toBe('running');
      expect(session.engineStateDuringAd).toBe('running');
      expect(session.engineStateAfterExit).toBe('running');
      expect(session.adActiveSequence).toEqual(expectedSequence);
      expect(session.inputShieldedSequence).toEqual(expectedSequence);
      expect(session.audioMutedSequence).toEqual(expectedSequence);
      expect(session.adStateChangedEvents).toEqual([
        { active: true, previous: false },
        { active: false, previous: true },
      ]);
      expect(session.inputShieldCalls).toEqual([true, false]);
      expect(session.audioMuteCalls).toEqual([true, false]);
      expect(session.absoluteAfterAd.frames - session.absoluteBeforeAd.frames).toBe(
        session.framesAfterAd,
      );
      expect(session.absoluteAfterAd.renderCalls - session.absoluteBeforeAd.renderCalls).toBe(
        session.renderCallsAfterAd,
      );

      sums.framesBeforeAd += session.framesBeforeAd;
      sums.framesDuringAd += session.framesDuringAd;
      sums.framesAfterAd += session.framesAfterAd;
      sums.fixedStepsBeforeAd += session.fixedStepsBeforeAd;
      sums.fixedStepsDuringAd += session.fixedStepsDuringAd;
      sums.fixedStepsAfterAd += session.fixedStepsAfterAd;
      sums.renderCallsBeforeAd += session.renderCallsBeforeAd;
      sums.renderCallsDuringAd += session.renderCallsDuringAd;
      sums.renderCallsAfterAd += session.renderCallsAfterAd;
    }

    expect(adState.framesBeforeAd).toBe(sums.framesBeforeAd);
    expect(adState.framesDuringAd).toBe(0);
    expect(adState.framesAfterAd).toBe(sums.framesAfterAd);
    expect(adState.fixedStepsBeforeAd).toBe(sums.fixedStepsBeforeAd);
    expect(adState.fixedStepsDuringAd).toBe(0);
    expect(adState.fixedStepsAfterAd).toBe(sums.fixedStepsAfterAd);
    expect(adState.renderCallsBeforeAd).toBe(sums.renderCallsBeforeAd);
    expect(adState.renderCallsDuringAd).toBe(0);
    expect(adState.renderCallsAfterAd).toBe(sums.renderCallsAfterAd);
    expect(adState.framesBeforeAd).toBe(21);
    expect(adState.framesAfterAd).toBe(21);
    expect(adState.fixedStepsDuringAd).toBe(0);
    expect(adState.fixedStepsAfterAd).toBeGreaterThan(0);
    expect(adState.renderCallsDuringAd).toBe(0);
    expect(adState.renderCallsAfterAd).toBe(21);

    for (const sequence of [
      adState.adActiveSequence,
      adState.inputShieldedSequence,
      adState.audioMutedSequence,
    ]) {
      expect(sequence).toContain(true);
      expect(sequence).toContain(false);
      expect(sequence).toHaveLength(adState.sessions.length * 6);
      for (let sessionIndex = 0; sessionIndex < adState.sessions.length; sessionIndex += 1) {
        expect(sequence.slice(sessionIndex * 6, sessionIndex * 6 + 6)).toEqual(expectedSequence);
      }
    }
    expect(adState.inputShieldCalls).toHaveLength(14);
    expect(adState.inputShieldCalls.every((value, index) => value === (index % 2 === 0))).toBe(true);
    expect(adState.audioMuteCalls).toEqual(adState.inputShieldCalls);
    expect(adState.adStateChangedEvents).toHaveLength(14);
    expect(
      adState.adStateChangedEvents.every(
        (event, index) => event.active === (index % 2 === 0) && event.previous === (index % 2 === 1),
      ),
    ).toBe(true);

    expect(adState.final).toMatchObject({
      engineState: 'running',
      adActive: false,
      inputShielded: false,
      audioMuted: false,
      gameplayReported: true,
      pendingFrameRequests: 1,
    });
    expect(adState.final.stats.frames).toBeGreaterThan(0);
    expect(adState.final.stats.fixedSteps).toBeGreaterThan(0);
    expect(adState.final.stats.timeMs).toBeGreaterThan(0);
  });

  test('gameplayState 上报序列：loading → start → 每次广告 stop/start 无重复 + happyTime', () => {
    const data = parsedJson();
    const calls = data.gameplayStateCalls;
    expect(calls.slice(0, 3)).toEqual(['loadingStart', 'loadingStop', 'gameplayStart']);
    expect(calls.filter((call) => call === 'gameplayStart')).toHaveLength(8);
    expect(calls.filter((call) => call === 'gameplayStop')).toHaveLength(7);
    expect(calls.filter((call) => call === 'loadingStart')).toHaveLength(1);
    expect(calls.filter((call) => call === 'loadingStop')).toHaveLength(1);
    expect(calls.filter((call) => call === 'happyTime')).toHaveLength(1);
    expect(calls.every((call, index) => index === 0 || call !== calls[index - 1])).toBe(true);

    const expected: string[] = ['loadingStart', 'loadingStop', 'gameplayStart'];
    for (let index = 0; index < 7; index += 1) {
      expected.push('gameplayStop', 'gameplayStart');
      if (index === 0) expected.push('happyTime');
    }
    expect(calls).toEqual(expected);
    expect(calls.join('>')).toContain('gameplayStart>gameplayStop>gameplayStart');
  });
});

describe('RewardGuard 频控、幂等发放与高价值拒绝', () => {
  test('频控：minIntervalMs 与 maxPerSession 均被拒绝且不展示、不发奖', () => {
    const data = parsedJson();
    const denied = data.frequencyChecks.filter((entry) => !entry.allowed);
    expect(denied).toHaveLength(2);
    expect(data.summary.frequencyDenied).toBe(2);

    const minInterval = denied.find((entry) => entry.cap === 'minIntervalMs');
    expect(minInterval).toBeDefined();
    expect(minInterval?.placementId).toBe('battle-revive');
    expect(minInterval?.reason).toBe('frequency-capped');
    expect(minInterval?.recorded).toBe(false);
    expect(minInterval?.limit).toBe(30000);
    expect(minInterval?.retryAfterMs).toBeGreaterThan(0);
    expect(minInterval?.nextAvailableAtMs).not.toBeNull();

    const maxPerSession = denied.find((entry) => entry.cap === 'maxPerSession');
    expect(maxPerSession).toBeDefined();
    expect(maxPerSession?.placementId).toBe('battle-revive');
    expect(maxPerSession?.reason).toBe('frequency-capped');
    expect(maxPerSession?.recorded).toBe(false);
    expect(maxPerSession?.limit).toBe(2);
    expect(maxPerSession?.current).toBe(2);
    expect(maxPerSession?.nextAvailableAtMs).toBeNull();

    expect(data.frequencyChecks.filter((entry) => entry.phase === 'post-view')).toHaveLength(4);
    expect(
      data.frequencyChecks
        .filter((entry) => entry.phase === 'post-view')
        .every((entry) => entry.allowed && entry.recorded),
    ).toBe(true);
    expect(
      data.frequencyChecks.filter((entry) => entry.phase === 'pre-show' && entry.allowed),
    ).toHaveLength(7);
    // 被频控拒绝的检查不得向 AdsService 发起展示调用：7 次展示 = 7 个 outcome。
    const showCalls = data.mockService.calls.filter(
      (call) => call.method === 'showRewarded' || call.method === 'showInterstitial',
    );
    expect(showCalls).toHaveLength(data.outcomes.length);
    expect(data.rewardLedger.afterMinIntervalBlocked).toBe(data.rewardLedger.afterViewed);
    expect(data.rewardLedger.afterMaxPerSessionBlocked).toBe(data.rewardLedger.afterSecondViewed);
    expect(data.rewardLedger.frequencyBlocked).toBe(data.rewardLedger.afterSecondViewed);
  });

  test('幂等 token：重复发放返回 duplicate 且余额只增加一次；非 viewed 不发奖', () => {
    const data = parsedJson();
    const ledger = data.rewardLedger;
    expect(ledger).toEqual({
      balanceStart: 10,
      afterViewed: 110,
      afterDuplicate: 110,
      afterDismissed: 110,
      afterNotShown: 110,
      afterServerVerificationBlocked: 110,
      afterInterstitialViewed: 110,
      afterError: 110,
      afterSecondViewed: 210,
      afterSecondDuplicate: 210,
      afterMinIntervalBlocked: 110,
      afterMaxPerSessionBlocked: 210,
      frequencyBlocked: 210,
      balanceFinal: 210,
      reviveTokensStart: 0,
      reviveTokensAfterViewed: 1,
      reviveTokensAfterSecondViewed: 2,
      reviveTokensFinal: 2,
      grantedRewardKinds: ['revive', 'revive'],
      grantedRewardCount: 2,
    });
    expect(data.rpgCharacter).toEqual({
      source: 'createWuxiaSampleDefs + createCharacter + changeGold',
      id: 'hero',
      goldStart: 10,
      goldFinal: 210,
      reviveTokensStart: 0,
      reviveTokensFinal: 2,
    });

    const granted = data.rewardGrants.filter((entry) => entry.status === 'granted');
    expect(granted).toHaveLength(2);
    expect(granted.map((entry) => entry.goldBefore)).toEqual([10, 110]);
    expect(granted.map((entry) => entry.goldAfter)).toEqual([110, 210]);
    expect(granted.map((entry) => entry.token)).toEqual([
      'rg-battle-revive-1',
      'rg-battle-revive-2',
    ]);
    expect(
      granted.every(
        (entry) =>
          entry.first === true &&
          entry.rewardKind === 'revive' &&
          entry.grantPolicy === 'client-acknowledged' &&
          entry.verification === 'client-only' &&
          entry.tokenSource === 'reward-guard-issueToken',
      ),
    ).toBe(true);

    const duplicates = data.rewardGrants.filter((entry) => entry.status === 'duplicate');
    expect(duplicates).toHaveLength(2);
    expect(
      duplicates.every(
        (entry) =>
          entry.first === false &&
          entry.payloadMatched === true &&
          entry.goldBefore === entry.goldAfter &&
          entry.reviveTokensBefore === entry.reviveTokensAfter,
      ),
    ).toBe(true);

    const outcomeDuplicates = data.outcomes.filter((outcome) => outcome.duplicateGrant !== undefined);
    expect(outcomeDuplicates).toHaveLength(2);
    for (const outcome of outcomeDuplicates) {
      expect(outcome.duplicateGrant).toMatchObject({
        status: 'duplicate',
        first: false,
        payloadMatched: true,
      });
      expect(outcome.ledgerGoldAfter).toBe(outcome.ledgerGoldBefore + 100);
      expect(outcome.ledgerGoldAfterFirstGrant).toBe(outcome.ledgerGoldAfter);
      expect(outcome.rewardApplied?.goldAfter).toBe(outcome.ledgerGoldAfter);
    }

    for (const outcome of data.outcomes.filter((entry) => entry.outcome !== 'viewed')) {
      expect(outcome.ledgerGoldAfter).toBe(outcome.ledgerGoldBefore);
      expect(outcome.ledgerReviveTokensAfter).toBe(outcome.ledgerReviveTokensBefore);
      expect(outcome.rewardApplied).toBeUndefined();
      expect(outcome.rewardGrant).toBeUndefined();
      expect(outcome.duplicateGrant).toBeUndefined();
    }

    expect(data.summary.grantsGranted).toBe(2);
    expect(data.summary.grantsDuplicate).toBe(2);
    expect(data.summary.goldStart).toBe(10);
    expect(data.summary.goldFinal).toBe(210);
    expect(data.summary.reviveTokensFinal).toBe(2);
  });

  test('server-verification-required：未服务端校验拒绝发放且不伪造 receipt', () => {
    const data = parsedJson();
    const blockedEntries = data.rewardGrants.filter(
      (entry) => entry.status === 'blocked-server-verification',
    );
    expect(blockedEntries).toHaveLength(1);
    expect(blockedEntries[0]).toMatchObject({
      placementId: 'shop-gold-pack',
      rewardKind: 'gold-pack',
      grantPolicy: 'server-verification-required',
      verification: 'server-required',
      token: 'mock-token-shop-gold-pack-1',
      tokenSource: 'mock-reward-token',
      errorCode: 'CAPABILITY_UNAVAILABLE',
      goldBefore: 110,
      goldAfter: 110,
      reviveTokensBefore: 1,
      reviveTokensAfter: 1,
    });

    const serverOutcome = data.outcomes.find(
      (outcome) => outcome.placementId === 'shop-gold-pack' && outcome.outcome === 'viewed',
    );
    expect(serverOutcome).toBeDefined();
    expect(serverOutcome?.rewardVerification).toBe('server-required');
    expect(serverOutcome?.rewardPolicy).toBe('server-verification-required');
    expect(serverOutcome?.rewardToken).toBe('mock-token-shop-gold-pack-1');
    expect(serverOutcome?.rewardBlocked).toMatchObject({
      reason: 'server-verification-required',
      errorCode: 'CAPABILITY_UNAVAILABLE',
    });
    expect(serverOutcome?.rewardGrant).toBeUndefined();
    expect(serverOutcome?.rewardApplied).toBeUndefined();
    expect(serverOutcome?.duplicateGrant).toBeUndefined();
    expect(serverOutcome?.ledgerGoldBefore).toBe(110);
    expect(serverOutcome?.ledgerGoldAfter).toBe(110);
    expect(serverOutcome?.ledgerReviveTokensAfter).toBe(serverOutcome?.ledgerReviveTokensBefore);

    // Mock 默认能力如实：不提供服务端奖励校验，示例未启用任何 server-verified receipt 伪造。
    expect(data.mockService.capabilities.serverVerifiedReward.status).toBe('unavailable');
    expect(
      data.outcomes.some((outcome) => outcome.rewardVerification === 'server-verified'),
    ).toBe(false);
    expect(data.rewardLedger.afterServerVerificationBlocked).toBe(110);
    expect(data.summary.serverVerificationBlocked).toBe(1);
  });

  test('横幅 show/hide 使用声明的 banner 点位且不改变账本', () => {
    const data = parsedJson();
    expect(data.banner).toEqual({
      placementId: 'shop-banner',
      placementType: 'banner',
      rect: { x: 0, y: 0, width: 320, height: 50 },
      show: { ok: true, handleId: 'mock-banner-1' },
      hide: { ok: true },
      ledgerGoldDuringBanner: 210,
    });
    expect(data.outcomes.some((outcome) => outcome.placementId === 'shop-banner')).toBe(false);
    expect(data.adState.sessions.some((session) => session.placementId === 'shop-banner')).toBe(
      false,
    );
  });

  test('示例内部 20 项 checks 全部通过', () => {
    const data = parsedJson();
    expect(Object.keys(data.checks)).toHaveLength(20);
    expect(Object.values(data.checks).every((value) => value === true)).toBe(true);
    expect(data.summary.checksTotal).toBe(20);
    expect(data.summary.checksPassed).toBe(20);
  });
});

describe('Engine 广告态边界补充（真实 Engine + Headless 平台）', () => {
  function createTestEngine(overrides: Omit<Partial<EngineOptions>, 'platform'> = {}): {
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

  test('广告前已暂停：进入/退出广告态后保持 paused，不自动恢复帧循环', () => {
    const log: string[] = [];
    const { engine, platform } = createTestEngine({
      gameplayState: {
        gameplayStart: () => log.push('gameplayStart'),
        gameplayStop: () => log.push('gameplayStop'),
      },
    });
    engine.start();
    platform.pump(1);
    expect(engine.loop.frameCount).toBe(1);
    engine.pause();
    expect(engine.state).toBe('paused');

    engine.enterAdState();
    expect(engine.adActive).toBe(true);
    engine.exitAdState();
    expect(engine.adActive).toBe(false);
    expect(engine.state).toBe('paused');
    expect(platform.frame.pendingCount).toBe(0);
    platform.pump(3);
    expect(engine.loop.frameCount).toBe(1);
    expect(log).toEqual(['gameplayStart', 'gameplayStop']);

    engine.resume();
    platform.pump(1);
    expect(engine.loop.frameCount).toBe(2);
    expect(log).toEqual(['gameplayStart', 'gameplayStop', 'gameplayStart']);
    engine.dispose();
  });

  test('广告期间 pause：退出广告态后保持 paused，恢复后才继续并上报 gameplayStart', () => {
    const log: string[] = [];
    const { engine, platform } = createTestEngine({
      gameplayState: {
        gameplayStart: () => log.push('gameplayStart'),
        gameplayStop: () => log.push('gameplayStop'),
      },
    });
    engine.start();
    engine.enterAdState();
    expect(log).toEqual(['gameplayStart', 'gameplayStop']);
    engine.pause();
    expect(log).toEqual(['gameplayStart', 'gameplayStop']);
    expect(platform.frame.pendingCount).toBe(0);

    engine.exitAdState();
    expect(engine.state).toBe('paused');
    expect(platform.frame.pendingCount).toBe(0);
    platform.pump(3);
    expect(engine.loop.frameCount).toBe(0);
    expect(log).toEqual(['gameplayStart', 'gameplayStop']);

    engine.resume();
    platform.pump(1);
    expect(engine.loop.frameCount).toBe(1);
    expect(log).toEqual(['gameplayStart', 'gameplayStop', 'gameplayStart']);
    engine.dispose();
  });

  test('广告期间 stop：退出广告态后保持 stopped，不可再次 start', () => {
    const log: string[] = [];
    const { engine, platform } = createTestEngine({
      gameplayState: {
        gameplayStart: () => log.push('gameplayStart'),
        gameplayStop: () => log.push('gameplayStop'),
      },
    });
    engine.start();
    engine.enterAdState();
    engine.stop();
    expect(log).toEqual(['gameplayStart', 'gameplayStop']);
    engine.exitAdState();
    expect(engine.state).toBe('stopped');
    expect(platform.frame.pendingCount).toBe(0);
    platform.pump(3);
    expect(engine.loop.frameCount).toBe(0);
    expect(log).toEqual(['gameplayStart', 'gameplayStop']);
    expect(() => engine.start()).toThrow(/stopped engine/);
    expect(() => engine.step()).toThrow(/cannot step engine/);
    engine.dispose();
  });

  test('异常 sink / inputShield / audioMute 被隔离：不抛错、广告态状态仍正确', () => {
    const { engine } = createTestEngine({
      inputShield: {
        setSuspended(): void {
          throw new Error('input shield boom');
        },
      },
      audioMute: (): void => {
        throw new Error('audio mute boom');
      },
      gameplayState: {
        loadingStart(): void {
          throw new Error('loadingStart boom');
        },
        loadingStop(): void {
          throw new Error('loadingStop boom');
        },
        gameplayStart(): void {
          throw new Error('gameplayStart boom');
        },
        gameplayStop(): void {
          throw new Error('gameplayStop boom');
        },
        happyTime(): void {
          throw new Error('happyTime boom');
        },
      },
    });

    engine.reportLoadingStart();
    engine.reportLoadingStop();
    engine.start();
    engine.enterAdState();
    expect(engine.adActive).toBe(true);
    expect(engine.inputShielded).toBe(true);
    expect(engine.audioMuted).toBe(true);
    engine.exitAdState();
    expect(engine.adActive).toBe(false);
    expect(engine.inputShielded).toBe(false);
    expect(engine.audioMuted).toBe(false);
    expect(() => {
      engine.notifyHappyTime();
      engine.pause();
      engine.resume();
      engine.stop();
      engine.dispose();
    }).not.toThrow();
  });
});

describe('示例静态边界、文档与规范化约束', () => {
  test('源码仅使用允许导入与依赖，不含渠道名/系统时钟/随机/计时器/帧动画/网络', () => {
    const source = readFileSync(MAIN_TS_PATH, 'utf8');
    const specifiers = importedSpecifiers(source);
    const allowedNode = new Set(['node:fs', 'node:url']);
    const allowedRelativePrefixes = [
      '../../packages/agent-sdk/src/',
      '../../packages/channel-mock/src/',
      '../../packages/core/src/',
      '../../packages/engine/src/',
      '../../packages/platform/src/',
      '../../packages/platform-services/src/',
      '../../packages/rpg/src/',
    ];
    expect(specifiers.length).toBeGreaterThan(0);
    for (const specifier of specifiers) {
      if (allowedNode.has(specifier)) continue;
      expect(
        specifier.startsWith('./') || specifier.startsWith('../'),
        `unexpected non-relative import: ${specifier}`,
      ).toBe(true);
      expect(
        allowedRelativePrefixes.some((prefix) => specifier.startsWith(prefix)),
        `unexpected relative import: ${specifier}`,
      ).toBe(true);
    }

    // 真实实现接线（不是绕过库的假实现）。
    expect(source).toContain('parseAdsConfig(');
    expect(source).toContain('createMockAdsService(');
    expect(source).toContain('new RewardGuard(');
    expect(source).toContain('new HeadlessPlatform(');
    expect(source).toContain('new Engine(');
    expect(source).toContain('enterAdState(');
    expect(source).toContain('exitAdState(');
    expect(source).toContain('switch (result.outcome)');

    const forbiddenChannelPattern =
      /\b(?:wechat|tt|douyin|poki|adsense|crazygames|gamedistribution|yandex|admob|playgama)\b|微信|抖音/i;
    const adsText = readFileSync(ADS_PATH, 'utf8');
    const readme = readFileSync(README_PATH, 'utf8');
    for (const [name, text] of [
      ['main.ts', source],
      ['services/ads.json', adsText],
      ['README.md', readme],
    ] as const) {
      expect(forbiddenChannelPattern.test(text), `${name} 出现真实渠道名`).toBe(false);
      expect(text).not.toContain('/Users/');
      expect(text).not.toContain(ROOT);
    }

    for (const pattern of [
      /Date\.now/,
      /Math\.random/,
      /setTimeout/,
      /setInterval/,
      /requestAnimationFrame/,
      /cancelAnimationFrame/,
      /\bfetch\s*\(/,
      /XMLHttpRequest/,
      /WebSocket/,
      /https?:\/\//,
    ]) {
      expect(pattern.test(source), `main.ts 出现禁用 API: ${String(pattern)}`).toBe(false);
    }
  });

  test('README 含证据等级 1、非真机、命令、限制与 P4 验收映射', () => {
    const readme = readFileSync(README_PATH, 'utf8');
    expect(readme).toContain('证据等级：1');
    expect(readme).toContain('不是真机验证');
    expect(readme).toContain('bun run examples/commercial-headless/main.ts');
    expect(readme).toContain('--json');
    expect(readme).toContain('--help');
    expect(readme).toContain('P4 验收映射');
    expect(readme).toContain('services/ads.json');
    expect(readme).toContain('证据等级与限制');
    expect(readme).toContain('MockAdsService');
    expect(readme).toContain('server-verification-required');
    expect(readme).toContain('RewardGuard');
    expect(readme).toContain('gameplayState');
    expect(readme).toContain('等级 1');
  });

  test('ads.json 为合法规范化 JSON，示例目录无绝对路径/用户名残留', async () => {
    const registry = await SchemaRegistry.load(SPECS_DIR);
    const text = readFileSync(ADS_PATH, 'utf8');
    expect(
      isCanonical(
        text,
        schemaRootOf(registry, ADS_SCHEMA_ID),
        canonicalOptionsOf(registry, ADS_SCHEMA_ID),
      ),
    ).toBe(true);
    expect(() => JSON.parse(text)).not.toThrow();
    expect(text.endsWith('\n')).toBe(true);

    const data = parsedJson();
    const serialized = JSON.stringify(data);
    expect(serialized).not.toContain('/Users/');
    expect(serialized).not.toContain(ROOT);
    const user = process.env['USER'];
    if (user !== undefined && user.length >= 3) {
      expect(serialized).not.toContain(user);
    }
  });
});
