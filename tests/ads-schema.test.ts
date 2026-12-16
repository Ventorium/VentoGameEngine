/**
 * P4 垂直切片：广告点位数据化声明 Schema（`specs/ads.schema.json`）与 Project / Validator 接线。
 *
 * 覆盖：
 * - Schema 结构正反例（类型、id pattern、trigger、reward.grant 判别、frequencyCap 非负整数、未知字段）；
 * - 跨字段规则（重复 id、rewarded 必填 reward、非 rewarded 禁止 reward、frequencyCap 至少一个字段）；
 * - `parseAdsConfig` / `validateAdsConfig` 严格解析、错误码 / pointer / hint、版本检查；
 * - Validator：`services/ads.json` 真实校验（不再跳过）、其余 services 文件仍显式跳过、规范化检查；
 * - Project：`open` / `inspect` / `getSchema('ads')` / `format` 与 ads 数据一致；
 * - 与 `@ventogame/platform-services` 的 `AdPlacementDeclaration` 结构兼容。
 */

import { describe, expect, test } from 'bun:test';
import { fileURLToPath } from 'node:url';

import {
  ADS_SCHEMA_ID,
  SERVICES_ADS_PATH,
  parseAdsConfig,
  validateAdsConfig,
  type AdsConfig,
} from '../packages/agent-sdk/src/ads';
import { canonicalStringify, isCanonical } from '../packages/agent-sdk/src/json';
import { MemoryProjectFs, Project } from '../packages/agent-sdk/src/project';
import { canonicalOptionsOf, schemaRootOf } from '../packages/agent-sdk/src/project/schema-utils';
import { SchemaRegistry } from '../packages/agent-sdk/src/schema';
import {
  ALWAYS_SKIPPED_CHECKS,
  CHECKS,
  validateProject,
  type ValidationIssue,
  type ValidationResult,
} from '../packages/agent-sdk/src/validate';
import type { ProjectError } from '../packages/agent-sdk/src/project/errors';
import type { VentoAds } from '../packages/agent-sdk/src/generated/ads';
import type {
  AdPlacementDeclaration as PlatformAdPlacementDeclaration,
  AdsService,
} from '../packages/platform-services/src/index';

const SPECS_DIR = fileURLToPath(new URL('../specs/', import.meta.url));

let cachedRegistry: SchemaRegistry | undefined;

async function registry(): Promise<SchemaRegistry> {
  cachedRegistry ??= await SchemaRegistry.load(SPECS_DIR);
  return cachedRegistry;
}

/** 有效声明样例：覆盖三种类型、两种奖励策略、可选频次上限。 */
function validConfig(): AdsConfig {
  return {
    version: 1,
    placements: [
      {
        id: 'battle.revive',
        type: 'rewarded',
        trigger: '战斗失败后复活一次',
        reward: { kind: 'revive', grant: { policy: 'client-acknowledged' } },
        frequencyCap: { maxPerSession: 2, minIntervalMs: 30_000, maxPerDay: 10 },
      },
      {
        id: 'shop-bonus',
        type: 'rewarded',
        trigger: '商店领取额外奖励',
        reward: { kind: 'gold-pack', grant: { policy: 'server-verification-required' } },
      },
      {
        id: 'stage-clear-interstitial',
        type: 'interstitial',
        trigger: '关卡结算后',
        frequencyCap: { maxPerDay: 5 },
      },
      {
        id: 'lobby-banner',
        type: 'banner',
        trigger: '大厅底部常驻',
      },
    ],
  };
}

function adsJson(config: unknown = validConfig()): string {
  return JSON.stringify(config, null, 2) + '\n';
}

function writeCanonical(
  fs: MemoryProjectFs,
  reg: SchemaRegistry,
  path: string,
  value: unknown,
  schemaId: string | undefined,
): void {
  fs.seed(path, canonicalStringify(value, schemaRootOf(reg, schemaId), canonicalOptionsOf(reg, schemaId)));
}

async function baseProject(): Promise<MemoryProjectFs> {
  const fs = new MemoryProjectFs();
  const result = await Project.init(fs, { id: 'demo', name: 'Demo' });
  if (!result.ok) {
    throw new Error(`init failed: ${JSON.stringify(result.errors)}`);
  }
  return fs;
}

async function runValidate(fs: MemoryProjectFs): Promise<ValidationResult> {
  return validateProject(fs, { registry: await registry(), componentCatalog: undefined });
}

function findError(errors: readonly ProjectError[], code: string, pointer?: string): ProjectError | undefined {
  return errors.find((error) => error.code === code && (pointer === undefined || error.pointer === pointer));
}

function findIssue(
  result: ValidationResult,
  code: string,
  pointer?: string,
  path: string = SERVICES_ADS_PATH,
): ValidationIssue | undefined {
  return [...result.errors, ...result.warnings].find(
    (issue) =>
      issue.path === path && issue.code === code && (pointer === undefined || issue.pointer === pointer),
  );
}

/** 静态断言：agent-sdk 声明的点位结构兼容 platform-services 的 `AdPlacementDeclaration`。 */
function toPlatformPlacements(config: AdsConfig): readonly PlatformAdPlacementDeclaration[] {
  return config.placements;
}

/** 静态断言：service 可以读取 agent-sdk 解析结果且只读 usage 兼容。 */
function acceptsServicePlacements(service: AdsService, config: AdsConfig): number {
  return service.listPlacements().length + config.placements.length;
}

describe('specs/ads.schema.json 与生成类型', () => {
  test('Schema 已注册、可编译，且生成的根类型是 VentoAds', async () => {
    const reg = await registry();
    expect(reg.has(ADS_SCHEMA_ID)).toBe(true);
    const document = reg.getDocument(ADS_SCHEMA_ID) as { title?: string; version?: number };
    expect(document.title).toBe('VentoAds');
    expect(document.version).toBe(1);
    expect(reg.get(ADS_SCHEMA_ID).validate(validConfig())).toEqual([]);
  });

  test('Schema 拒绝结构违规（未知类型 / 空 id / bad pattern / 未知字段 / reward 形状 / frequencyCap）', async () => {
    const schema = (await registry()).get(ADS_SCHEMA_ID);
    const base = {
      version: 1,
      placements: [
        {
          id: 'p1',
          type: 'rewarded',
          trigger: 'x',
          reward: { kind: 'k', grant: { policy: 'client-acknowledged' } },
        },
      ],
    };
    const pointersOf = (value: unknown): string[] => schema.validate(value).map((issue) => issue.path);

    expect(pointersOf({ ...base, version: '1' })).toContain('/version');
    expect(pointersOf({ ...base, extra: true })).toContain('/extra');
    expect(pointersOf({ ...base, placements: 'nope' })).toContain('/placements');

    const withPlacement = (patch: Record<string, unknown>) => ({
      version: 1,
      placements: [{ ...base.placements[0], ...patch }],
    });
    expect(pointersOf(withPlacement({ type: 'video' }))).toContain('/placements/0/type');
    expect(pointersOf(withPlacement({ id: '' }))).toContain('/placements/0/id');
    expect(pointersOf(withPlacement({ id: 'Bad.Id' }))).toContain('/placements/0/id');
    expect(pointersOf(withPlacement({ id: '1st' }))).toContain('/placements/0/id');
    expect(pointersOf(withPlacement({ id: 'ok-id.v2_beta' }))).toEqual([]);
    expect(pointersOf(withPlacement({ trigger: '' }))).toContain('/placements/0/trigger');
    expect(pointersOf(withPlacement({ surprise: 1 }))).toContain('/placements/0/surprise');

    expect(pointersOf(withPlacement({ reward: { kind: '', grant: { policy: 'client-acknowledged' } } }))).toContain(
      '/placements/0/reward/kind',
    );
    expect(pointersOf(withPlacement({ reward: { kind: 'k', grant: { policy: 'nope' } } }))).toEqual(
      expect.arrayContaining(['/placements/0/reward/grant']),
    );
    expect(pointersOf(withPlacement({ reward: { kind: 'k', grant: { policy: 'client-acknowledged', x: 1 } } }))).toContain(
      '/placements/0/reward/grant',
    );

    expect(pointersOf(withPlacement({ frequencyCap: { maxPerSession: -1 } }))).toContain(
      '/placements/0/frequencyCap/maxPerSession',
    );
    expect(pointersOf(withPlacement({ frequencyCap: { minIntervalMs: 1.5 } }))).toContain(
      '/placements/0/frequencyCap/minIntervalMs',
    );
    expect(pointersOf(withPlacement({ frequencyCap: { maxPerDay: 0 } }))).toEqual([]);
    expect(pointersOf(withPlacement({ frequencyCap: { nope: 1 } }))).toContain('/placements/0/frequencyCap/nope');
  });

  test('生成的 VentoAds 类型可直接标注 services/ads.json 数据', () => {
    const value: VentoAds = { ...validConfig(), placements: [...validConfig().placements] };
    expect(value.placements[0]?.reward?.grant.policy).toBe('client-acknowledged');
    expect(value.placements[1]?.reward?.grant.policy).toBe('server-verification-required');
  });
});

describe('validateAdsConfig / parseAdsConfig：跨字段规则与严格解析', () => {
  test('有效配置解析通过，并与 platform-services 的 AdPlacementDeclaration 结构兼容', async () => {
    const reg = await registry();
    const parsed = parseAdsConfig(reg, adsJson());
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      throw new Error(JSON.stringify(parsed.errors));
    }
    expect(parsed.value).toEqual(validConfig());
    const asPlatform: readonly PlatformAdPlacementDeclaration[] = toPlatformPlacements(parsed.value);
    expect(asPlatform).toHaveLength(4);
    // 仅用于静态类型检查（不在运行时调用真实渠道实现）。
    const lengthOf = (service: AdsService): number => acceptsServicePlacements(service, parsed.value) - 4;
    expect(typeof lengthOf).toBe('function');
  });

  test('重复 id → ID_CONFLICT，pointer 指向第二次声明', async () => {
    const reg = await registry();
    const config = {
      version: 1,
      placements: [
        { id: 'dup', type: 'interstitial', trigger: 'a' },
        { id: 'dup', type: 'banner', trigger: 'b' },
      ],
    };
    const errors = validateAdsConfig(reg, config);
    const conflict = findError(errors, 'ID_CONFLICT', '/placements/1/id');
    expect(conflict).toBeDefined();
    expect(conflict?.message).toContain('/placements/0');
    expect(conflict?.path).toBe(SERVICES_ADS_PATH);
    expect(conflict?.hint).toBeDefined();

    const parsed = parseAdsConfig(reg, JSON.stringify(config));
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(findError(parsed.errors, 'ID_CONFLICT', '/placements/1/id')).toBeDefined();
    }
  });

  test('rewarded 必须声明 reward；interstitial / banner 不得声明 reward', async () => {
    const reg = await registry();
    const missing = validateAdsConfig(reg, {
      version: 1,
      placements: [{ id: 'revive', type: 'rewarded', trigger: '失败后' }],
    });
    const missingIssue = findError(missing, 'SCHEMA_VIOLATION', '/placements/0/reward');
    expect(missingIssue?.message).toContain('rewarded');

    for (const type of ['interstitial', 'banner'] as const) {
      const errors = validateAdsConfig(reg, {
        version: 1,
        placements: [
          {
            id: 'ad-slot',
            type,
            trigger: 't',
            reward: { kind: 'k', grant: { policy: 'client-acknowledged' } },
          },
        ],
      });
      const issue = findError(errors, 'SCHEMA_VIOLATION', '/placements/0/reward');
      expect(issue?.message).toContain(type);
      expect(issue?.message).toContain('reward');
    }
  });

  test('frequencyCap 空对象 → SCHEMA_VIOLATION；至少声明一个字段', async () => {
    const reg = await registry();
    const errors = validateAdsConfig(reg, {
      version: 1,
      placements: [{ id: 'p', type: 'interstitial', trigger: 't', frequencyCap: {} }],
    });
    const issue = findError(errors, 'SCHEMA_VIOLATION', '/placements/0/frequencyCap');
    expect(issue?.message).toContain('至少');
  });

  test('版本过高 → VERSION_MISMATCH；版本类型 / 范围错误 → SCHEMA_VIOLATION', async () => {
    const reg = await registry();
    const future = validateAdsConfig(reg, { ...validConfig(), version: 2 });
    const mismatch = findError(future, 'VERSION_MISMATCH', '/version');
    expect(mismatch?.message).toContain('2');
    expect(mismatch?.hint).toContain('迁移');
    // 只报一次（validateAdsConfig 自己负责版本检查，不会与通用分支重复）
    expect(future.filter((error) => error.code === 'VERSION_MISMATCH')).toHaveLength(1);

    const zero = validateAdsConfig(reg, { ...validConfig(), version: 0 });
    expect(findError(zero, 'SCHEMA_VIOLATION', '/version')).toBeDefined();
    const stringVersion = validateAdsConfig(reg, { ...validConfig(), version: '1' });
    expect(findError(stringVersion, 'SCHEMA_VIOLATION', '/version')).toBeDefined();
  });

  test('Bad JSON / 重复 key → 严格解析错误（带行列号），不抛异常', async () => {
    const reg = await registry();
    const bad = parseAdsConfig(reg, '{ "version": 1, ');
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.errors[0]?.code).toBe('SCHEMA_VIOLATION');
      expect(bad.errors[0]?.message).toContain('JSON 无法解析');
      expect(bad.errors[0]?.path).toBe(SERVICES_ADS_PATH);
    }

    const duplicateKey = parseAdsConfig(reg, '{\n  "version": 1,\n  "version": 1,\n  "placements": []\n}\n');
    expect(duplicateKey.ok).toBe(false);
    if (!duplicateKey.ok) {
      expect(duplicateKey.errors[0]?.code).toBe('SCHEMA_VIOLATION');
      expect(duplicateKey.errors[0]?.message).toContain('duplicate object key');
      expect(duplicateKey.errors[0]?.hint).toContain('重复 key');
    }
  });

  test('解析结果不受后续外部数据修改影响（parse 返回新对象）', async () => {
    const reg = await registry();
    const text = adsJson();
    const first = parseAdsConfig(reg, text);
    const second = parseAdsConfig(reg, text);
    expect(first.ok && second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(first.value).not.toBe(second.value);
      expect(first.value.placements).not.toBe(second.value.placements);
    }
  });
});

describe('Validator 接线：services/ads.json 真实校验', () => {
  test('有效 ads.json 通过校验，且 services-schema 不再跳过', async () => {
    const fs = await baseProject();
    const reg = await registry();
    writeCanonical(fs, reg, SERVICES_ADS_PATH, validConfig(), ADS_SCHEMA_ID);

    const result = await runValidate(fs);
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.skipped.map((item) => item.check)).not.toContain('services-schema');
    expect(result.stats.filesScanned).toBeGreaterThan(2);
  });

  test('Schema + 跨字段违规全部收集（path / pointer / code 可定位）', async () => {
    const fs = await baseProject();
    const reg = await registry();
    const broken = {
      version: 1,
      placements: [
        { id: 'dup', type: 'rewarded', trigger: 't' },
        { id: 'dup', type: 'interstitial', trigger: 't', reward: { kind: 'k', grant: { policy: 'client-acknowledged' } } },
        { id: 'Bad.Id', type: 'video', trigger: '' },
        { id: 'cap', type: 'banner', trigger: 't', frequencyCap: { maxPerDay: -1 } },
      ],
    };
    writeCanonical(fs, reg, SERVICES_ADS_PATH, broken, ADS_SCHEMA_ID);

    const result = await runValidate(fs);
    expect(result.ok).toBe(false);
    expect(result.skipped.map((item) => item.check)).not.toContain('services-schema');

    expect(findIssue(result, 'ID_CONFLICT', '/placements/1/id')?.message).toContain('dup');
    expect(findIssue(result, 'SCHEMA_VIOLATION', '/placements/0/reward')).toBeDefined();
    expect(findIssue(result, 'SCHEMA_VIOLATION', '/placements/1/reward')).toBeDefined();
    expect(findIssue(result, 'SCHEMA_VIOLATION', '/placements/2/type')).toBeDefined();
    expect(findIssue(result, 'SCHEMA_VIOLATION', '/placements/2/id')).toBeDefined();
    expect(findIssue(result, 'SCHEMA_VIOLATION', '/placements/2/trigger')).toBeDefined();
    expect(findIssue(result, 'SCHEMA_VIOLATION', '/placements/3/frequencyCap/maxPerDay')).toBeDefined();
  });

  test('bad JSON → json-schema 错误（带行列号），不中断其它检查', async () => {
    const fs = await baseProject();
    fs.seed(SERVICES_ADS_PATH, '{ "version": 1, ');
    const result = await runValidate(fs);
    const issue = result.errors.find((item) => item.path === SERVICES_ADS_PATH && item.code === 'SCHEMA_VIOLATION');
    expect(issue?.check).toBe('json-schema');
    expect(issue?.message).toContain('1:');
  });

  test('过高版本只报一次 VERSION_MISMATCH', async () => {
    const fs = await baseProject();
    const reg = await registry();
    writeCanonical(fs, reg, SERVICES_ADS_PATH, { ...validConfig(), version: 2 }, undefined);

    const result = await runValidate(fs);
    const versions = result.errors.filter((issue) => issue.code === 'VERSION_MISMATCH');
    expect(versions).toHaveLength(1);
    expect(versions[0]?.pointer).toBe('/version');
    expect(versions[0]?.hint).toContain('迁移');
  });

  test('非规范化 ads.json → json-canonical 错误；format 按 Schema 声明顺序规范化', async () => {
    const fs = await baseProject();
    // 非 canonical：缩进 4 空格、字段逆序。
    fs.seed(
      SERVICES_ADS_PATH,
      JSON.stringify(
        {
          version: 1,
          placements: [
            {
              frequencyCap: { maxPerDay: 1 },
              trigger: 't',
              type: 'rewarded',
              reward: { grant: { policy: 'client-acknowledged' }, kind: 'k' },
              id: 'revive',
            },
          ],
        },
        null,
        4,
      ) + '\n',
    );
    const result = await runValidate(fs);
    const canonicalIssue = result.errors.find((item) => item.check === 'json-canonical' && item.path === SERVICES_ADS_PATH);
    expect(canonicalIssue?.code).toBe('VALIDATION_FAILED');
    expect(canonicalIssue?.hint).toContain('vento fmt');
  });

  test('其余 services/*.json 仍条件跳过 services-schema（原因精确提到 ads.json）', async () => {
    const fs = await baseProject();
    const reg = await registry();
    writeCanonical(fs, reg, SERVICES_ADS_PATH, validConfig(), ADS_SCHEMA_ID);
    writeCanonical(fs, reg, 'services/update.json', { version: 1 }, undefined);

    const result = await runValidate(fs);
    const skipped = result.skipped.find((item) => item.check === 'services-schema');
    expect(skipped).toBeDefined();
    expect(skipped?.reason).toContain('ads.json');
    expect(skipped?.reason).toContain('update');
    expect(result.errors).toEqual([]);
  });

  test('没有任何 services 文件时 services-schema 条件跳过（明确说明未验证）', async () => {
    const fs = await baseProject();
    const result = await runValidate(fs);
    const skipped = result.skipped.find((item) => item.check === 'services-schema');
    expect(skipped).toBeDefined();
    expect(skipped?.reason).toContain('services/ads.json');
    expect(result.errors).toEqual([]);
  });

  test('CHECKS 表：services-schema 已实现；services-availability / ad-placement-refs 仍显式跳过且原因已更新', () => {
    const servicesSchema = CHECKS.find((item) => item.id === 'services-schema');
    expect(servicesSchema?.status).toBe('implemented');
    expect(servicesSchema?.reason).toBeUndefined();
    expect(ALWAYS_SKIPPED_CHECKS.map((item) => item.id)).not.toContain('services-schema');

    const availability = CHECKS.find((item) => item.id === 'services-availability');
    expect(availability?.status).toBe('skipped');
    expect(availability?.reason).toContain('Capability');

    const placementRefs = CHECKS.find((item) => item.id === 'ad-placement-refs');
    expect(placementRefs?.status).toBe('skipped');
    expect(placementRefs?.reason).toContain('ads.schema.json');
    expect(placementRefs?.reason).not.toContain('没有点位声明可校验');
  });
});

describe('Project 接线：open / inspect / getSchema / format', () => {
  test('有效 ads.json：Project.open 成功，inspect 暴露 kind=ads + schemaId，getSchema("ads") 可用', async () => {
    const fs = await baseProject();
    const reg = await registry();
    const text = canonicalStringify(validConfig(), schemaRootOf(reg, ADS_SCHEMA_ID), canonicalOptionsOf(reg, ADS_SCHEMA_ID));
    fs.seed(SERVICES_ADS_PATH, text);

    expect(isCanonical(text, schemaRootOf(reg, ADS_SCHEMA_ID), canonicalOptionsOf(reg, ADS_SCHEMA_ID))).toBe(true);
    // 规范化 key 顺序：version 在 placements 前；placement 内 id → type → trigger → reward → frequencyCap。
    expect(text.indexOf('"version"')).toBeLessThan(text.indexOf('"placements"'));
    const firstPlacement = text.slice(text.indexOf('{', text.indexOf('"placements"')));
    expect(firstPlacement.indexOf('"id"')).toBeLessThan(firstPlacement.indexOf('"type"'));
    expect(firstPlacement.indexOf('"type"')).toBeLessThan(firstPlacement.indexOf('"trigger"'));
    expect(firstPlacement.indexOf('"trigger"')).toBeLessThan(firstPlacement.indexOf('"reward"'));
    expect(firstPlacement.indexOf('"reward"')).toBeLessThan(firstPlacement.indexOf('"frequencyCap"'));
    expect(firstPlacement.indexOf('"kind"')).toBeLessThan(firstPlacement.indexOf('"grant"'));

    const opened = await Project.open(fs, { registry: reg });
    expect(opened.ok).toBe(true);
    if (!opened.ok) {
      return;
    }
    const summary = await opened.project.inspect();
    const adsFile = summary.dataFiles.find((file) => file.path === SERVICES_ADS_PATH);
    expect(adsFile).toEqual({
      path: SERVICES_ADS_PATH,
      kind: 'ads',
      schemaId: ADS_SCHEMA_ID,
      canonical: true,
    });
    const schema = await opened.project.getSchema('ads');
    expect(schema.ok).toBe(true);
    if (schema.ok) {
      expect(schema.schemaId).toBe(ADS_SCHEMA_ID);
    }
  });

  test('无效 ads.json（重复 id + rewarded 无 reward）→ Project.open 返回结构化错误', async () => {
    const fs = await baseProject();
    const reg = await registry();
    const invalid = {
      version: 1,
      placements: [
        { id: 'dup', type: 'rewarded', trigger: 't' },
        { id: 'dup', type: 'banner', trigger: 't' },
      ],
    };
    writeCanonical(fs, reg, SERVICES_ADS_PATH, invalid, undefined);

    const opened = await Project.open(fs, { registry: reg });
    expect(opened.ok).toBe(false);
    if (opened.ok) {
      return;
    }
    expect(findError(opened.errors, 'ID_CONFLICT', '/placements/1/id')).toBeDefined();
    expect(findError(opened.errors, 'SCHEMA_VIOLATION', '/placements/0/reward')).toBeDefined();
  });

  test('format 用 ads Schema 的 properties 顺序重写 ads.json', async () => {
    const fs = await baseProject();
    const reg = await registry();
    fs.seed(
      SERVICES_ADS_PATH,
      JSON.stringify(
        {
          placements: [
            {
              frequencyCap: { maxPerDay: 1 },
              trigger: 't',
              type: 'rewarded',
              reward: { grant: { policy: 'client-acknowledged' }, kind: 'k' },
              id: 'revive',
            },
          ],
          version: 1,
        },
        null,
        4,
      ) + '\n',
    );

    const opened = await Project.open(fs, { registry: reg });
    expect(opened.ok).toBe(true);
    if (!opened.ok) {
      return;
    }
    const formatted = await opened.project.format();
    expect(formatted.ok).toBe(true);
    if (!formatted.ok) {
      return;
    }
    const text = fs.snapshot()[SERVICES_ADS_PATH] ?? '';
    expect(
      isCanonical(text, schemaRootOf(reg, ADS_SCHEMA_ID), canonicalOptionsOf(reg, ADS_SCHEMA_ID)),
    ).toBe(true);
    expect(text).toContain('"version": 1');
    expect(text.indexOf('"version"')).toBeLessThan(text.indexOf('"placements"'));
  });
});
