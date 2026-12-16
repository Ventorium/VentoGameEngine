/**
 * 构建目标 / 渠道矩阵与服务能力表。
 *
 * 诚实原则（AGENTS.md 红线 14）：
 * - 只有真实落地到仓库的组合才标记 `implemented`；
 * - `services` 只列出该组合**实际提供**的平台服务，不伪造能力；
 * - 缺失/未实现组合一律在 `resolveBuildTarget` 报错并列出可用组合。
 *
 * 证据等级说明：
 * - `browser + none`：Browser 平台最小实现已存在（`packages/platform`），无商业化渠道服务；
 * - `wechat + wechat`：渠道适配器 `@ventogame/channel-wechat`（fake SDK，等级 1，真机未验证）；
 *   平台适配器 `@ventogame/platform-wechat` 由 P5 W1 并行实现（注入式，等级 1，真机未验证）；
 *   仅提供 `ads` 服务（且为 fake SDK 证据，不宣称真机可跑）。
 */

import type { VentoProject } from '@ventogame/agent-sdk';

/** 项目 `services` 枚举（与 specs/project.schema.json 同步；生成类型用于编译期约束）。 */
export const PLATFORM_SERVICES = [
  'account',
  'ads',
  'commerce',
  'update',
  'remote-assets',
  'compliance',
  'social',
  'analytics',
  'gameplay-state',
] as const satisfies readonly NonNullable<VentoProject['services']>[number][];

export type PlatformServiceName = (typeof PLATFORM_SERVICES)[number];

export type BuildSupportStatus = 'implemented' | 'unimplemented';

export interface BuildTargetMatrixEntry {
  readonly platform: string;
  readonly channel: string;
  readonly status: BuildSupportStatus;
  readonly supportsSubpackages: boolean;
  /** 该 Platform + Channel 组合实际可用的平台服务。 */
  readonly services: readonly PlatformServiceName[];
  /** 证据等级 / 已实现范围（诚实描述，不代表真机验证）。 */
  readonly evidence: string;
}

const NOT_IMPLEMENTED_CHANNEL = 'P5 后续切片：渠道适配器尚未实现（不伪造能力）';
const NOT_IMPLEMENTED_PLATFORM = 'P5 后续切片：平台适配器尚未实现（不伪造能力）';

/**
 * 目标/渠道矩阵（导出常量）。
 *
 * 已实现组合只有两条；其余为文档登记但未实现的常见组合，
 * 用于解释"为什么这个组合不能构建"（不支持的组合会按 `platform+channel` 未登记处理）。
 */
export const BUILD_TARGET_MATRIX: readonly BuildTargetMatrixEntry[] = [
  {
    platform: 'browser',
    channel: 'none',
    status: 'implemented',
    supportsSubpackages: false,
    services: [],
    evidence:
      'Browser 平台最小实现已存在（packages/platform，Headless/Browser）；channel=none 无商业化渠道服务；证据等级 1（非真机验收）',
  },
  {
    platform: 'wechat',
    channel: 'wechat',
    status: 'implemented',
    supportsSubpackages: true,
    services: ['ads'],
    evidence:
      '渠道适配器 @ventogame/channel-wechat（fake SDK，证据等级 1，真机未验证）；平台适配器 @ventogame/platform-wechat（P5 W1 落地，注入式，证据等级 1，真机未验证）；仅 ads 服务可用',
  },
  {
    platform: 'browser',
    channel: 'adsense',
    status: 'unimplemented',
    supportsSubpackages: false,
    services: [],
    evidence: NOT_IMPLEMENTED_CHANNEL,
  },
  {
    platform: 'browser',
    channel: 'poki',
    status: 'unimplemented',
    supportsSubpackages: false,
    services: [],
    evidence: NOT_IMPLEMENTED_CHANNEL,
  },
  {
    platform: 'browser',
    channel: 'crazygames',
    status: 'unimplemented',
    supportsSubpackages: false,
    services: [],
    evidence: NOT_IMPLEMENTED_CHANNEL,
  },
  {
    platform: 'browser',
    channel: 'gamedistribution',
    status: 'unimplemented',
    supportsSubpackages: false,
    services: [],
    evidence: NOT_IMPLEMENTED_CHANNEL,
  },
  {
    platform: 'browser',
    channel: 'yandex',
    status: 'unimplemented',
    supportsSubpackages: false,
    services: [],
    evidence: NOT_IMPLEMENTED_CHANNEL,
  },
  {
    platform: 'browser',
    channel: 'y8',
    status: 'unimplemented',
    supportsSubpackages: false,
    services: [],
    evidence: NOT_IMPLEMENTED_CHANNEL,
  },
  {
    platform: 'browser',
    channel: 'playgama',
    status: 'unimplemented',
    supportsSubpackages: false,
    services: [],
    evidence: NOT_IMPLEMENTED_CHANNEL,
  },
  {
    platform: 'browser',
    channel: 'u8sdk',
    status: 'unimplemented',
    supportsSubpackages: false,
    services: [],
    evidence: NOT_IMPLEMENTED_CHANNEL,
  },
  {
    platform: 'browser',
    channel: 'miracle',
    status: 'unimplemented',
    supportsSubpackages: false,
    services: [],
    evidence: NOT_IMPLEMENTED_CHANNEL,
  },
  {
    platform: 'browser',
    channel: 'qtt',
    status: 'unimplemented',
    supportsSubpackages: false,
    services: [],
    evidence: NOT_IMPLEMENTED_CHANNEL,
  },
  {
    platform: 'browser',
    channel: 'adgo',
    status: 'unimplemented',
    supportsSubpackages: false,
    services: [],
    evidence: NOT_IMPLEMENTED_CHANNEL,
  },
  {
    platform: 'android-webview',
    channel: 'none',
    status: 'unimplemented',
    supportsSubpackages: false,
    services: [],
    evidence: NOT_IMPLEMENTED_PLATFORM,
  },
  {
    platform: 'android-webview',
    channel: 'admob-webview',
    status: 'unimplemented',
    supportsSubpackages: false,
    services: [],
    evidence: NOT_IMPLEMENTED_PLATFORM,
  },
  {
    platform: 'douyin',
    channel: 'douyin',
    status: 'unimplemented',
    supportsSubpackages: true,
    services: [],
    evidence: NOT_IMPLEMENTED_PLATFORM,
  },
];

export interface AvailableBuildCombination {
  readonly platform: string;
  readonly channel: string;
  readonly services: readonly PlatformServiceName[];
  readonly evidence: string;
}

/** 已实现、可用于构建的组合（按 platform、channel 升序）。 */
export function listAvailableBuildCombinations(): readonly AvailableBuildCombination[] {
  return BUILD_TARGET_MATRIX.filter((entry) => entry.status === 'implemented')
    .map((entry) => ({
      platform: entry.platform,
      channel: entry.channel,
      services: [...entry.services],
      evidence: entry.evidence,
    }))
    .sort((a, b) => compareStrings(a.platform, b.platform) || compareStrings(a.channel, b.channel));
}

/** 人类可读的可用组合列表（用于错误 hint）。 */
export function formatAvailableBuildCombinations(): string {
  return listAvailableBuildCombinations()
    .map((entry) => {
      const services = entry.services.length === 0 ? '无平台服务' : `服务：${entry.services.join(', ')}`;
      return `${entry.platform}+${entry.channel}（${services}）`;
    })
    .join('；');
}

/** 查找矩阵条目（未登记返回 undefined）。 */
export function findBuildTargetMatrixEntry(
  platform: string,
  channel: string,
): BuildTargetMatrixEntry | undefined {
  return BUILD_TARGET_MATRIX.find((entry) => entry.platform === platform && entry.channel === channel);
}

/** 稳定字符串比较（UTF-16 码元序，与仓库其余部分一致）。 */
export function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
