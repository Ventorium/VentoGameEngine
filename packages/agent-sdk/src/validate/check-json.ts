/**
 * 检查项 2 / 3：所有 JSON 符合 Schema（含 version 迁移检查）+ JSON 规范化。
 *
 * - Schema 校验用 `SchemaRegistry` + `specs/`（复用 `validateProjectJson`，Schema 自身损坏 → `INTERNAL_ERROR`）；
 * - 未知 / 过高的 `version` → `VERSION_MISMATCH` + 迁移提示；
 * - 规范化用 `isCanonical`（与 `vento fmt` 同一个序列化器），不规范化 → 错误 + `vento fmt` 提示；
 * - `services/*.json` 目前没有 Schema：**显式跳过**（`services-schema`），但仍做严格解析与规范化检查。
 */

import { isCanonical } from '../json/canonical';
import { SUPPORTED_VENTO_VERSIONS } from '../project/load';
import {
  canonicalOptionsOf,
  schemaRootOf,
  supportedVersionOf,
  validateProjectJson,
} from '../project/schema-utils';

import type { ValidationContext } from './context';
import type { SnapshotFile } from './snapshot';

const SERVICES_SCHEMA_REASON =
  'specs/ 目前没有 services Schema（商业化配置后置，ADR-0013）；services 文件只做严格解析与规范化检查';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function checkVersion(context: ValidationContext, file: SnapshotFile): void {
  if (!isPlainObject(file.data)) {
    return;
  }
  const { issues } = context;

  if (file.kind === 'project') {
    const vento = file.data['vento'];
    const supported = context.options.supportedVentoVersions ?? SUPPORTED_VENTO_VERSIONS;
    if (typeof vento === 'string' && !supported.includes(vento)) {
      issues.error('json-schema', 'VERSION_MISMATCH', `不支持的项目清单版本 "vento": "${vento}"`, {
        path: file.path,
        pointer: '/vento',
        hint: `受支持的版本：${supported.join(' / ')}；请按 docs/architecture/09-project-structure.md §3 迁移后再校验`,
      });
    }
    return;
  }

  if (file.schemaId === undefined || context.registry === undefined) {
    return;
  }
  const supportedVersion = supportedVersionOf(context.registry, file.schemaId);
  const version = file.data['version'];
  if (supportedVersion !== undefined && typeof version === 'number' && version > supportedVersion) {
    issues.error(
      'json-schema',
      'VERSION_MISMATCH',
      `文件格式版本 ${version} 高于 Schema ${file.schemaId} 支持的版本 ${supportedVersion}`,
      {
        path: file.path,
        pointer: '/version',
        hint: `需要迁移到 version ${supportedVersion}（ADR-0005 §4：Schema 变更必须升版本号并提供 Migration）`,
      },
    );
  }
}

export function checkJsonSchema(context: ValidationContext): void {
  const { snapshot, registry, issues } = context;

  if (registry === undefined) {
    context.skip('json-schema', 'Schema 注册表不可用（specs/ 加载失败），未做任何 Schema 校验');
    context.skip('json-canonical', 'Schema 注册表不可用，key 顺序无法确定，未做规范化检查');
    return;
  }

  for (const file of snapshot.files) {
    if (!file.parsed) {
      continue;
    }
    if (file.schemaId === undefined) {
      if (file.kind === 'service') {
        context.skip('services-schema', SERVICES_SCHEMA_REASON);
      }
    } else if (!registry.has(file.schemaId)) {
      issues.error('json-schema', 'INTERNAL_ERROR', `未注册的 Schema "${file.schemaId}"`, {
        path: file.path,
        hint: `specs/ 缺少该 Schema；已注册：${registry.listIds().join(' ') || '(空)'}`,
      });
    } else {
      for (const error of validateProjectJson(registry, file.schemaId, file.data, file.path)) {
        issues.fromProjectError('json-schema', 'error', error);
      }
    }
    checkVersion(context, file);
  }
}

export function checkJsonCanonical(context: ValidationContext): void {
  const { snapshot, registry, issues } = context;
  if (registry === undefined) {
    return;
  }

  for (const file of snapshot.files) {
    if (!file.parsed) {
      continue;
    }
    const schemaId = file.schemaId !== undefined && registry.has(file.schemaId) ? file.schemaId : undefined;
    const canonical = isCanonical(file.text, schemaRootOf(registry, schemaId), canonicalOptionsOf(registry, schemaId));
    if (!canonical) {
      issues.error('json-canonical', 'VALIDATION_FAILED', `${file.path} 不是规范化 JSON`, {
        path: file.path,
        hint: '运行 `vento fmt`（或 project.format）规范化；key 顺序取 Schema properties 声明顺序、2 空格缩进、LF、末尾单个换行（09 §5、ADR-0014 §2）',
      });
    }
  }
}
