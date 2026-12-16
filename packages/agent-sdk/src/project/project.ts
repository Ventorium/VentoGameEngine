/**
 * `Project` —— Project API 内核（`docs/architecture/06-agent-api.md` §2）。
 *
 * 本切片（C1）只实现项目级操作：`init` / `inspect` / `getSchema` / `format` / `fixRefs` /
 * `rollback` / `beginTransaction`。场景、实体、组件的增删改与 Validator 属于切片 C3。
 *
 * 依赖方向：只依赖 `schema/`、`json/`、`uid/`（切片 A），**不依赖任何 Runtime 包**。
 */

import { formatJson } from '../json/canonical';
import { SchemaRegistry } from '../schema/registry';

import { projectError, type ProjectError } from './errors';
import type { ProjectFs } from './fs';
import {
  DATA_DIRECTORIES,
  OPERATION_LOG_PATH,
  PROJECT_MANIFEST_PATH,
  REQUIRED_DIRECTORIES,
  SUMMARY_FILE_GROUPS,
  UID_TABLE_PATH,
  classifyProjectFile,
  type ProjectFileKind,
} from './layout';
import { DEFAULT_SPECS_DIR, loadProject, SUPPORTED_VENTO_VERSIONS, type LoadProjectOptions } from './load';
import { initProject, type InitOptions } from './init';
import type { ProjectModel } from './model';
import {
  DEFAULT_OPERATION_LOG_LIMITS,
  parseOperationLog,
  parseOperationSnapshot,
  type OperationKind,
  type OperationLogLimits,
} from './oplog';
import { sortProjectPaths } from './paths';
import { collectReferences, setReferencePath } from './refs';
import { canonicalOptionsOf, parseIssuesToErrors, schemaRootOf } from './schema-utils';
import { Transaction, type OperationResult } from './transaction';
import { walkFiles } from './walk';

/** `getSchema` 支持的 kind。 */
export const SCHEMA_KINDS: readonly string[] = [
  'ads',
  'asset-ref',
  'bundle',
  'component-schema',
  'env',
  'project',
  'resource',
  'scene',
  'uids',
];

export type SchemaQueryResult =
  | { readonly ok: true; readonly schemaId: string; readonly document: unknown }
  | { readonly ok: false; readonly errors: readonly ProjectError[] };

export interface ProjectSummary {
  readonly manifest: {
    readonly path: string;
    readonly vento: string;
    readonly id: string;
    readonly name: string;
    readonly entry: { readonly uid: string; readonly path: string };
    readonly platforms: readonly string[];
    readonly services: readonly string[];
  };
  readonly entryScene: { readonly uid: string; readonly path: string; readonly exists: boolean };
  readonly files: {
    readonly scenes: readonly string[];
    readonly scripts: readonly string[];
    readonly assets: readonly string[];
    readonly resources: readonly string[];
    readonly env: readonly string[];
    readonly bundles: readonly string[];
    readonly services: readonly string[];
    readonly tests: readonly string[];
  };
  readonly dataFiles: readonly {
    readonly path: string;
    readonly kind: ProjectFileKind;
    readonly schemaId: string | undefined;
    readonly canonical: boolean;
  }[];
  readonly uidTable: { readonly path: string; readonly entries: number };
  readonly directories: {
    readonly required: readonly string[];
    readonly present: readonly string[];
    readonly missing: readonly string[];
  };
  readonly operationLog: { readonly path: string; readonly entries: number };
}

export interface ProjectOpenOptions extends LoadProjectOptions {
  /** 操作日志裁剪上限（缺省 32 条 / 8 MiB）。 */
  readonly operationLogLimits?: OperationLogLimits;
}

export type ProjectOpenResult =
  | { readonly ok: true; readonly project: Project }
  | { readonly ok: false; readonly errors: readonly ProjectError[] };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readString(source: Record<string, unknown>, key: string): string {
  const value = source[key];
  return typeof value === 'string' ? value : '';
}

function readStringArray(source: Record<string, unknown>, key: string): string[] {
  const value = source[key];
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item): item is string => typeof item === 'string').sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function withWarnings(result: OperationResult, extra: readonly ProjectError[]): OperationResult {
  if (!result.ok || extra.length === 0) {
    return result;
  }
  return { ...result, warnings: [...result.warnings, ...extra] };
}

export class Project {
  private model: ProjectModel;

  private constructor(
    private readonly fs: ProjectFs,
    private readonly registry: SchemaRegistry,
    private readonly supportedVentoVersions: readonly string[],
    private readonly operationLogLimits: OperationLogLimits,
    model: ProjectModel,
  ) {
    this.model = model;
  }

  /** 打开项目（读盘 + Schema 校验 + 版本检查）。 */
  static async open(fs: ProjectFs, options: ProjectOpenOptions = {}): Promise<ProjectOpenResult> {
    const registry = options.registry ?? (await SchemaRegistry.load(options.specsDir ?? DEFAULT_SPECS_DIR));
    const supportedVentoVersions = options.supportedVentoVersions ?? SUPPORTED_VENTO_VERSIONS;
    const loaded = await loadProject(fs, { registry, supportedVentoVersions });
    if (!loaded.ok) {
      return { ok: false, errors: loaded.errors };
    }
    return {
      ok: true,
      project: new Project(
        fs,
        registry,
        supportedVentoVersions,
        options.operationLogLimits ?? DEFAULT_OPERATION_LOG_LIMITS,
        loaded.model,
      ),
    };
  }

  /** 生成强制目录结构（静态：目标目录上还没有项目模型）。 */
  static async init(fs: ProjectFs, options: InitOptions): Promise<OperationResult> {
    return initProject(fs, options);
  }

  /** 当前内存模型。 */
  getModel(): ProjectModel {
    return this.model;
  }

  /** Schema 注册表。 */
  getSchemaRegistry(): SchemaRegistry {
    return this.registry;
  }

  /** 重新读盘刷新模型（成功操作后自动调用；失败时错误进 `warnings`）。 */
  async reload(): Promise<readonly ProjectError[]> {
    const loaded = await loadProject(this.fs, {
      registry: this.registry,
      supportedVentoVersions: this.supportedVentoVersions,
    });
    if (!loaded.ok) {
      return loaded.errors;
    }
    this.model = loaded.model;
    return [];
  }

  private async commitAndRefresh(transaction: Transaction): Promise<OperationResult> {
    const result = await transaction.commit();
    if (!result.ok) {
      return result;
    }
    return withWarnings(result, await this.reload());
  }

  /** 开启事务（写时复制；`commit()` 全部校验通过才落盘）。 */
  beginTransaction(kind: OperationKind = 'transaction', rollbackOf?: string): Transaction {
    return new Transaction({
      fs: this.fs,
      registry: this.registry,
      kind,
      limits: this.operationLogLimits,
      ...(rollbackOf === undefined ? {} : { rollbackOf }),
    });
  }

  /** 机器可读的项目摘要（JSON 可序列化、key 顺序稳定；不含文件内容）。 */
  async inspect(): Promise<ProjectSummary> {
    const model = this.model;
    const manifestData = isPlainObject(model.manifest.data) ? model.manifest.data : {};
    const entryRaw = isPlainObject(manifestData['entry']) ? manifestData['entry'] : {};
    const entryUid = readString(entryRaw, 'uid');
    const entryPath = readString(entryRaw, 'path');

    const groups: Record<string, readonly string[]> = {};
    for (const group of SUMMARY_FILE_GROUPS) {
      const walked = await walkFiles(this.fs, group.directory);
      groups[group.key] = walked.ok ? walked.files : [];
    }

    const logRead = await this.fs.readText(OPERATION_LOG_PATH);
    let logEntries = 0;
    if (logRead.ok) {
      const parsed = parseOperationLog(logRead.text);
      if (parsed.ok) {
        logEntries = parsed.document.entries.length;
      }
    }

    return {
      manifest: {
        path: PROJECT_MANIFEST_PATH,
        vento: readString(manifestData, 'vento'),
        id: readString(manifestData, 'id'),
        name: readString(manifestData, 'name'),
        entry: { uid: entryUid, path: entryPath },
        platforms: isPlainObject(manifestData['platforms'])
          ? Object.keys(manifestData['platforms']).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
          : [],
        services: readStringArray(manifestData, 'services'),
      },
      entryScene: { uid: entryUid, path: entryPath, exists: entryPath !== '' && (await this.fs.exists(entryPath)) },
      files: {
        scenes: groups['scenes'] ?? [],
        scripts: groups['scripts'] ?? [],
        assets: groups['assets'] ?? [],
        resources: groups['resources'] ?? [],
        env: groups['env'] ?? [],
        bundles: groups['bundles'] ?? [],
        services: groups['services'] ?? [],
        tests: groups['tests'] ?? [],
      },
      dataFiles: [...model.files.values()].map((file) => ({
        path: file.path,
        kind: file.kind,
        schemaId: file.schemaId,
        canonical: file.canonical,
      })),
      uidTable: { path: UID_TABLE_PATH, entries: model.uids.size },
      directories: {
        required: [...REQUIRED_DIRECTORIES],
        present: [...model.presentDirectories],
        missing: [...model.missingDirectories],
      },
      operationLog: { path: OPERATION_LOG_PATH, entries: logEntries },
    };
  }

  /**
   * 返回 JSON Schema。
   *
   * - `kind` 必须是 `SCHEMA_KINDS` 之一，否则 `VALIDATION_FAILED` 并列出可选值；
   * - `name` 用于内存注册的组件 Schema（`registry` 里的 `<name>.schema.json`）。
   */
  async getSchema(kind: string, name?: string): Promise<SchemaQueryResult> {
    if (!SCHEMA_KINDS.includes(kind)) {
      return {
        ok: false,
        errors: [
          projectError('VALIDATION_FAILED', `未知的 Schema kind "${kind}"`, {
            path: '',
            hint: `可选值：${SCHEMA_KINDS.join(' / ')}`,
          }),
        ],
      };
    }
    const schemaId = name === undefined ? `${kind}.schema.json` : `${name}.schema.json`;
    if (!this.registry.has(schemaId)) {
      return {
        ok: false,
        errors: [
          projectError('VALIDATION_FAILED', `未注册的 Schema "${schemaId}"`, {
            path: '',
            hint: `已注册：${this.registry.listIds().join(' ') || '(空)'}`,
          }),
        ],
      };
    }
    return { ok: true, schemaId, document: this.registry.getDocument(schemaId) };
  }

  /** 把全部项目 JSON 规范化为 canonical 形式（已是 canonical 的文件不写盘）。 */
  async format(): Promise<OperationResult> {
    const errors: ProjectError[] = [];
    const transaction = this.beginTransaction('format');

    const paths: string[] = [PROJECT_MANIFEST_PATH, UID_TABLE_PATH];
    for (const directory of DATA_DIRECTORIES) {
      const walked = await walkFiles(this.fs, directory);
      if (!walked.ok) {
        errors.push(projectError('IO_ERROR', `遍历目录失败：${walked.message}`, { path: walked.path }));
        continue;
      }
      paths.push(...walked.files);
    }

    for (const path of sortProjectPaths(paths)) {
      const classification = classifyProjectFile(path);
      if (classification === undefined) {
        continue;
      }
      const read = await this.fs.readText(path);
      if (!read.ok) {
        if (read.reason === 'IO_ERROR') {
          errors.push(projectError('IO_ERROR', `读取文件失败：${read.message}`, { path }));
        }
        continue;
      }
      const formatted = formatJson(
        read.text,
        schemaRootOf(this.registry, classification.schemaId),
        canonicalOptionsOf(this.registry, classification.schemaId),
      );
      if (!formatted.ok) {
        errors.push(...parseIssuesToErrors(path, formatted.errors));
        continue;
      }
      if (formatted.changed) {
        transaction.writeText(path, formatted.text);
      }
    }

    if (errors.length > 0) {
      transaction.abort();
      return { ok: false, errors };
    }
    return this.commitAndRefresh(transaction);
  }

  /**
   * 以 `uid` 为准修复所有引用里的 `path`。
   *
   * 无法修复的情况（uid 未登记 / 目标文件不存在 / 只写 path 不写 uid）**一律报错并列出清单，
   * 不做任何猜测**，且此时不产生任何磁盘写入。
   */
  async fixRefs(): Promise<OperationResult> {
    const model = this.model;
    const errors: ProjectError[] = [];
    const dirty = new Map<string, unknown>();

    const sources: { readonly path: string; readonly data: unknown }[] = [
      { path: model.manifest.path, data: model.manifest.data },
      ...[...model.files.values()].map((file) => ({ path: file.path, data: file.data })),
    ];

    for (const source of sources) {
      for (const site of collectReferences(source.path, source.data)) {
        if (site.uid === undefined) {
          errors.push(
            projectError('VALIDATION_FAILED', '资源引用只写了 path，没有写 uid', {
              path: site.file,
              pointer: site.pointer,
              hint: 'uid 是权威引用（09 §4/§12）；请补上 uid，或删除该引用',
            }),
          );
          continue;
        }
        const resolved = model.uids.resolveUid(site.uid);
        if (!resolved.ok) {
          errors.push(
            projectError('ASSET_NOT_FOUND', `引用了未登记的 uid "${site.uid}"`, {
              path: site.file,
              pointer: site.pointer,
              hint: `UID 表（${UID_TABLE_PATH}）里没有该 uid；fixRefs 不猜测路径，请先登记或删除引用`,
            }),
          );
          continue;
        }
        const target = resolved.value;
        if (!(await this.fs.exists(target))) {
          errors.push(
            projectError('ASSET_NOT_FOUND', `uid "${site.uid}" 指向的文件不存在：${target}`, {
              path: site.file,
              pointer: site.pointer,
              hint: '文件可能被删除或移到了 UID 表之外；fixRefs 不猜测路径，请恢复文件或更新 UID 表',
            }),
          );
          continue;
        }
        if (target === site.path) {
          continue;
        }
        const working = dirty.get(site.file) ?? structuredClone(source.data);
        if (!setReferencePath(working, site.pointer, target)) {
          errors.push(
            projectError('INTERNAL_ERROR', '无法定位引用节点（数据与扫描结果不一致）', {
              path: site.file,
              pointer: site.pointer,
            }),
          );
          continue;
        }
        dirty.set(site.file, working);
      }
    }

    if (errors.length > 0) {
      return { ok: false, errors };
    }

    const transaction = this.beginTransaction('fix-refs');
    for (const [path, data] of dirty) {
      transaction.writeJson(path, data);
    }
    return this.commitAndRefresh(transaction);
  }

  /** 按 `operationId` 回滚到该操作之前的状态；回滚本身也记为一次操作（可再回滚）。 */
  async rollback(operationId: string): Promise<OperationResult> {
    const logRead = await this.fs.readText(OPERATION_LOG_PATH);
    if (!logRead.ok) {
      if (logRead.reason === 'NOT_FOUND') {
        return {
          ok: false,
          errors: [
            projectError('VALIDATION_FAILED', `操作日志不存在，无法回滚 "${operationId}"`, {
              path: OPERATION_LOG_PATH,
              hint: '项目尚未产生任何写操作',
            }),
          ],
        };
      }
      return {
        ok: false,
        errors: [projectError('IO_ERROR', `读取操作日志失败：${logRead.message}`, { path: OPERATION_LOG_PATH })],
      };
    }
    const parsed = parseOperationLog(logRead.text);
    if (!parsed.ok) {
      return { ok: false, errors: parsed.errors };
    }
    const entry = parsed.document.entries.find((item) => item.operationId === operationId);
    if (entry === undefined) {
      return {
        ok: false,
        errors: [
          projectError('VALIDATION_FAILED', `操作日志里没有 "${operationId}"`, {
            path: OPERATION_LOG_PATH,
            hint: `可回滚的操作：${
              parsed.document.entries
                .slice(-8)
                .map((item) => item.operationId)
                .join(' ') || '(空)'
            }；已被裁剪的操作无法回滚`,
          }),
        ],
      };
    }

    const snapshotRead = await this.fs.readText(entry.snapshot);
    if (!snapshotRead.ok) {
      return {
        ok: false,
        errors: [
          projectError('VALIDATION_FAILED', `操作快照缺失，无法回滚 "${operationId}"`, {
            path: entry.snapshot,
            hint: '快照可能已被裁剪或被外部删除',
          }),
        ],
      };
    }
    const snapshot = parseOperationSnapshot(snapshotRead.text, entry.snapshot);
    if (!snapshot.ok) {
      return { ok: false, errors: snapshot.errors };
    }

    const transaction = this.beginTransaction('rollback', operationId);
    for (const file of snapshot.snapshot.files) {
      if (file.before === null) {
        transaction.deleteFile(file.path);
      } else {
        // 逐字节恢复原文（不重新序列化、不重新校验：原文来自一次已提交的操作）
        transaction.writeText(file.path, file.before);
      }
    }
    for (const directory of snapshot.snapshot.createdDirectories) {
      transaction.removeDirectory(directory);
    }
    return this.commitAndRefresh(transaction);
  }
}
