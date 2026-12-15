/**
 * 检查项 1：目录结构（`docs/architecture/09-project-structure.md` §2.1 / §10）。
 *
 * - 约定目录缺失 → **错误**；
 * - 未知顶层目录 → **警告**（项目清单 `extensions` 里登记的除外）；
 * - 约定数据目录里不符合命名约定的文件 → **警告**（不会被加载，属于「数据放在约定之外」）。
 */

import { REQUIRED_DIRECTORIES } from '../project/layout';

import type { ValidationContext } from './context';

/** 工具链/宿主目录：出现在项目根不算「未知顶层目录」（它们不承载项目数据）。 */
export const IGNORED_TOP_LEVEL_DIRECTORIES: readonly string[] = [
  '.git',
  '.github',
  '.husky',
  '.idea',
  '.vscode',
  'node_modules',
  'dist',
  'coverage',
];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 已知顶层目录名 = 强制目录的第一段。 */
const KNOWN_TOP_LEVEL: ReadonlySet<string> = new Set(
  REQUIRED_DIRECTORIES.map((directory) => directory.split('/')[0] ?? directory),
);

function registeredExtensions(context: ValidationContext): ReadonlySet<string> {
  const manifest = context.snapshot.manifest;
  const result = new Set<string>();
  if (manifest === undefined || !manifest.parsed || !isPlainObject(manifest.data)) {
    return result;
  }
  const extensions = manifest.data['extensions'];
  if (!isPlainObject(extensions)) {
    return result;
  }
  for (const key of Object.keys(extensions)) {
    const head = key.replace(/^\.\//, '').split('/')[0];
    if (head !== undefined && head !== '') {
      result.add(head);
    }
  }
  return result;
}

export function checkDirectoryStructure(context: ValidationContext): void {
  const { snapshot, issues } = context;

  for (const directory of snapshot.missingDirectories) {
    issues.error('directory-structure', 'VALIDATION_FAILED', `缺少约定目录 ${directory}`, {
      path: directory,
      hint: '目录名与层级是约定不是建议（09 §2.1）；用 `vento init` 生成骨架，或手工创建该目录',
    });
  }

  const extensions = registeredExtensions(context);
  const ignored = new Set(IGNORED_TOP_LEVEL_DIRECTORIES);

  for (const entry of snapshot.topLevelEntries) {
    if (entry.kind !== 'directory') {
      continue;
    }
    if (KNOWN_TOP_LEVEL.has(entry.name) || ignored.has(entry.name) || extensions.has(entry.name)) {
      continue;
    }
    issues.warning(
      'directory-structure',
      'VALIDATION_FAILED',
      `未知顶层目录 ${entry.name}（约定目录之外不得放项目数据）`,
      {
        path: entry.name,
        hint: `把数据移到约定目录，或在 vento.project.json 的 extensions 里登记 "${entry.name}" 并写明用途（09 §2.1）`,
      },
    );
  }

  for (const path of snapshot.unclassifiedDataFiles) {
    issues.warning(
      'directory-structure',
      'VALIDATION_FAILED',
      `${path} 不符合该目录的命名约定，不会被加载`,
      {
        path,
        hint: 'scenes/*.scene.json、resources/*.res.json、env/*.env.json、bundles/*.bundle.json、services/*.json（09 §2）',
      },
    );
  }
}
