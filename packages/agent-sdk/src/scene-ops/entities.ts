/**
 * 实体级操作：`addEntity` / `removeEntity` / `updateEntity`（06 §2 Project API）。
 *
 * 硬约束：
 * - 实体 `id` 是**稳定 ID**（09 §6）：场景内唯一（重复 → `ID_CONFLICT`），`updateEntity` 的 Patch
 *   **不得**改 `/id`（重命名只改 `/name`）；
 * - `parent` 必须是同场景内存在的实体 id（缺失 → `ENTITY_NOT_FOUND`）；父子关系不得成环（环 →
 *   `VALIDATION_FAILED`）；
 * - **删除实体的子实体策略（明确选择）**：默认**拒绝删除**并列出全部子实体（`VALIDATION_FAILED` + hint），
 *   **绝不静默留孤儿**；显式传 `cascade: true` 才级联删除整棵子树。
 */

import { cloneJsonValue } from '../json';
import { applyPatch, type JsonPatchOp } from '../patch';
import { Project, projectError, type OperationResult } from '../project';
import { joinPointer } from '../schema/pointer';

import { commitAndRefresh } from './commit';
import {
  findEntityIndex,
  isPlainObject,
  locateScene,
  patchIssuesToErrors,
  readEntities,
  validateSceneInvariants,
  validateSceneStructure,
} from './document';
import { buildEntityObject } from './scenes';
import type { AddEntityOptions, EntitySpec, RemoveEntityOptions, SceneOpsOptions } from './types';

/** 收集 `entityId` 的整棵子树 id（含自身），按 `entities` 顺序。 */
function collectSubtreeIds(
  entities: readonly Record<string, unknown>[],
  entityId: string,
): string[] {
  const childrenByParent = new Map<string, string[]>();
  for (const entity of entities) {
    const id = entity['id'];
    const parent = entity['parent'];
    if (typeof id !== 'string' || typeof parent !== 'string') {
      continue;
    }
    const list = childrenByParent.get(parent);
    if (list === undefined) {
      childrenByParent.set(parent, [id]);
    } else {
      list.push(id);
    }
  }
  const collected: string[] = [];
  const seen = new Set<string>();
  const walk = (id: string): void => {
    if (seen.has(id)) {
      return;
    }
    seen.add(id);
    collected.push(id);
    for (const child of childrenByParent.get(id) ?? []) {
      walk(child);
    }
  };
  walk(entityId);
  const order = new Map<string, number>();
  entities.forEach((entity, index) => {
    const id = entity['id'];
    if (typeof id === 'string') {
      order.set(id, index);
    }
  });
  return collected.sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
}

/**
 * 新增实体。
 *
 * @param entity 实体规格；`parent` 必须是同场景内已存在的实体 id。
 * @param options `index` 指定插入位置（缺省追加到末尾）；数据里带组件时必须传 `catalog`。
 */
export async function addEntity(
  project: Project,
  sceneId: string,
  entity: EntitySpec,
  options: AddEntityOptions = {},
): Promise<OperationResult> {
  const located = locateScene(project.getModel(), sceneId);
  if (!located.ok) {
    return { ok: false, errors: located.errors };
  }
  const { path, document } = located.scene;
  const entities = readEntities(document);

  const existing = findEntityIndex(entities, entity.id);
  if (existing >= 0) {
    return {
      ok: false,
      errors: [
        projectError('ID_CONFLICT', `实体 id "${entity.id}" 在场景内已存在`, {
          path,
          pointer: joinPointer('', 'entities', String(existing), 'id'),
          hint: '实体 id 是稳定 ID（09 §6）且场景内唯一；请换一个新 id，或用 updateEntity / addComponent 修改现有实体',
        }),
      ],
    };
  }

  const insertAt = options.index ?? entities.length;
  if (!Number.isInteger(insertAt) || insertAt < 0 || insertAt > entities.length) {
    return {
      ok: false,
      errors: [
        projectError('VALIDATION_FAILED', `插入位置越界：${String(options.index)}`, {
          path,
          pointer: '/entities',
          hint: `index 必须在 0..${entities.length} 之间（等于长度表示追加）`,
        }),
      ],
    };
  }

  const next = cloneJsonValue(document) as Record<string, unknown>;
  const nextEntities = readEntities(next);
  nextEntities.splice(insertAt, 0, buildEntityObject(entity));
  next['entities'] = nextEntities;

  const invariantErrors = validateSceneInvariants(path, next, options.catalog);
  if (invariantErrors.length > 0) {
    return { ok: false, errors: invariantErrors };
  }

  const transaction = project.beginTransaction('entity.add');
  transaction.writeJson(path, next);
  return commitAndRefresh(project, transaction);
}

/**
 * 删除实体。
 *
 * **子实体策略**：默认拒绝并列出全部直接子实体（`VALIDATION_FAILED`）；
 * 传 `cascade: true` 时级联删除整棵子树。两种情况都不会静默留孤儿。
 */
export async function removeEntity(
  project: Project,
  sceneId: string,
  entityId: string,
  options: RemoveEntityOptions = {},
): Promise<OperationResult> {
  const located = locateScene(project.getModel(), sceneId);
  if (!located.ok) {
    return { ok: false, errors: located.errors };
  }
  const { path, document } = located.scene;
  const entities = readEntities(document);

  const index = findEntityIndex(entities, entityId);
  if (index < 0) {
    return {
      ok: false,
      errors: [
        projectError('ENTITY_NOT_FOUND', `实体不存在：${entityId}`, {
          path,
          pointer: '/entities',
          hint: `当前实体：${entities.map((entity) => String(entity['id'])).join(' ') || '(无)'}`,
        }),
      ],
    };
  }

  const children = entities
    .filter((entity) => entity['parent'] === entityId)
    .map((entity) => String(entity['id']));
  if (children.length > 0 && options.cascade !== true) {
    return {
      ok: false,
      errors: [
        projectError('VALIDATION_FAILED', `实体 "${entityId}" 还有 ${children.length} 个子实体，拒绝删除`, {
          path,
          pointer: joinPointer('', 'entities', String(index)),
          hint: `子实体：${children.join(' ')}。默认不产生孤儿；先改这些子实体的 parent，或显式传 cascade: true 级联删除整棵子树`,
        }),
      ],
    };
  }

  const removed = new Set(options.cascade === true ? collectSubtreeIds(entities, entityId) : [entityId]);
  const next = cloneJsonValue(document) as Record<string, unknown>;
  next['entities'] = readEntities(next).filter((entity) => {
    const id = entity['id'];
    return typeof id !== 'string' || !removed.has(id);
  });

  const invariantErrors = validateSceneStructure(path, next);
  if (invariantErrors.length > 0) {
    return { ok: false, errors: invariantErrors };
  }

  const transaction = project.beginTransaction('entity.remove');
  transaction.writeJson(path, next);
  return commitAndRefresh(project, transaction);
}

/**
 * 修改实体（改名 / 改 parent / 改顺序 / 改组件）。
 *
 * Patch 作用于**该实体对象**（指针相对实体，如 `/name`、`/parent`、`/components/health/max`）。
 * - 不允许通过 Patch 修改 `/id`（稳定 ID，09 §6）；
 * - Patch 后必须仍然满足场景结构不变量（parent 存在、无环、组件实例合法）。
 */
export async function updateEntity(
  project: Project,
  sceneId: string,
  entityId: string,
  patch: readonly JsonPatchOp[],
  options: SceneOpsOptions = {},
): Promise<OperationResult> {
  const located = locateScene(project.getModel(), sceneId);
  if (!located.ok) {
    return { ok: false, errors: located.errors };
  }
  const { path, document } = located.scene;
  const entities = readEntities(document);

  const index = findEntityIndex(entities, entityId);
  if (index < 0) {
    return {
      ok: false,
      errors: [
        projectError('ENTITY_NOT_FOUND', `实体不存在：${entityId}`, {
          path,
          pointer: '/entities',
          hint: `当前实体：${entities.map((entity) => String(entity['id'])).join(' ') || '(无)'}`,
        }),
      ],
    };
  }

  const entity = entities[index];
  if (entity === undefined) {
    return {
      ok: false,
      errors: [projectError('INTERNAL_ERROR', `实体定位结果为空：${entityId}`, { path })],
    };
  }

  const patched = applyPatch(entity, patch);
  if (!patched.ok) {
    return { ok: false, errors: patchIssuesToErrors(path, patched.errors) };
  }
  if (!isPlainObject(patched.value)) {
    return {
      ok: false,
      errors: [
        projectError('VALIDATION_FAILED', 'Patch 之后实体不再是对象', {
          path,
          pointer: joinPointer('', 'entities', String(index)),
          hint: '实体必须是对象；不要把实体整体替换成数组或标量',
        }),
      ],
    };
  }
  if (patched.value['id'] !== entityId) {
    return {
      ok: false,
      errors: [
        projectError('VALIDATION_FAILED', '不允许通过 Patch 修改实体 id', {
          path,
          pointer: joinPointer('', 'entities', String(index), 'id'),
          hint: 'id 是稳定 ID（09 §6）；重命名实体请改 /name。确需换 id 时删除并重新 addEntity',
        }),
      ],
    };
  }

  const next = cloneJsonValue(document) as Record<string, unknown>;
  const nextEntities = readEntities(next);
  nextEntities[index] = patched.value;
  next['entities'] = nextEntities;

  const invariantErrors = validateSceneInvariants(path, next, options.catalog);
  if (invariantErrors.length > 0) {
    return { ok: false, errors: invariantErrors };
  }

  const transaction = project.beginTransaction('entity.update');
  transaction.writeJson(path, next);
  return commitAndRefresh(project, transaction);
}
