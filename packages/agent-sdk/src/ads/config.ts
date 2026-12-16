/**
 * `services/ads.json` 广告点位声明的解析与校验（P4 垂直切片）。
 *
 * ## 单一事实来源
 *
 * - Schema：`specs/ads.schema.json`（生成类型 `generated/ads.ts`，禁止手改）；
 * - 本模块把 Schema 校验接到 Project / Validator，并补齐 **JSON Schema 子集无法表达** 的跨字段规则：
 *   1. 点位 `id` 必须唯一（`ID_CONFLICT`）；
 *   2. `rewarded` 点位必须声明 `reward`，`interstitial` / `banner` 不得声明 `reward`；
 *   3. `frequencyCap` 至少声明一个字段（`maxPerSession` / `minIntervalMs` / `maxPerDay`）。
 *
 * 为什么不在 Schema 里写这些规则：本仓库的 Schema 校验器 / 类型生成器只支持
 * `SUPPORTED_KEYWORDS` 子集（不支持 `if/then/not`），写进去会在编译期报
 * `SCHEMA_UNSUPPORTED_KEYWORD`。因此 Schema 负责结构，跨字段规则由这里统一强制。
 *
 * 约束：`agent-sdk` 不依赖任何 Runtime 包（也不依赖 `@ventogame/platform-services`），
 * 返回类型使用 generated 类型，结构上与 platform-services 的 `AdPlacementDeclaration`
 * 兼容（由测试做静态兼容断言）。
 */

import { projectError, type ProjectError } from '../project/errors';
import { parseProjectJson, supportedVersionOf, validateProjectJson } from '../project/schema-utils';
import type { SchemaRegistry } from '../schema/registry';

import type {
  VentoAdsFrequencyCap,
  VentoAdsPlacement,
  VentoAdsReward,
  VentoAdsRewardGrantPolicy,
} from '../generated/ads';

/** `specs/` 中广告点位声明 Schema 的 id。 */
export const ADS_SCHEMA_ID = 'ads.schema.json';

/** 广告点位声明在项目内的约定路径。 */
export const SERVICES_ADS_PATH = 'services/ads.json';

/** 点位 ID 约定（与 `specs/ads.schema.json` 的 pattern 保持一致）。 */
export const ADS_PLACEMENT_ID_PATTERN = '^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$';

/** 点位类型（与 `AdPlacementDeclaration['type']` 一致）。 */
export type AdsPlacementType = VentoAdsPlacement['type'];

/** 奖励发放策略（与 `AdRewardGrantPolicy` 结构兼容）。 */
export type AdsRewardGrantPolicy = VentoAdsRewardGrantPolicy;

/** 奖励声明（与 `AdRewardDeclaration` 结构兼容）。 */
export type AdsRewardDeclaration = VentoAdsReward;

/** 频次上限声明（与 `AdFrequencyCap` 结构兼容）。 */
export type AdsFrequencyCap = VentoAdsFrequencyCap;

/** 单个广告点位声明（与 `AdPlacementDeclaration` 结构兼容）。 */
export type AdsPlacementDeclaration = VentoAdsPlacement;

/** 解析后的 `services/ads.json` 数据（仅支持 version 1）。 */
export interface AdsConfig {
  readonly version: 1;
  readonly placements: readonly AdsPlacementDeclaration[];
}

export type ParseAdsConfigResult =
  | { readonly ok: true; readonly value: AdsConfig }
  | { readonly ok: false; readonly errors: readonly ProjectError[] };

const FREQUENCY_CAP_KEYS = ['maxPerSession', 'minIntervalMs', 'maxPerDay'] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function present(record: Record<string, unknown>, key: string): boolean {
  return hasOwn(record, key) && record[key] !== undefined;
}

/**
 * 校验 `services/ads.json` 数据（Schema + 跨字段规则 + 版本检查）。
 *
 * 不抛裸异常：Schema 自身损坏 / 注册表缺少 Schema 也转成 `INTERNAL_ERROR` 返回。
 * 返回空数组表示通过。
 */
export function validateAdsConfig(
  registry: SchemaRegistry,
  value: unknown,
  path: string = SERVICES_ADS_PATH,
): ProjectError[] {
  const errors: ProjectError[] = [];

  if (!registry.has(ADS_SCHEMA_ID)) {
    errors.push(
      projectError('INTERNAL_ERROR', `未注册的 Schema "${ADS_SCHEMA_ID}"`, {
        path,
        hint: `specs/ 缺少 ads.schema.json；已注册：${registry.listIds().join(' ') || '(空)'}`,
      }),
    );
    return errors;
  }

  // 1) 结构校验（Schema 是单一事实来源）
  errors.push(...validateProjectJson(registry, ADS_SCHEMA_ID, value, path));

  if (!isPlainObject(value)) {
    return errors;
  }

  // 2) 版本检查（与 load / Validator 的通用逻辑一致）
  const supportedVersion = supportedVersionOf(registry, ADS_SCHEMA_ID);
  const version = value['version'];
  if (supportedVersion !== undefined && typeof version === 'number' && version > supportedVersion) {
    errors.push(
      projectError(
        'VERSION_MISMATCH',
        `文件格式版本 ${version} 高于 Schema ${ADS_SCHEMA_ID} 支持的版本 ${supportedVersion}`,
        {
          path,
          pointer: '/version',
          hint: `需要迁移到 version ${supportedVersion}（ADR-0005 §4：Schema 变更必须升版本号并提供 Migration）`,
        },
      ),
    );
  }

  // 3) 跨字段规则
  const placements = value['placements'];
  if (!Array.isArray(placements)) {
    return errors;
  }

  const firstIndexById = new Map<string, number>();
  placements.forEach((rawPlacement, index) => {
    if (!isPlainObject(rawPlacement)) {
      return;
    }
    const base = `/placements/${index}`;
    const id = rawPlacement['id'];
    if (typeof id === 'string' && id.length > 0) {
      const first = firstIndexById.get(id);
      if (first === undefined) {
        firstIndexById.set(id, index);
      } else {
        errors.push(
          projectError('ID_CONFLICT', `广告点位 id "${id}" 重复（首次声明于 /placements/${first}）`, {
            path,
            pointer: `${base}/id`,
            hint: '每个广告点位 id 必须唯一；业务只能引用已声明点位（08-platform-services.md §3.2 硬规则 1）',
          }),
        );
      }
    }

    const type = rawPlacement['type'];
    const hasReward = present(rawPlacement, 'reward');
    if (type === 'rewarded' && !hasReward) {
      errors.push(
        projectError('SCHEMA_VIOLATION', 'rewarded 点位必须声明 reward', {
          path,
          pointer: `${base}/reward`,
          hint: 'rewarded 点位必须声明奖励 { kind, grant }；不能省略或留空',
        }),
      );
    }
    if ((type === 'interstitial' || type === 'banner') && hasReward) {
      errors.push(
        projectError('SCHEMA_VIOLATION', `${type} 点位不得声明 reward`, {
          path,
          pointer: `${base}/reward`,
          hint: '只有 rewarded 点位可以声明 reward；插屏 / 横幅不发放奖励，请删除 reward 字段',
        }),
      );
    }

    if (present(rawPlacement, 'frequencyCap')) {
      const frequencyCap = rawPlacement['frequencyCap'];
      if (isPlainObject(frequencyCap)) {
        const declared = FREQUENCY_CAP_KEYS.filter((key) => present(frequencyCap, key));
        if (declared.length === 0) {
          errors.push(
            projectError('SCHEMA_VIOLATION', 'frequencyCap 至少需要声明一个字段', {
              path,
              pointer: `${base}/frequencyCap`,
              hint: '可选字段：maxPerSession / minIntervalMs / maxPerDay（均为非负整数）；不需要限频时请省略 frequencyCap',
            }),
          );
        }
      }
    }
  });

  return errors;
}

/**
 * 严格解析 `services/ads.json` 文本并校验。
 *
 * 解析走 `parseProjectJson`（`parseJsonStrict`：重复 key / 行列号），校验走 `validateAdsConfig`。
 */
export function parseAdsConfig(
  registry: SchemaRegistry,
  text: string,
  path: string = SERVICES_ADS_PATH,
): ParseAdsConfigResult {
  const parsed = parseProjectJson(text, path);
  if (!parsed.ok) {
    return { ok: false, errors: parsed.errors };
  }
  const errors = validateAdsConfig(registry, parsed.value, path);
  if (errors.length > 0) {
    return { ok: false, errors };
  }
  const value = parsed.value as Record<string, unknown>;
  const placements = value['placements'] as readonly AdsPlacementDeclaration[];
  return {
    ok: true,
    value: {
      version: 1,
      placements,
    },
  };
}
