/**
 * 检查项 4 / 5：UID 与 path 一致、引用存在、资源引用完整。
 *
 * - **UID 表 ↔ 磁盘**（`uid-consistency`）：表内冲突（同一 uid 两个 path / 同一 path 两个 uid）→ `ID_CONFLICT`；
 *   已登记但文件不存在 → `ASSET_NOT_FOUND`；磁盘上有但未登记 → **警告**。
 * - **引用点**（`reference-integrity`）：复用 `src/project/refs.ts` 的 `collectReferences`（不另写扫描器）；
 *   只写 path 不写 uid → `VALIDATION_FAILED`；uid 未登记 → `ASSET_NOT_FOUND`；
 *   path 与 UID 表不一致 → `VALIDATION_FAILED`（以 uid 为准，提示 `vento fix-refs`）。
 * - **资源存在性**（`asset-existence`）：uid 解析出的目标文件必须在磁盘上存在；
 *   引用 `assets/src/` 源文件 → **警告**（应引用 `assets/imported/` 产物）。
 *
 * UID 表不可用（解析失败 / 冲突）时，引用相关两项**显式跳过**而不是产出误导性错误。
 */

import { collectReferences } from '../project/refs';
import { UID_TABLE_PATH } from '../project/layout';

import type { ValidationContext } from './context';
import type { SnapshotFile } from './snapshot';

function pointerOfEntry(context: ValidationContext, path: string): string {
  const entry = context.snapshot.uidEntries.find((item) => item.path === path);
  return entry === undefined ? '' : `/entries/${entry.index}`;
}

export async function checkUidConsistency(context: ValidationContext): Promise<void> {
  const { snapshot, issues, fs } = context;
  const uidTable = snapshot.uidTable;

  if (uidTable === undefined) {
    issues.warning('uid-consistency', 'VALIDATION_FAILED', `缺少 UID 映射表 ${UID_TABLE_PATH}`, {
      path: UID_TABLE_PATH,
      hint: 'UID 表纳入版本管理（09 §4）；用 `vento init` 生成，或通过 Project API 登记资源',
    });
    return;
  }

  for (const error of snapshot.uidErrors) {
    const code = error.code === 'UID_CONFLICT' || error.code === 'PATH_CONFLICT' ? 'ID_CONFLICT' : 'SCHEMA_VIOLATION';
    issues.error('uid-consistency', code, `UID 映射表不合法：${error.message}`, {
      path: UID_TABLE_PATH,
      pointer: pointerOfEntry(context, error.path),
      ...(error.hint === undefined ? {} : { hint: error.hint }),
    });
  }

  context.stats.uidEntries = snapshot.uidEntries.length;

  for (const entry of snapshot.uidEntries) {
    if (await fs.exists(entry.path)) {
      continue;
    }
    issues.error('uid-consistency', 'ASSET_NOT_FOUND', `UID "${entry.uid}" 登记的文件不存在：${entry.path}`, {
      path: UID_TABLE_PATH,
      pointer: `/entries/${entry.index}`,
      hint: '文件可能被删除或移到了 UID 表之外；恢复文件，或用 Project API 更新 / 删除该条目',
    });
  }

  if (!snapshot.uidsAvailable) {
    return;
  }

  for (const path of snapshot.referenceableFiles) {
    if (snapshot.uids.resolvePath(path).ok) {
      continue;
    }
    issues.warning('uid-consistency', 'VALIDATION_FAILED', `文件未登记 UID：${path}`, {
      path,
      hint: '资源引用必须走 UID + path 双轨（09 §4）；用 Project API 登记该路径，或删除不再需要的文件',
    });
  }
}

/** 引用来源：清单 + 全部已解析的数据文件（UID 表本身是登记表，不算引用）。 */
function referenceSources(context: ValidationContext): readonly SnapshotFile[] {
  const { snapshot } = context;
  const sources: SnapshotFile[] = [];
  if (snapshot.manifest !== undefined && snapshot.manifest.parsed) {
    sources.push(snapshot.manifest);
  }
  for (const file of snapshot.files) {
    if (file.path === UID_TABLE_PATH || !file.parsed) {
      continue;
    }
    if (snapshot.manifest !== undefined && file.path === snapshot.manifest.path) {
      continue;
    }
    sources.push(file);
  }
  return sources;
}

export async function checkReferences(context: ValidationContext): Promise<void> {
  const { snapshot, issues, fs } = context;

  if (!snapshot.uidsAvailable) {
    const reason = 'UID 映射表不可用（解析失败或存在冲突），引用一致性未检查';
    context.skip('reference-integrity', reason);
    context.skip('asset-existence', reason);
    return;
  }

  for (const source of referenceSources(context)) {
    for (const site of collectReferences(source.path, source.data)) {
      context.stats.references += 1;

      if (site.uid === undefined) {
        issues.error('reference-integrity', 'VALIDATION_FAILED', '资源引用只写了 path，没有写 uid', {
          path: site.file,
          pointer: site.pointer,
          hint: 'uid 是权威引用（09 §4 / §12 禁止只写 path）；请补上 uid，或删除该引用',
        });
        continue;
      }

      const resolved = snapshot.uids.resolveUid(site.uid);
      if (!resolved.ok) {
        issues.error('reference-integrity', 'ASSET_NOT_FOUND', `引用了未登记的 uid "${site.uid}"`, {
          path: site.file,
          pointer: site.pointer,
          hint: `UID 表（${UID_TABLE_PATH}）里没有该 uid；先登记该资源，或删除引用`,
        });
        continue;
      }

      const target = resolved.value;
      if (target !== site.path) {
        issues.error(
          'reference-integrity',
          'VALIDATION_FAILED',
          `引用的 path "${site.path}" 与 UID 表不一致（uid "${site.uid}" 指向 "${target}"）`,
          {
            path: site.file,
            pointer: site.pointer,
            hint: 'uid 是权威引用；运行 `vento fix-refs`（或 project.fixRefs）以 uid 为准修正 path',
          },
        );
      }

      if (!(await fs.exists(target))) {
        issues.error('asset-existence', 'ASSET_NOT_FOUND', `被引用的文件不存在：${target}`, {
          path: site.file,
          pointer: site.pointer,
          hint: '恢复该文件，或删除 / 改写这条引用；引用必须指向磁盘上真实存在的资源',
        });
        continue;
      }

      if (target.startsWith('assets/src/')) {
        issues.warning('asset-existence', 'VALIDATION_FAILED', `引用了源文件而不是导入产物：${target}`, {
          path: site.file,
          pointer: site.pointer,
          hint: 'assets/src 只读、供导入工具使用；运行时资源应引用 assets/imported/ 下的导入产物（09 §2.1）',
        });
      }
    }
  }
}
