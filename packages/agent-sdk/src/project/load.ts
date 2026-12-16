/**
 * 项目加载（`loadProject`）。
 *
 * 流程：读盘（`parseJsonStrict`）→ Schema 校验（`SchemaRegistry` + `specs/`）→ 版本检查。
 *
 * - **不做语义校验**（引用存在性、UID/path 一致性留给 Validator）。
 * - 区分「文件不存在」（可选目录缺失是合法的）与「读失败 / 解析失败」（错误）。
 * - 未知版本报 `VERSION_MISMATCH` 并给迁移提示。
 * - 收集**全部**错误后一次性返回，不做「遇到第一个就停」。
 */

import { fileURLToPath } from 'node:url';

import { ADS_SCHEMA_ID, validateAdsConfig } from '../ads/config';
import { SchemaRegistry } from '../schema/registry';
import { UidRegistry } from '../uid/registry';

import { projectError, type ProjectError } from './errors';
import type { ProjectFs } from './fs';
import {
  DATA_DIRECTORIES,
  PROJECT_MANIFEST_PATH,
  REQUIRED_DIRECTORIES,
  UID_TABLE_PATH,
  classifyProjectFile,
  type ProjectFileClassification,
} from './layout';
import type { ProjectFile, ProjectModel } from './model';
import { sortProjectPaths } from './paths';
import {
  canonicalOptionsOf,
  parseProjectJson,
  schemaRootOf,
  stringifyProjectJson,
  supportedVersionOf,
  validateProjectJson,
} from './schema-utils';
import { walkFiles } from './walk';

/** 默认 `specs/` 目录：仓库根的 `specs/`（相对本文件定位，可被 `specsDir` 覆盖）。 */
export const DEFAULT_SPECS_DIR = fileURLToPath(new URL('../../../../specs/', import.meta.url));

/** 本切片支持的项目清单格式版本（`vento` 字段）。 */
export const SUPPORTED_VENTO_VERSIONS: readonly string[] = ['0.1'];

export interface LoadProjectOptions {
  /** `specs/` 目录；缺省用仓库内 `specs/`。 */
  readonly specsDir?: string;
  /** 预先加载好的 Schema 注册表（测试 / MCP 沙箱可注入内存 Schema）。 */
  readonly registry?: SchemaRegistry;
  /** 支持的项目清单版本；缺省 `['0.1']`。 */
  readonly supportedVentoVersions?: readonly string[];
}

export type ProjectLoadResult =
  | { readonly ok: true; readonly model: ProjectModel }
  | { readonly ok: false; readonly errors: readonly ProjectError[] };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 解析 + 校验单个项目文件；失败时把错误追加进 `errors`。 */
function loadFile(
  registry: SchemaRegistry,
  path: string,
  text: string,
  classification: ProjectFileClassification,
  supportedVentoVersions: readonly string[],
  errors: ProjectError[],
): ProjectFile | undefined {
  const parsed = parseProjectJson(text, path);
  if (!parsed.ok) {
    errors.push(...parsed.errors);
    return undefined;
  }
  const value = parsed.value;

  if (classification.schemaId === ADS_SCHEMA_ID) {
    // 广告点位声明：Schema + 版本检查 + 跨字段规则（重复 id / reward 约束 / frequencyCap）。
    errors.push(...validateAdsConfig(registry, value, path));
  } else {
    if (classification.schemaId !== undefined) {
      const issues = validateProjectJson(registry, classification.schemaId, value, path);
      errors.push(...issues);
    }

    const versionError = checkVersion(registry, path, classification, value, supportedVentoVersions);
    if (versionError !== undefined) {
      errors.push(versionError);
    }
  }

  const serialized = stringifyProjectJson(registry, classification.schemaId, value, path);
  const canonical = serialized.ok && serialized.text === text;

  return {
    path,
    kind: classification.kind,
    schemaId: classification.schemaId,
    text,
    data: value,
    canonical,
  };
}

function checkVersion(
  registry: SchemaRegistry,
  path: string,
  classification: ProjectFileClassification,
  value: unknown,
  supportedVentoVersions: readonly string[],
): ProjectError | undefined {
  if (!isPlainObject(value)) {
    return undefined;
  }
  if (classification.kind === 'project') {
    const vento = value['vento'];
    if (typeof vento === 'string' && !supportedVentoVersions.includes(vento)) {
      return projectError('VERSION_MISMATCH', `不支持的项目清单版本 "vento": "${vento}"`, {
        path,
        pointer: '/vento',
        hint: `受支持的版本：${supportedVentoVersions.join(' / ')}；请按 docs/architecture/09-project-structure.md §3 迁移后再加载`,
      });
    }
    return undefined;
  }
  if (classification.schemaId === undefined) {
    return undefined;
  }
  const supported = supportedVersionOf(registry, classification.schemaId);
  const version = value['version'];
  if (supported !== undefined && typeof version === 'number' && version > supported) {
    return projectError(
      'VERSION_MISMATCH',
      `文件格式版本 ${version} 高于 Schema ${classification.schemaId} 支持的版本 ${supported}`,
      {
        path,
        pointer: '/version',
        hint: `需要迁移到 version ${supported}（ADR-0005 §4：Schema 变更必须升版本号并提供 Migration）`,
      },
    );
  }
  return undefined;
}

/** 加载项目：产出内存模型或结构化错误列表。 */
export async function loadProject(fs: ProjectFs, options: LoadProjectOptions = {}): Promise<ProjectLoadResult> {
  const registry = options.registry ?? (await SchemaRegistry.load(options.specsDir ?? DEFAULT_SPECS_DIR));
  const supportedVentoVersions = options.supportedVentoVersions ?? SUPPORTED_VENTO_VERSIONS;
  const errors: ProjectError[] = [];

  // ── 项目清单（必需） ──
  const manifestRead = await fs.readText(PROJECT_MANIFEST_PATH);
  if (!manifestRead.ok) {
    if (manifestRead.reason === 'NOT_FOUND') {
      return {
        ok: false,
        errors: [
          projectError('IO_ERROR', `缺少项目清单 ${PROJECT_MANIFEST_PATH}`, {
            path: PROJECT_MANIFEST_PATH,
            hint: '这不是 Vento 项目根目录；用 project.init（或 vento init）创建项目骨架',
          }),
        ],
      };
    }
    return {
      ok: false,
      errors: [projectError('IO_ERROR', `读取项目清单失败：${manifestRead.message}`, { path: PROJECT_MANIFEST_PATH })],
    };
  }
  const manifestClassification = classifyProjectFile(PROJECT_MANIFEST_PATH);
  if (manifestClassification === undefined) {
    return {
      ok: false,
      errors: [projectError('INTERNAL_ERROR', '项目清单路径未被布局规则识别', { path: PROJECT_MANIFEST_PATH })],
    };
  }
  const manifest = loadFile(
    registry,
    PROJECT_MANIFEST_PATH,
    manifestRead.text,
    manifestClassification,
    supportedVentoVersions,
    errors,
  );

  // ── UID 映射表（可选：缺失视为空表） ──
  let uidTable: ProjectFile | undefined;
  let uids = UidRegistry.empty();
  const uidRead = await fs.readText(UID_TABLE_PATH);
  if (uidRead.ok) {
    const uidClassification = classifyProjectFile(UID_TABLE_PATH);
    if (uidClassification !== undefined) {
      uidTable = loadFile(registry, UID_TABLE_PATH, uidRead.text, uidClassification, supportedVentoVersions, errors);
      if (uidTable !== undefined) {
        const built = UidRegistry.fromJson(uidRead.text);
        if (!built.ok) {
          for (const issue of built.errors) {
            const code =
              issue.code === 'UID_CONFLICT' || issue.code === 'PATH_CONFLICT' ? 'ID_CONFLICT' : 'SCHEMA_VIOLATION';
            errors.push(
              projectError(code, `UID 映射表不合法：${issue.message}`, {
                path: UID_TABLE_PATH,
                ...(issue.hint === undefined ? {} : { hint: issue.hint }),
              }),
            );
          }
        } else {
          uids = built.value;
        }
      }
    }
  } else if (uidRead.reason === 'IO_ERROR') {
    errors.push(projectError('IO_ERROR', `读取 UID 映射表失败：${uidRead.message}`, { path: UID_TABLE_PATH }));
  }

  // ── 按约定目录发现数据文件（目录缺失是合法的） ──
  const files = new Map<string, ProjectFile>();
  for (const directory of DATA_DIRECTORIES) {
    const walked = await walkFiles(fs, directory);
    if (!walked.ok) {
      errors.push(projectError('IO_ERROR', `遍历目录失败：${walked.message}`, { path: walked.path }));
      continue;
    }
    for (const path of walked.files) {
      const classification = classifyProjectFile(path);
      if (classification === undefined) {
        continue;
      }
      const read = await fs.readText(path);
      if (!read.ok) {
        if (read.reason === 'IO_ERROR') {
          errors.push(projectError('IO_ERROR', `读取文件失败：${read.message}`, { path }));
        }
        continue;
      }
      const file = loadFile(registry, path, read.text, classification, supportedVentoVersions, errors);
      if (file !== undefined) {
        files.set(path, file);
      }
    }
  }

  // ── 强制目录存在性（只记录，不报错：结构校验属于 Validator） ──
  const presentDirectories: string[] = [];
  const missingDirectories: string[] = [];
  for (const directory of REQUIRED_DIRECTORIES) {
    if (await fs.exists(directory)) {
      presentDirectories.push(directory);
    } else {
      missingDirectories.push(directory);
    }
  }

  if (errors.length > 0 || manifest === undefined) {
    if (errors.length === 0) {
      errors.push(projectError('INTERNAL_ERROR', '项目清单加载失败但未产生错误', { path: PROJECT_MANIFEST_PATH }));
    }
    return { ok: false, errors };
  }

  const sortedFiles = new Map<string, ProjectFile>();
  for (const path of sortProjectPaths([...files.keys()])) {
    const file = files.get(path);
    if (file !== undefined) {
      sortedFiles.set(path, file);
    }
  }

  return {
    ok: true,
    model: {
      manifest,
      uidTable,
      uids,
      files: sortedFiles,
      presentDirectories: sortProjectPaths(presentDirectories),
      missingDirectories: sortProjectPaths(missingDirectories),
      registry,
    },
  };
}

/** 供 format / fixRefs 复用：canonical 选项与 Schema 根节点。 */
export function canonicalAccess(registry: SchemaRegistry, schemaId: string | undefined): {
  readonly schema: ReturnType<typeof schemaRootOf>;
  readonly options: ReturnType<typeof canonicalOptionsOf>;
} {
  return { schema: schemaRootOf(registry, schemaId), options: canonicalOptionsOf(registry, schemaId) };
}
