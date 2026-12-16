/**
 * Mock 渠道配置校验。
 *
 * 构造失败必须**明确**（结构化 issues → `MockChannelConfigError`），绝不静默接受非法声明。
 * 校验规则与 `specs/ads.schema.json` + agent-sdk 的跨字段规则保持一致：
 * 点位 id 唯一且合法、rewarded 必须声明 reward、interstitial / banner 不得声明 reward、
 * frequencyCap 为非负整数且至少声明一个字段、未知字段拒绝。
 */

import type { AdNotShownReason } from '@ventogame/platform-services';

import type {
  MockAdsServiceOptions,
  MockConfigIssue,
  MockGameplayStateOptions,
} from './types';
import { validateCapabilityInput } from './capability';
import { isServiceErrorCode } from './errors';
import { isPlainObject } from './util';

const PLACEMENT_ID_PATTERN = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/;
const PLACEMENT_TYPES: readonly string[] = ['rewarded', 'interstitial', 'banner'];
const REWARD_POLICIES: readonly string[] = ['client-acknowledged', 'server-verification-required'];
const SHOW_OUTCOMES: readonly string[] = ['viewed', 'dismissed', 'not_shown', 'error'];

const ROOT_KEYS = ['$schema', 'version', 'placements'] as const;
const PLACEMENT_KEYS = ['id', 'type', 'trigger', 'reward', 'frequencyCap'] as const;
const REWARD_KEYS = ['kind', 'grant'] as const;
const GRANT_KEYS = ['policy'] as const;
const FREQUENCY_CAP_KEYS = ['maxPerSession', 'minIntervalMs', 'maxPerDay'] as const;
const CAPS_KEYS = ['rewarded', 'interstitial', 'banner', 'serverVerifiedReward', 'rewardConfirmUi'] as const;
const SCRIPT_KEYS = ['show', 'preload', 'banner', 'defaultShow', 'initiallyNotReady'] as const;
const GAMEPLAY_CAPS_KEYS = ['loading', 'gameplay', 'happyTime'] as const;

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function present(record: Record<string, unknown>, key: string): boolean {
  return hasOwn(record, key) && record[key] !== undefined;
}

function isIntegerAtLeastZero(value: unknown): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function checkUnknownKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  basePath: string,
  issues: MockConfigIssue[],
  hint?: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      issues.push({
        path: `${basePath}/${key}`,
        message: `未知字段 "${key}"`,
        ...(hint === undefined ? {} : { hint }),
      });
    }
  }
}

function validateRewardGrant(value: unknown, path: string, issues: MockConfigIssue[]): void {
  if (!isPlainObject(value)) {
    issues.push({ path, message: 'grant 必须是 { policy } 对象' });
    return;
  }
  checkUnknownKeys(
    value,
    GRANT_KEYS,
    path,
    issues,
    `grant 只允许 policy 字段；可选值：${REWARD_POLICIES.join(' / ')}`,
  );
  const policy = value['policy'];
  if (typeof policy !== 'string' || !REWARD_POLICIES.includes(policy)) {
    issues.push({
      path: `${path}/policy`,
      message: `未知的奖励发放策略：${String(policy)}`,
      hint: `可选值：${REWARD_POLICIES.join(' / ')}`,
    });
  }
}

function validateReward(value: unknown, path: string, issues: MockConfigIssue[]): void {
  if (!isPlainObject(value)) {
    issues.push({ path, message: 'reward 必须是 { kind, grant } 对象' });
    return;
  }
  checkUnknownKeys(value, REWARD_KEYS, path, issues);
  const kind = value['kind'];
  if (typeof kind !== 'string' || kind.length === 0) {
    issues.push({ path: `${path}/kind`, message: 'reward.kind 必须是非空字符串' });
  }
  if (!present(value, 'grant')) {
    issues.push({ path: `${path}/grant`, message: 'reward 缺少必填字段 grant' });
  } else {
    validateRewardGrant(value['grant'], `${path}/grant`, issues);
  }
}

function validateFrequencyCap(value: unknown, path: string, issues: MockConfigIssue[]): void {
  if (!isPlainObject(value)) {
    issues.push({ path, message: 'frequencyCap 必须是对象' });
    return;
  }
  checkUnknownKeys(
    value,
    FREQUENCY_CAP_KEYS,
    path,
    issues,
    `可选字段：${FREQUENCY_CAP_KEYS.join(' / ')}（均为非负整数）`,
  );
  let declared = 0;
  for (const key of FREQUENCY_CAP_KEYS) {
    if (!present(value, key)) {
      continue;
    }
    declared += 1;
    if (!isIntegerAtLeastZero(value[key])) {
      issues.push({ path: `${path}/${key}`, message: `${key} 必须是非负整数` });
    }
  }
  if (declared === 0) {
    issues.push({
      path,
      message: 'frequencyCap 至少需要声明一个字段',
      hint: `可选字段：${FREQUENCY_CAP_KEYS.join(' / ')}；不需要限频时请省略 frequencyCap`,
    });
  }
}

/** 校验 `config`（services/ads.json 数据形状）；返回空数组表示合法。 */
export function validateMockAdsConfig(config: unknown): MockConfigIssue[] {
  const issues: MockConfigIssue[] = [];
  if (!isPlainObject(config)) {
    issues.push({ path: '', message: 'config 必须是对象（{ version?, placements }）' });
    return issues;
  }
  checkUnknownKeys(config, ROOT_KEYS, '', issues);

  if (present(config, '$schema') && typeof config['$schema'] !== 'string') {
    issues.push({ path: '/$schema', message: '$schema 必须是字符串' });
  }
  if (present(config, 'version') && config['version'] !== 1) {
    issues.push({
      path: '/version',
      message: `仅支持 version 1，实际为 ${String(config['version'])}`,
      hint: 'Mock 渠道与 specs/ads.schema.json 的 version 1 对齐',
    });
  }
  const placements = config['placements'];
  if (!Array.isArray(placements)) {
    issues.push({ path: '/placements', message: 'placements 必须是数组' });
    return issues;
  }

  const firstIndexById = new Map<string, number>();
  placements.forEach((rawPlacement, index) => {
    const base = `/placements/${index}`;
    if (!isPlainObject(rawPlacement)) {
      issues.push({ path: base, message: '点位声明必须是对象' });
      return;
    }
    checkUnknownKeys(rawPlacement, PLACEMENT_KEYS, base, issues);

    const id = rawPlacement['id'];
    if (typeof id !== 'string' || id.length === 0) {
      issues.push({ path: `${base}/id`, message: 'id 必须是非空字符串' });
    } else if (!PLACEMENT_ID_PATTERN.test(id)) {
      issues.push({
        path: `${base}/id`,
        message: `id "${id}" 不符合命名约定`,
        hint: '必须以小写字母开头，由小写字母 / 数字 / . _ - 组成（与 specs/ads.schema.json 一致）',
      });
    } else {
      const first = firstIndexById.get(id);
      if (first === undefined) {
        firstIndexById.set(id, index);
      } else {
        issues.push({
          path: `${base}/id`,
          message: `点位 id "${id}" 重复（首次声明于 /placements/${first}）`,
          hint: '每个点位 id 必须唯一；业务只能引用已声明点位',
        });
      }
    }

    const type = rawPlacement['type'];
    if (typeof type !== 'string' || !PLACEMENT_TYPES.includes(type)) {
      issues.push({
        path: `${base}/type`,
        message: `未知的广告点位类型：${String(type)}`,
        hint: `可选值：${PLACEMENT_TYPES.join(' / ')}`,
      });
    }

    const trigger = rawPlacement['trigger'];
    if (typeof trigger !== 'string' || trigger.length === 0) {
      issues.push({ path: `${base}/trigger`, message: 'trigger 必须是非空字符串' });
    }

    const hasReward = present(rawPlacement, 'reward');
    if (type === 'rewarded' && !hasReward) {
      issues.push({
        path: `${base}/reward`,
        message: 'rewarded 点位必须声明 reward',
        hint: '提供 { kind, grant: { policy } } 奖励声明',
      });
    }
    if ((type === 'interstitial' || type === 'banner') && hasReward) {
      issues.push({
        path: `${base}/reward`,
        message: `${type} 点位不得声明 reward`,
        hint: '只有 rewarded 点位可以声明奖励；请删除 reward 字段',
      });
    }
    if (hasReward) {
      validateReward(rawPlacement['reward'], `${base}/reward`, issues);
    }

    if (present(rawPlacement, 'frequencyCap')) {
      validateFrequencyCap(rawPlacement['frequencyCap'], `${base}/frequencyCap`, issues);
    }
  });

  return issues;
}

function placementIdsOf(config: unknown): Set<string> {
  const ids = new Set<string>();
  if (isPlainObject(config) && Array.isArray(config['placements'])) {
    for (const raw of config['placements']) {
      if (isPlainObject(raw)) {
        const id = raw['id'];
        if (typeof id === 'string' && id.length > 0) {
          ids.add(id);
        }
      }
    }
  }
  return ids;
}

function validateScriptPlatformFields(
  value: Record<string, unknown>,
  path: string,
  issues: MockConfigIssue[],
): void {
  if (
    value['platformCode'] !== undefined &&
    !((typeof value['platformCode'] === 'number' && Number.isFinite(value['platformCode'])) ||
      typeof value['platformCode'] === 'string')
  ) {
    issues.push({ path: `${path}/platformCode`, message: 'platformCode 必须是有限数字或字符串' });
  }
  if (value['platformMessage'] !== undefined && typeof value['platformMessage'] !== 'string') {
    issues.push({ path: `${path}/platformMessage`, message: 'platformMessage 必须是字符串' });
  }
}

function validateScriptErrorInput(value: unknown, path: string, issues: MockConfigIssue[]): void {
  if (!isPlainObject(value)) {
    issues.push({ path, message: 'error 必须是 { code, message?, hint?, ... } 对象' });
    return;
  }
  if (!isServiceErrorCode(value['code'])) {
    issues.push({
      path: `${path}/code`,
      message: `非法 ServiceError.code：${String(value['code'])}`,
      hint: '合法错误码来自 @ventogame/platform-services 的 SERVICE_ERROR_CODES',
    });
  }
  if (value['message'] !== undefined && typeof value['message'] !== 'string') {
    issues.push({ path: `${path}/message`, message: 'message 必须是字符串' });
  }
  if (value['hint'] !== undefined && typeof value['hint'] !== 'string') {
    issues.push({ path: `${path}/hint`, message: 'hint 必须是字符串' });
  }
  if (value['details'] !== undefined && !isPlainObject(value['details'])) {
    issues.push({ path: `${path}/details`, message: 'details 必须是对象' });
  }
  validateScriptPlatformFields(value, path, issues);
}

function validateShowStep(value: unknown, path: string, issues: MockConfigIssue[]): void {
  if (!isPlainObject(value)) {
    issues.push({ path, message: '展示脚本步骤必须是对象' });
    return;
  }
  const outcome = value['outcome'];
  if (typeof outcome !== 'string' || !SHOW_OUTCOMES.includes(outcome)) {
    issues.push({
      path: `${path}/outcome`,
      message: `未知的展示结果 outcome：${String(outcome)}`,
      hint: `可选值：${SHOW_OUTCOMES.join(' / ')}`,
    });
    return;
  }
  validateScriptPlatformFields(value, path, issues);
  if (outcome === 'viewed') {
    if (value['token'] !== undefined && typeof value['token'] !== 'string') {
      issues.push({ path: `${path}/token`, message: 'token 必须是字符串' });
    }
    if (value['receipt'] !== undefined && typeof value['receipt'] !== 'string') {
      issues.push({ path: `${path}/receipt`, message: 'receipt 必须是字符串' });
    }
    return;
  }
  if (outcome === 'not_shown') {
    if (!isAdNotShownReasonValue(value['reason'])) {
      issues.push({
        path: `${path}/reason`,
        message: `非法 not_shown.reason：${String(value['reason'])}`,
        hint: '合法值：no-fill / not-ready / frequency-capped / startup-blocked / placement-disabled / confirm-declined / unknown',
      });
    }
    return;
  }
  if (outcome === 'error') {
    validateScriptErrorInput(value['error'], `${path}/error`, issues);
  }
}

function validatePreloadStep(value: unknown, path: string, issues: MockConfigIssue[]): void {
  if (!isPlainObject(value) || typeof value['ok'] !== 'boolean') {
    issues.push({ path, message: 'preload 脚本步骤必须是 { ok: boolean, ... } 对象' });
    return;
  }
  if (value['ok'] === false) {
    validateScriptErrorInput(value['error'], `${path}/error`, issues);
  }
}

function validateBannerStep(value: unknown, path: string, issues: MockConfigIssue[]): void {
  if (!isPlainObject(value) || typeof value['ok'] !== 'boolean') {
    issues.push({ path, message: 'banner 脚本步骤必须是 { ok: boolean, ... } 对象' });
    return;
  }
  if (value['ok'] === false) {
    validateScriptErrorInput(value['error'], `${path}/error`, issues);
    return;
  }
  if (value['handleId'] !== undefined) {
    if (typeof value['handleId'] !== 'string' || value['handleId'].length === 0) {
      issues.push({ path: `${path}/handleId`, message: 'handleId 必须是非空字符串' });
    }
  }
}

function validateScriptMap(
  map: unknown,
  path: string,
  placementIds: ReadonlySet<string>,
  validateStep: (value: unknown, stepPath: string, issues: MockConfigIssue[]) => void,
  issues: MockConfigIssue[],
): void {
  if (!isPlainObject(map)) {
    issues.push({ path, message: '脚本队列映射必须是「点位 id → 步骤数组」对象' });
    return;
  }
  for (const [placementId, steps] of Object.entries(map)) {
    const base = `${path}/${placementId}`;
    if (!placementIds.has(placementId)) {
      issues.push({
        path: base,
        message: `点位 "${placementId}" 未在 config.placements 中声明`,
        hint: '只能为已声明点位预设脚本',
      });
      continue;
    }
    if (!Array.isArray(steps)) {
      issues.push({ path: base, message: '脚本队列必须是数组' });
      continue;
    }
    steps.forEach((step, index) => validateStep(step, `${base}/${index}`, issues));
  }
}

function validateScript(script: unknown, placementIds: ReadonlySet<string>, issues: MockConfigIssue[]): void {
  if (!isPlainObject(script)) {
    issues.push({ path: '/script', message: 'script 必须是对象' });
    return;
  }
  checkUnknownKeys(script, SCRIPT_KEYS, '/script', issues);
  if (present(script, 'show')) {
    validateScriptMap(script['show'], '/script/show', placementIds, validateShowStep, issues);
  }
  if (present(script, 'preload')) {
    validateScriptMap(script['preload'], '/script/preload', placementIds, validatePreloadStep, issues);
  }
  if (present(script, 'banner')) {
    validateScriptMap(script['banner'], '/script/banner', placementIds, validateBannerStep, issues);
  }
  if (present(script, 'defaultShow')) {
    validateShowStep(script['defaultShow'], '/script/defaultShow', issues);
  }
  if (present(script, 'initiallyNotReady')) {
    const list = script['initiallyNotReady'];
    if (!Array.isArray(list)) {
      issues.push({ path: '/script/initiallyNotReady', message: 'initiallyNotReady 必须是点位 id 数组' });
    } else {
      list.forEach((id, index) => {
        if (typeof id !== 'string' || !placementIds.has(id)) {
          issues.push({
            path: `/script/initiallyNotReady/${index}`,
            message: `点位 ${String(id)} 未在 config.placements 中声明`,
          });
        }
      });
    }
  }
}

function validateCapsOverrides(caps: unknown, keys: readonly string[], issues: MockConfigIssue[]): void {
  if (!isPlainObject(caps)) {
    issues.push({ path: '/caps', message: 'caps 必须是对象' });
    return;
  }
  for (const key of Object.keys(caps)) {
    if (!keys.includes(key)) {
      issues.push({ path: `/caps/${key}`, message: `未知的 caps 覆写字段 "${key}"` });
    }
  }
  for (const key of keys) {
    if (present(caps, key)) {
      issues.push(...validateCapabilityInput(caps[key], `/caps/${key}`));
    }
  }
}

/** 校验 `createMockAdsService` 的 options；返回空数组表示合法。 */
export function validateMockAdsOptions(options: unknown): MockConfigIssue[] {
  const issues: MockConfigIssue[] = [];
  if (!isPlainObject(options)) {
    issues.push({ path: '', message: 'MockAdsService options 必须是对象' });
    return issues;
  }
  const allowedOptions = [
    'config',
    'caps',
    'script',
    'defaultResult',
    'tokenGenerator',
    'bannerIdGenerator',
  ] as const;
  checkUnknownKeys(options, allowedOptions, '', issues);

  if (!hasOwn(options, 'config') || options['config'] === undefined) {
    issues.push({ path: '/config', message: '缺少必填配置 config' });
  } else {
    issues.push(...validateMockAdsConfig(options['config']));
  }
  if (present(options, 'caps')) {
    validateCapsOverrides(options['caps'], CAPS_KEYS, issues);
  }
  const placementIds = placementIdsOf(options['config']);
  if (present(options, 'script')) {
    validateScript(options['script'], placementIds, issues);
  }
  if (present(options, 'defaultResult')) {
    validateShowStep(options['defaultResult'], '/defaultResult', issues);
  }
  if (present(options, 'tokenGenerator') && typeof options['tokenGenerator'] !== 'function') {
    issues.push({ path: '/tokenGenerator', message: 'tokenGenerator 必须是函数' });
  }
  if (present(options, 'bannerIdGenerator') && typeof options['bannerIdGenerator'] !== 'function') {
    issues.push({ path: '/bannerIdGenerator', message: 'bannerIdGenerator 必须是函数' });
  }
  return issues;
}

/** 校验 `createMockGameplayStateService` 的 options。 */
export function validateMockGameplayStateOptions(options: unknown): MockConfigIssue[] {
  const issues: MockConfigIssue[] = [];
  if (options === undefined) {
    return issues;
  }
  if (!isPlainObject(options)) {
    issues.push({ path: '', message: 'MockGameplayStateService options 必须是对象' });
    return issues;
  }
  checkUnknownKeys(options, ['caps'], '', issues);
  if (present(options, 'caps')) {
    validateCapsOverrides(options['caps'], GAMEPLAY_CAPS_KEYS, issues);
  }
  return issues;
}

/** 构造期配置错误（明确失败，不静默接受非法配置）。 */
export class MockChannelConfigError extends Error {
  readonly code = 'INVALID_ARGUMENT' as const;
  readonly issues: readonly MockConfigIssue[];

  constructor(issues: readonly MockConfigIssue[]) {
    const summary = issues
      .map((issue) => `${issue.path === '' ? '(root)' : issue.path}: ${issue.message}`)
      .join('; ');
    super(`Mock 渠道配置非法：${summary}`);
    this.name = 'MockChannelConfigError';
    this.issues = Object.freeze(issues.map((issue) => Object.freeze({ ...issue })));
  }
}

/** 供内部使用：校验后配置已合法。 */
export function assertValidAdsOptions(options: unknown): asserts options is MockAdsServiceOptions {
  const issues = validateMockAdsOptions(options);
  if (issues.length > 0) {
    throw new MockChannelConfigError(issues);
  }
}

export function assertValidGameplayOptions(
  options: unknown,
): asserts options is MockGameplayStateOptions | undefined {
  const issues = validateMockGameplayStateOptions(options);
  if (issues.length > 0) {
    throw new MockChannelConfigError(issues);
  }
}

export function isAdNotShownReasonValue(value: unknown): value is AdNotShownReason {
  return (
    value === 'no-fill' ||
    value === 'not-ready' ||
    value === 'frequency-capped' ||
    value === 'startup-blocked' ||
    value === 'placement-disabled' ||
    value === 'confirm-declined' ||
    value === 'unknown'
  );
}
