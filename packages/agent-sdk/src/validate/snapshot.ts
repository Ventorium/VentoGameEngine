/**
 * 只读项目快照（Validator 的输入）。
 *
 * 为什么不用 C1 的 `loadProject`：`loadProject` 遇到**任何**错误就整体失败并返回，
 * 而 Validator 的硬需求是「收集全部错误、不因第一个错误中断」。
 * 因此这里重新做一遍**只读**读盘：读文本 → 严格解析（解析失败也保留原文），
 * Schema 校验 / 规范化 / 语义检查全部交给后续各检查函数。
 *
 * 约束：**只调用 `ProjectFs` 的只读方法**（`readText` / `exists` / `listDir`），绝不写入。
 */

import { parseJsonStrict } from '../json/parse';
import type { FsDirEntry, ProjectFs } from '../project/fs';
import {
  DATA_DIRECTORIES,
  PROJECT_MANIFEST_PATH,
  REQUIRED_DIRECTORIES,
  TEMP_FILE_MARKER,
  UID_TABLE_PATH,
  classifyProjectFile,
  type ProjectFileClassification,
  type ProjectFileKind,
} from '../project/layout';
import { sortProjectPaths } from '../project/paths';
import { parseIssuesToErrors } from '../project/schema-utils';
import { walkFiles } from '../project/walk';
import { UidRegistry, type UidError } from '../uid/registry';

import type { IssueCollector } from './issues';

/** 一个已读盘的项目 JSON 文件（解析失败时 `parsed === false`）。 */
export interface SnapshotFile {
  readonly path: string;
  readonly kind: ProjectFileKind;
  /** `specs/` 里的 Schema id（`services/ads.json` → `ads.schema.json`；其余 `services/*.json` 目前无 Schema）。 */
  readonly schemaId: string | undefined;
  /** 磁盘原文。 */
  readonly text: string;
  /** 严格解析结果（`parsed === false` 时为 `undefined`）。 */
  readonly data: unknown;
  readonly parsed: boolean;
}

/** UID 表原始条目（保留在 `entries` 数组里的下标，用于生成 JSON Pointer）。 */
export interface RawUidEntry {
  readonly uid: string;
  readonly path: string;
  readonly index: number;
}

export interface ProjectSnapshot {
  /** 全部已读盘的项目 JSON 文件（清单 + UID 表 + 数据文件），按路径升序。 */
  readonly files: readonly SnapshotFile[];
  readonly manifest: SnapshotFile | undefined;
  readonly uidTable: SnapshotFile | undefined;
  /** UID 注册表；`uidsAvailable === false` 时是空表（不要据此判定引用错误）。 */
  readonly uids: UidRegistry;
  readonly uidsAvailable: boolean;
  readonly uidErrors: readonly UidError[];
  readonly uidEntries: readonly RawUidEntry[];
  /** 应当被 UID 表登记的文件（磁盘上实际存在的）。 */
  readonly referenceableFiles: readonly string[];
  /** 约定数据目录里不符合命名约定、因此不会被加载的文件。 */
  readonly unclassifiedDataFiles: readonly string[];
  readonly topLevelEntries: readonly FsDirEntry[];
  readonly missingDirectories: readonly string[];
}

/** 应当登记 UID 的目录（数据文件 + 导入产物 + 脚本）。 */
export const UID_REGISTERABLE_DIRECTORIES: readonly string[] = [
  'scenes',
  'resources',
  'env',
  'bundles',
  'assets/imported',
  'scripts',
];

/** 登记检查时忽略的文件后缀（导入元数据与类型声明不是可引用资源）。 */
const NON_REFERENCEABLE_SUFFIXES: readonly string[] = ['.import.json', '.d.ts'];

function isReferenceable(path: string): boolean {
  if (path.includes('/node_modules/') || path.startsWith('node_modules/')) {
    return false;
  }
  return !NON_REFERENCEABLE_SUFFIXES.some((suffix) => path.endsWith(suffix));
}

function isInside(path: string, directory: string): boolean {
  return path === directory || path.startsWith(`${directory}/`);
}

async function readProjectFile(
  fs: ProjectFs,
  issues: IssueCollector,
  path: string,
  classification: ProjectFileClassification,
  required: boolean,
): Promise<SnapshotFile | undefined> {
  const read = await fs.readText(path);
  if (!read.ok) {
    if (read.reason === 'NOT_FOUND') {
      if (required) {
        issues.error('json-schema', 'IO_ERROR', `缺少项目清单 ${path}`, {
          path,
          hint: '这不是 Vento 项目根目录；用 project.init（或 vento init）创建项目骨架',
        });
      }
      return undefined;
    }
    issues.error('json-schema', 'IO_ERROR', `读取文件失败：${read.message}`, { path });
    return undefined;
  }

  const parsed = parseJsonStrict(read.text);
  if (!parsed.ok) {
    for (const error of parseIssuesToErrors(path, parsed.errors)) {
      issues.fromProjectError('json-schema', 'error', error);
    }
    return {
      path,
      kind: classification.kind,
      schemaId: classification.schemaId,
      text: read.text,
      data: undefined,
      parsed: false,
    };
  }

  return {
    path,
    kind: classification.kind,
    schemaId: classification.schemaId,
    text: read.text,
    data: parsed.value,
    parsed: true,
  };
}

/** 读出整个项目的只读快照；读盘 / 解析失败全部进 `issues`，不中断。 */
export async function readSnapshot(fs: ProjectFs, issues: IssueCollector): Promise<ProjectSnapshot> {
  const topLevelEntries: FsDirEntry[] = [];
  const rootListing = await fs.listDir('');
  if (rootListing.ok) {
    topLevelEntries.push(...rootListing.entries);
  } else if (rootListing.reason === 'IO_ERROR') {
    issues.error('directory-structure', 'IO_ERROR', `读取项目根目录失败：${rootListing.message}`, { path: '' });
  }

  const files: SnapshotFile[] = [];

  const manifestClassification = classifyProjectFile(PROJECT_MANIFEST_PATH);
  const manifest =
    manifestClassification === undefined
      ? undefined
      : await readProjectFile(fs, issues, PROJECT_MANIFEST_PATH, manifestClassification, true);
  if (manifest !== undefined) {
    files.push(manifest);
  }

  const uidClassification = classifyProjectFile(UID_TABLE_PATH);
  const uidTable =
    uidClassification === undefined
      ? undefined
      : await readProjectFile(fs, issues, UID_TABLE_PATH, uidClassification, false);
  if (uidTable !== undefined) {
    files.push(uidTable);
  }

  const unclassifiedDataFiles: string[] = [];
  const referenceable: string[] = [];

  for (const directory of DATA_DIRECTORIES) {
    const walked = await walkFiles(fs, directory);
    if (!walked.ok) {
      issues.error('directory-structure', 'IO_ERROR', `遍历目录失败：${walked.message}`, { path: walked.path });
      continue;
    }
    for (const path of walked.files) {
      if (path.includes(TEMP_FILE_MARKER)) {
        continue;
      }
      const classification = classifyProjectFile(path);
      if (classification === undefined) {
        unclassifiedDataFiles.push(path);
        continue;
      }
      const file = await readProjectFile(fs, issues, path, classification, false);
      if (file !== undefined) {
        files.push(file);
      }
      if (isReferenceable(path) && UID_REGISTERABLE_DIRECTORIES.some((root) => isInside(path, root))) {
        referenceable.push(path);
      }
    }
  }

  for (const directory of ['scripts', 'assets']) {
    const walked = await walkFiles(fs, directory);
    if (!walked.ok) {
      issues.error('directory-structure', 'IO_ERROR', `遍历目录失败：${walked.message}`, { path: walked.path });
      continue;
    }
    for (const path of walked.files) {
      if (path.includes(TEMP_FILE_MARKER) || !isReferenceable(path)) {
        continue;
      }
      if (UID_REGISTERABLE_DIRECTORIES.some((root) => isInside(path, root))) {
        referenceable.push(path);
      }
    }
  }

  // ── UID 表 ──
  let uids = UidRegistry.empty();
  let uidsAvailable = false;
  let uidErrors: readonly UidError[] = [];
  const uidEntries: RawUidEntry[] = [];

  if (uidTable !== undefined && uidTable.parsed) {
    const data = uidTable.data;
    if (typeof data === 'object' && data !== null && Array.isArray((data as Record<string, unknown>)['entries'])) {
      const rawEntries = (data as Record<string, unknown>)['entries'] as readonly unknown[];
      rawEntries.forEach((raw, index) => {
        if (typeof raw === 'object' && raw !== null) {
          const record = raw as Record<string, unknown>;
          const uid = record['uid'];
          const path = record['path'];
          if (typeof uid === 'string' && typeof path === 'string') {
            uidEntries.push({ uid, path, index });
          }
        }
      });
    }
    const built = UidRegistry.fromJson(uidTable.text);
    if (built.ok) {
      uids = built.value;
      uidsAvailable = true;
    } else {
      uidErrors = built.errors;
    }
  } else if (uidTable === undefined) {
    // UID 表缺失视为空表（合法：init 之前 / 空项目），引用检查照常运行。
    uidsAvailable = true;
  }

  const missingDirectories: string[] = [];
  for (const directory of REQUIRED_DIRECTORIES) {
    if (!(await fs.exists(directory))) {
      missingDirectories.push(directory);
    }
  }

  return {
    files: [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
    manifest,
    uidTable,
    uids,
    uidsAvailable,
    uidErrors,
    uidEntries,
    referenceableFiles: sortProjectPaths([...new Set(referenceable)]),
    unclassifiedDataFiles: sortProjectPaths(unclassifiedDataFiles),
    topLevelEntries,
    missingDirectories: sortProjectPaths(missingDirectories),
  };
}
