/**
 * 微信渠道适配器构造期配置校验。
 *
 * 构造失败必须**明确**（结构化 issues → `WeChatChannelConfigError`），绝不静默接受
 * 非法声明或缺失映射：
 * 1. `config` 与 `specs/ads.schema.json` + agent-sdk 跨字段规则一致（点位 id 唯一且合法、
 *    rewarded 必填 reward、interstitial / banner 不得声明 reward、frequencyCap 合法、未知字段拒绝）；
 * 2. `adUnitIds` 必须严格覆盖全部点位：缺失 / 空值 / 未知 key / 重复广告位 ID 均拒绝；
 * 3. `server-verification-required` 点位存在时必须注入 `tokenProvider`；
 * 4. `sdk` 上的工厂函数若存在必须是函数（缺失表示平台/装配不支持该广告类型）；
 * 5. `bannerStyle` / `bannerIdGenerator` 形状校验。
 */

import type { AdPlacementDeclaration } from '@ventogame/platform-services';

import type { WeChatAdsServiceOptions, WeChatConfigIssue } from './types';
import { isPlainObject } from './util';

const PLACEMENT_ID_PATTERN = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/;
const PLACEMENT_TYPES: readonly string[] = ['rewarded', 'interstitial', 'banner'];
const REWARD_POLICIES: readonly string[] = ['client-acknowledged', 'server-verification-required'];

const ROOT_KEYS = ['$schema', 'version', 'placements'] as const;
const PLACEMENT_KEYS = ['id', 'type', 'trigger', 'reward', 'frequencyCap'] as const;
const REWARD_KEYS = ['kind', 'grant'] as const;
const GRANT_KEYS = ['policy'] as const;
const FREQUENCY_CAP_KEYS = ['maxPerSession', 'minIntervalMs', 'maxPerDay'] as const;
const OPTION_KEYS = [
  'sdk',
  'config',
  'adUnitIds',
  'tokenProvider',
  'bannerStyle',
  'bannerIdGenerator',
] as const;
const BANNER_STYLE_KEYS = ['left', 'top', 'width', 'height'] as const;
const SDK_FACTORY_KEYS = ['createRewardedVideoAd', 'createInterstitialAd', 'createBannerAd'] as const;

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function present(record: Record<string, unknown>, key: string): boolean {
  return hasOwn(record, key) && record[key] !== undefined;
}

function isIntegerAtLeastZero(value: unknown): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

export function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function checkUnknownKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  basePath: string,
  issues: WeChatConfigIssue[],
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

function validateRewardGrant(value: unknown, path: string, issues: WeChatConfigIssue[]): void {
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

function validateReward(value: unknown, path: string, issues: WeChatConfigIssue[]): void {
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

function validateFrequencyCap(value: unknown, path: string, issues: WeChatConfigIssue[]): void {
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

/** 校验 `config`（`services/ads.json` 数据形状）；返回空数组表示合法。 */
export function validateWeChatAdsConfig(config: unknown): WeChatConfigIssue[] {
  const issues: WeChatConfigIssue[] = [];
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
      hint: '与 specs/ads.schema.json 的 version 1 对齐',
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

function collectPlacements(config: unknown): AdPlacementDeclaration[] {
  if (!isPlainObject(config) || !Array.isArray(config['placements'])) {
    return [];
  }
  const output: AdPlacementDeclaration[] = [];
  for (const raw of config['placements']) {
    if (isPlainObject(raw)) {
      output.push(raw as unknown as AdPlacementDeclaration);
    }
  }
  return output;
}

function validateSdk(sdk: unknown, issues: WeChatConfigIssue[]): void {
  if (!isPlainObject(sdk)) {
    issues.push({ path: '', message: 'sdk 必须是对象（注入式广告 SDK 边界）' });
    return;
  }
  // 结构接口允许注入对象带有额外字段（例如真实 wx 门面的其它方法），
  // 但已知的三个工厂若存在必须是函数；缺失表示该广告类型不可用。
  for (const key of SDK_FACTORY_KEYS) {
    if (sdk[key] !== undefined && typeof sdk[key] !== 'function') {
      issues.push({ path: `/sdk/${key}`, message: `${key} 必须是函数` });
    }
  }
}

function validateAdUnitIds(
  adUnitIds: unknown,
  placements: readonly AdPlacementDeclaration[],
  issues: WeChatConfigIssue[],
): void {
  if (!isPlainObject(adUnitIds)) {
    issues.push({
      path: '/adUnitIds',
      message: 'adUnitIds 必须是「点位 id → 平台广告位 id」对象',
      hint: 'services/ads.json 是渠道无关 Schema，不含平台广告位 ID；必须由适配器配置显式注入',
    });
    return;
  }
  const declaredIds = new Set<string>();
  for (const placement of placements) {
    if (typeof placement.id === 'string' && placement.id.length > 0) {
      declaredIds.add(placement.id);
    }
  }
  for (const key of Object.keys(adUnitIds)) {
    if (!declaredIds.has(key)) {
      issues.push({
        path: `/adUnitIds/${key}`,
        message: `未知点位 "${key}" 的 adUnitId`,
        hint: 'adUnitIds 只能包含 config.placements 中已声明的点位；禁止未知 key',
      });
    }
  }
  const firstByAdUnitId = new Map<string, string>();
  for (const placement of placements) {
    if (typeof placement.id !== 'string' || placement.id.length === 0) {
      continue;
    }
    if (!hasOwn(adUnitIds, placement.id) || adUnitIds[placement.id] === undefined) {
      issues.push({
        path: `/adUnitIds/${placement.id}`,
        message: `缺少点位 "${placement.id}" 的 adUnitId`,
        hint: '配置中的每个点位都必须映射到非空平台广告位 ID（不静默跳过）',
      });
      continue;
    }
    const rawValue = adUnitIds[placement.id];
    if (typeof rawValue !== 'string' || rawValue.trim().length === 0) {
      issues.push({
        path: `/adUnitIds/${placement.id}`,
        message: `点位 "${placement.id}" 的 adUnitId 必须是非空字符串`,
      });
      continue;
    }
    const firstPlacementId = firstByAdUnitId.get(rawValue);
    if (firstPlacementId === undefined) {
      firstByAdUnitId.set(rawValue, placement.id);
    } else {
      issues.push({
        path: `/adUnitIds/${placement.id}`,
        message: `adUnitId "${rawValue}" 与点位 "${firstPlacementId}" 重复`,
        hint: '一个广告位 ID 只能映射一个点位：激励视频为全局单例，重复映射会导致实例/回调歧义',
      });
    }
  }
}

function validateBannerStyle(style: unknown, issues: WeChatConfigIssue[]): void {
  if (!isPlainObject(style)) {
    issues.push({ path: '/bannerStyle', message: 'bannerStyle 必须是 { left?, top?, width?, height? } 对象' });
    return;
  }
  checkUnknownKeys(style, BANNER_STYLE_KEYS, '/bannerStyle', issues, '可选字段：left / top / width / height');
  for (const key of BANNER_STYLE_KEYS) {
    if (!present(style, key)) {
      continue;
    }
    const value = style[key];
    if (!isFiniteNumber(value)) {
      issues.push({ path: `/bannerStyle/${key}`, message: `${key} 必须是有限数字` });
      continue;
    }
    if ((key === 'width' || key === 'height') && value <= 0) {
      issues.push({ path: `/bannerStyle/${key}`, message: `${key} 必须大于 0` });
    }
  }
}

/** 校验 `createWeChatAdsService` 的 options；返回空数组表示合法。 */
export function validateWeChatAdsOptions(options: unknown): WeChatConfigIssue[] {
  const issues: WeChatConfigIssue[] = [];
  if (!isPlainObject(options)) {
    issues.push({ path: '', message: 'WeChatAdsService options 必须是对象' });
    return issues;
  }
  checkUnknownKeys(options, OPTION_KEYS, '', issues);

  if (!hasOwn(options, 'sdk') || options['sdk'] === undefined) {
    issues.push({ path: '/sdk', message: '缺少必填项 sdk（注入式广告 SDK 边界）' });
  } else {
    validateSdk(options['sdk'], issues);
  }

  if (!hasOwn(options, 'config') || options['config'] === undefined) {
    issues.push({ path: '/config', message: '缺少必填配置 config' });
  } else {
    issues.push(...validateWeChatAdsConfig(options['config']));
  }

  const placements = collectPlacements(options['config']);
  if (!hasOwn(options, 'adUnitIds') || options['adUnitIds'] === undefined) {
    issues.push({ path: '/adUnitIds', message: '缺少必填映射 adUnitIds' });
  } else {
    validateAdUnitIds(options['adUnitIds'], placements, issues);
  }

  if (present(options, 'tokenProvider') && typeof options['tokenProvider'] !== 'function') {
    issues.push({ path: '/tokenProvider', message: 'tokenProvider 必须是函数' });
  }
  const needsServerToken = placements.some(
    (placement) =>
      placement.type === 'rewarded' &&
      placement.reward !== undefined &&
      placement.reward.grant.policy === 'server-verification-required',
  );
  if (needsServerToken && !present(options, 'tokenProvider')) {
    issues.push({
      path: '/tokenProvider',
      message: '配置包含 server-verification-required 点位，必须注入 tokenProvider',
      hint: '微信广告只有客户端 onClose/isEnded 回调，无服务端校验能力（红线 19）；高价值奖励必须由业务服务端校验，客户端需签发 server-required token',
    });
  }

  if (present(options, 'bannerStyle')) {
    validateBannerStyle(options['bannerStyle'], issues);
  }
  if (present(options, 'bannerIdGenerator') && typeof options['bannerIdGenerator'] !== 'function') {
    issues.push({ path: '/bannerIdGenerator', message: 'bannerIdGenerator 必须是函数' });
  }

  return issues;
}

/** 构造期配置错误（明确失败，不静默接受非法配置）。 */
export class WeChatChannelConfigError extends Error {
  readonly code = 'INVALID_ARGUMENT' as const;
  readonly issues: readonly WeChatConfigIssue[];
  readonly hint = '检查 createWeChatAdsService options：sdk / config / adUnitIds / tokenProvider / bannerStyle';

  constructor(issues: readonly WeChatConfigIssue[]) {
    const summary = issues
      .map((issue) => `${issue.path === '' ? '(root)' : issue.path}: ${issue.message}`)
      .join('; ');
    super(`微信渠道配置非法：${summary}`);
    this.name = 'WeChatChannelConfigError';
    this.issues = Object.freeze(issues.map((issue) => Object.freeze({ ...issue })));
  }
}

/** 校验后配置已合法。 */
export function assertValidWeChatAdsOptions(options: unknown): asserts options is WeChatAdsServiceOptions {
  const issues = validateWeChatAdsOptions(options);
  if (issues.length > 0) {
    throw new WeChatChannelConfigError(issues);
  }
}
