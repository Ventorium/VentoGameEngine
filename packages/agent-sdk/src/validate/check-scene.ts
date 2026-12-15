/**
 * 检查项 9：场景语义。
 *
 * - 实体 `id` 场景内唯一（重复 → `ID_CONFLICT`）；
 * - `parent` 必须存在（`ENTITY_NOT_FOUND`）且**不得成环**（`VALIDATION_FAILED`，每个环只报一次）；
 * - 场景 `id` 项目内唯一（`ID_CONFLICT`）；
 * - 项目 `entry` 指向的必须是场景文件（引用存在性由 `reference-integrity` / `asset-existence` 负责，
 *   引用检查被跳过时这里补一次存在性检查，避免出现「什么都没查」）。
 */

import { classifyProjectFile } from '../project/layout';

import type { ValidationContext } from './context';
import type { SnapshotFile } from './snapshot';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sceneFiles(context: ValidationContext): readonly SnapshotFile[] {
  return context.snapshot.files.filter((file) => file.kind === 'scene' && file.parsed);
}

function readEntities(file: SnapshotFile): readonly unknown[] {
  const data = file.data;
  if (!isPlainObject(data) || !Array.isArray(data['entities'])) {
    return [];
  }
  return data['entities'] as readonly unknown[];
}

function checkEntityGraph(context: ValidationContext, file: SnapshotFile): void {
  const { issues } = context;
  const entities = readEntities(file);

  const indexOf = new Map<string, number>();
  const parentOf = new Map<string, string | null>();

  entities.forEach((entity, index) => {
    if (!isPlainObject(entity)) {
      return;
    }
    const id = entity['id'];
    if (typeof id !== 'string' || id === '') {
      return;
    }
    const first = indexOf.get(id);
    if (first !== undefined) {
      issues.error('scene-semantics', 'ID_CONFLICT', `实体 id "${id}" 在场景内重复（首次出现在 /entities/${first}）`, {
        path: file.path,
        pointer: `/entities/${index}/id`,
        hint: '实体 id 是稳定 ID，场景内必须唯一（09 §6）；改掉重复的 id，或删除多余实体',
      });
      return;
    }
    indexOf.set(id, index);
    const parent = entity['parent'];
    parentOf.set(id, typeof parent === 'string' ? parent : null);
  });

  for (const [id, index] of indexOf) {
    const parent = parentOf.get(id);
    if (parent === undefined || parent === null) {
      continue;
    }
    if (!indexOf.has(parent)) {
      issues.error('scene-semantics', 'ENTITY_NOT_FOUND', `实体 "${id}" 的 parent "${parent}" 在本场景里不存在`, {
        path: file.path,
        pointer: `/entities/${index}/parent`,
        hint: 'parent 必须指向同一场景里的实体 id；顶层实体请省略 parent 或写 null',
      });
    }
  }

  // ── 环检测：每个环只在「下标最小的实体」上报一次 ──
  const reported = new Set<string>();
  for (const [id, index] of indexOf) {
    const chain: string[] = [id];
    const seen = new Set<string>([id]);
    let current = id;
    let cycleStart: string | undefined;
    for (;;) {
      const parent = parentOf.get(current);
      if (parent === undefined || parent === null || !indexOf.has(parent)) {
        break;
      }
      if (seen.has(parent)) {
        cycleStart = parent;
        break;
      }
      seen.add(parent);
      chain.push(parent);
      current = parent;
    }
    if (cycleStart === undefined) {
      continue;
    }
    const cycle = chain.slice(chain.indexOf(cycleStart));
    const representative = cycle.reduce((min, item) => {
      const minIndex = indexOf.get(min) ?? Number.MAX_SAFE_INTEGER;
      const itemIndex = indexOf.get(item) ?? Number.MAX_SAFE_INTEGER;
      return itemIndex < minIndex ? item : min;
    }, cycle[0] ?? id);
    if (reported.has(representative)) {
      continue;
    }
    reported.add(representative);
    issues.error(
      'scene-semantics',
      'VALIDATION_FAILED',
      `父子关系成环：${cycle.join(' → ')} → ${cycleStart}`,
      {
        path: file.path,
        pointer: `/entities/${indexOf.get(representative) ?? index}/parent`,
        hint: '实体树必须是森林（无环）；把环上任意一条 parent 改成 null 或指向环外的实体',
      },
    );
  }
}

async function checkEntryScene(context: ValidationContext): Promise<void> {
  const { snapshot, issues, fs } = context;
  const manifest = snapshot.manifest;
  if (manifest === undefined || !manifest.parsed || !isPlainObject(manifest.data)) {
    return;
  }
  const entry = manifest.data['entry'];
  if (!isPlainObject(entry)) {
    return;
  }
  const uid = entry['uid'];
  const declaredPath = entry['path'];
  const fallback = typeof declaredPath === 'string' ? declaredPath : '';
  let target = fallback;
  if (snapshot.uidsAvailable && typeof uid === 'string') {
    const resolved = snapshot.uids.resolveUid(uid);
    if (resolved.ok) {
      target = resolved.value;
    }
  }

  const classification = classifyProjectFile(target);
  if (classification === undefined || classification.kind !== 'scene') {
    issues.error('scene-semantics', 'VALIDATION_FAILED', `项目 entry 指向的不是场景文件：${target}`, {
      path: manifest.path,
      pointer: '/entry',
      hint: 'entry 必须是 scenes/*.scene.json；改成入口场景的 uid + path',
    });
    return;
  }

  const referencesSkipped = context.skipped().some((item) => item.check === 'reference-integrity');
  if (referencesSkipped && !(await fs.exists(target))) {
    issues.error('scene-semantics', 'ASSET_NOT_FOUND', `项目 entry 指向的场景不存在：${target}`, {
      path: manifest.path,
      pointer: '/entry',
      hint: '创建该场景，或把 entry 改成已存在的场景',
    });
  }
}

export async function checkSceneSemantics(context: ValidationContext): Promise<void> {
  const files = sceneFiles(context);
  context.stats.scenes = files.length;

  const sceneIdOwner = new Map<string, string>();
  for (const file of files) {
    const entities = readEntities(file);
    context.stats.entities += entities.length;
    checkEntityGraph(context, file);

    if (!isPlainObject(file.data)) {
      continue;
    }
    const id = file.data['id'];
    if (typeof id !== 'string' || id === '') {
      continue;
    }
    const first = sceneIdOwner.get(id);
    if (first !== undefined) {
      context.issues.error(
        'scene-semantics',
        'ID_CONFLICT',
        `场景 id "${id}" 在项目内重复（已用于 ${first}）`,
        {
          path: file.path,
          pointer: '/id',
          hint: '场景 id 是稳定 ID，项目内必须唯一；改掉其中一个 id，并同步更新引用它的 uid + path',
        },
      );
      continue;
    }
    sceneIdOwner.set(id, file.path);
  }

  await checkEntryScene(context);
}
