/**
 * 项目布局约定（`docs/architecture/09-project-structure.md` §2、ADR-0010 §1）。
 *
 * 目录名与层级是**约定，不是建议**：`init` 必须生成全部强制目录，
 * `load` / `format` / `fixRefs` 必须按同一套规则发现文件。
 */

import { ADS_SCHEMA_ID, SERVICES_ADS_PATH } from '../ads/config';

/** 项目清单路径。 */
export const PROJECT_MANIFEST_PATH = 'vento.project.json';

/** UID 映射表路径（纳入版本管理）。 */
export const UID_TABLE_PATH = '.vento/uids.json';

/** 操作日志索引路径（**不纳入版本管理**，见 `.vento/.gitignore`）。 */
export const OPERATION_LOG_PATH = '.vento/oplog.json';

/** 操作快照目录（**不纳入版本管理**）。 */
export const OPERATION_SNAPSHOT_DIRECTORY = '.vento/oplog';

/** 事务临时文件后缀标记（任何发现逻辑都必须忽略它）。 */
export const TEMP_FILE_MARKER = '.vento-tmp-';

/** 强制目录（`init` 生成、`validate` 校验）。 */
export const REQUIRED_DIRECTORIES: readonly string[] = [
  'scenes',
  'scripts/components',
  'scripts/systems',
  'scripts/data',
  'assets/src',
  'assets/shaders',
  'assets/imported',
  'resources',
  'env',
  'bundles',
  'services',
  '.vento',
  'tests',
  'builds',
];

/** 承载规范化 JSON 数据文件的目录（加载时按此发现）。 */
export const DATA_DIRECTORIES: readonly string[] = ['scenes', 'resources', 'env', 'bundles', 'services'];

/** `inspect` 的文件清单分组（稳定顺序）。 */
export const SUMMARY_FILE_GROUPS: readonly { readonly key: string; readonly directory: string }[] = [
  { key: 'scenes', directory: 'scenes' },
  { key: 'scripts', directory: 'scripts' },
  { key: 'assets', directory: 'assets' },
  { key: 'resources', directory: 'resources' },
  { key: 'env', directory: 'env' },
  { key: 'bundles', directory: 'bundles' },
  { key: 'services', directory: 'services' },
  { key: 'tests', directory: 'tests' },
];

export type ProjectFileKind = 'project' | 'uids' | 'scene' | 'resource' | 'env' | 'bundle' | 'ads' | 'service';

export interface ProjectFileClassification {
  readonly kind: ProjectFileKind;
  /**
   * 对应的 `specs/` Schema id。
   *
   * `services/ads.json` 已接入 `ads.schema.json`（P4）；其余 `services/*.json`
   * （update / account / compliance / gameplay 等）目前**没有 Schema**（商业化配置后置，ADR-0013），
   * 返回 kind `'service'` 且 `schemaId` 为 `undefined`。
   */
  readonly schemaId: string | undefined;
}

/**
 * kind → Schema id。
 *
 * `service` 目前为 `undefined`：只有 `services/ads.json` 有 Schema，而它按路径单独归类为 `ads`。
 */
export const SCHEMA_ID_BY_KIND: Readonly<Record<ProjectFileKind, string | undefined>> = {
  project: 'project.schema.json',
  uids: 'uids.schema.json',
  scene: 'scene.schema.json',
  resource: 'resource.schema.json',
  env: 'env.schema.json',
  bundle: 'bundle.schema.json',
  ads: ADS_SCHEMA_ID,
  service: undefined,
};

/**
 * 按路径判定文件类别；不是项目 JSON 数据文件时返回 `undefined`。
 *
 * 临时文件（`*.vento-tmp-*`）与操作日志永远不参与。
 */
export function classifyProjectFile(path: string): ProjectFileClassification | undefined {
  if (path.includes(TEMP_FILE_MARKER)) {
    return undefined;
  }
  if (path === PROJECT_MANIFEST_PATH) {
    return { kind: 'project', schemaId: SCHEMA_ID_BY_KIND.project };
  }
  if (path === UID_TABLE_PATH) {
    return { kind: 'uids', schemaId: SCHEMA_ID_BY_KIND.uids };
  }
  if (path === OPERATION_LOG_PATH || path.startsWith(`${OPERATION_SNAPSHOT_DIRECTORY}/`)) {
    return undefined;
  }
  if (path.startsWith('scenes/') && path.endsWith('.scene.json')) {
    return { kind: 'scene', schemaId: SCHEMA_ID_BY_KIND.scene };
  }
  if (path.startsWith('resources/') && path.endsWith('.res.json')) {
    return { kind: 'resource', schemaId: SCHEMA_ID_BY_KIND.resource };
  }
  if (path.startsWith('env/') && path.endsWith('.env.json')) {
    return { kind: 'env', schemaId: SCHEMA_ID_BY_KIND.env };
  }
  if (path.startsWith('bundles/') && path.endsWith('.bundle.json')) {
    return { kind: 'bundle', schemaId: SCHEMA_ID_BY_KIND.bundle };
  }
  if (path === SERVICES_ADS_PATH) {
    return { kind: 'ads', schemaId: SCHEMA_ID_BY_KIND.ads };
  }
  if (path.startsWith('services/') && path.endsWith('.json')) {
    return { kind: 'service', schemaId: SCHEMA_ID_BY_KIND.service };
  }
  return undefined;
}

/** 是否是项目 JSON 数据文件（含清单与 UID 表）。 */
export function isProjectJsonFile(path: string): boolean {
  return classifyProjectFile(path) !== undefined;
}
