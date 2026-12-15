/**
 * 场景级操作：`createScene` / `inspectScene` / `updateScene`（06 §2 Project API）。
 *
 * 硬约束：
 * - 新建场景必须在 `.vento/uids.json` 登记 UID（09 §4 UID 双轨）；
 * - 场景 `id` 在项目内唯一（冲突 → `ID_CONFLICT`）；同路径已存在 → `ID_CONFLICT`（明确错误，不覆盖）；
 * - `updateScene` 对场景文档应用 JSON Patch：`test` 失败即整体失败、零写入；
 * - 场景 `id` 是稳定 ID（09 §6），Patch **不得**改 `/id`。
 */

import { cloneJsonValue } from '../json';
import { applyPatch, type JsonPatchOp } from '../patch';
import {
  collectReferences,
  Project,
  projectError,
  UID_TABLE_PATH,
  type OperationResult,
} from '../project';
import { joinPointer } from '../schema/pointer';
import { UidRegistry } from '../uid';

import { commitAndRefresh } from './commit';
import {
  defaultScenePath,
  isPlainObject,
  isSceneFilePath,
  listSceneFiles,
  locateScene,
  patchIssuesToErrors,
  readEntities,
  validateSceneInvariants,
} from './document';
import type { EntitySpec, SceneDetailResult, SceneEntityNode, SceneOpsOptions, SceneSpec } from './types';

/** 把 `EntitySpec` 转成场景文件里的实体对象（只写显式给出的字段）。 */
export function buildEntityObject(entity: EntitySpec): Record<string, unknown> {
  const out: Record<string, unknown> = { id: entity.id };
  if (entity.name !== undefined) {
    out['name'] = entity.name;
  }
  if (entity.parent !== undefined) {
    out['parent'] = entity.parent;
  }
  if (entity.components !== undefined) {
    out['components'] = cloneJsonValue(entity.components);
  }
  return out;
}

/**
 * 新建场景文件 + 登记 UID。
 *
 * @param spec 场景规格；`path` 缺省 `scenes/<id>.scene.json`。
 * @returns `OperationResult`（`operationId` 可用于 `project.rollback`）。
 */
export async function createScene(
  project: Project,
  spec: SceneSpec,
  options: SceneOpsOptions = {},
): Promise<OperationResult> {
  const model = project.getModel();
  const path = spec.path ?? defaultScenePath(spec.id);

  if (!isSceneFilePath(path)) {
    return {
      ok: false,
      errors: [
        projectError('VALIDATION_FAILED', `非法的场景文件路径：${path}`, {
          path,
          hint: '场景文件必须落在 scenes/ 目录下并以 .scene.json 结尾（09 §2 强制目录约定）',
        }),
      ],
    };
  }

  const conflict = listSceneFiles(model).find((scene) => scene.id === spec.id);
  if (conflict !== undefined) {
    return {
      ok: false,
      errors: [
        projectError('ID_CONFLICT', `场景 id "${spec.id}" 已存在`, {
          path: conflict.path,
          pointer: '/id',
          hint: `场景 id 必须在项目内唯一；它已由 ${conflict.path} 声明，请换一个新 id 或用 updateScene 修改现有场景`,
        }),
      ],
    };
  }
  if (model.files.has(path)) {
    return {
      ok: false,
      errors: [
        projectError('ID_CONFLICT', `场景文件已存在：${path}`, {
          path,
          hint: 'createScene 不覆盖已有文件；请换一个路径，或用 updateScene / addEntity 修改现有场景',
        }),
      ],
    };
  }

  const document: Record<string, unknown> = {
    version: spec.version ?? 1,
    id: spec.id,
  };
  if (spec.name !== undefined) {
    document['name'] = spec.name;
  }
  if (spec.environment !== undefined) {
    document['environment'] = { uid: spec.environment.uid, path: spec.environment.path };
  }
  if (spec.camera !== undefined) {
    document['camera'] = cloneJsonValue(spec.camera);
  }
  document['entities'] = (spec.entities ?? []).map((entity) => buildEntityObject(entity));

  const invariantErrors = validateSceneInvariants(path, document, options.catalog);
  if (invariantErrors.length > 0) {
    return { ok: false, errors: invariantErrors };
  }

  // UID 双轨：新场景必须登记 UID（09 §4）。与场景文件在同一个事务里原子提交。
  const copied = UidRegistry.fromEntries(model.uids.list());
  if (!copied.ok) {
    return {
      ok: false,
      errors: copied.errors.map((item) =>
        projectError('ID_CONFLICT', `UID 映射表不合法：${item.message}`, {
          path: UID_TABLE_PATH,
          ...(item.hint === undefined ? {} : { hint: item.hint }),
        }),
      ),
    };
  }
  const registered = copied.value.register(path);
  if (!registered.ok) {
    return {
      ok: false,
      errors: registered.errors.map((item) =>
        projectError('INTERNAL_ERROR', `登记场景 UID 失败：${item.message}`, {
          path: UID_TABLE_PATH,
          ...(item.hint === undefined ? {} : { hint: item.hint }),
        }),
      ),
    };
  }

  const transaction = project.beginTransaction('scene.create');
  transaction.writeJson(path, document);
  transaction.writeJson(UID_TABLE_PATH, copied.value.toDocument());
  return commitAndRefresh(project, transaction);
}

/** 递归构建实体树（children 按 `entities` 数组顺序）。 */
function buildTree(
  entities: readonly Record<string, unknown>[],
  parentId: string | undefined,
): SceneEntityNode[] {
  const nodes: SceneEntityNode[] = [];
  for (const entity of entities) {
    const id = entity['id'];
    if (typeof id !== 'string') {
      continue;
    }
    const parent = entity['parent'];
    const parentKey = typeof parent === 'string' ? parent : undefined;
    if (parentKey !== parentId) {
      continue;
    }
    const name = entity['name'];
    const components = entity['components'];
    nodes.push({
      id,
      name: typeof name === 'string' ? name : undefined,
      parent: parentKey,
      components: isPlainObject(components) ? Object.keys(components).sort() : [],
      children: buildTree(entities, id),
    });
  }
  return nodes;
}

/**
 * 返回机器可读的场景详情（实体树 / 组件清单 / 引用清单）。
 *
 * **不塞整份原文**：只输出结构，key 顺序由构造顺序固定（可稳定 diff）。
 */
export function inspectScene(project: Project, sceneId: string): SceneDetailResult {
  const located = locateScene(project.getModel(), sceneId);
  if (!located.ok) {
    return { ok: false, errors: located.errors };
  }
  const { path, document } = located.scene;
  const entities = readEntities(document);

  const components = entities.flatMap((entity, index) => {
    const id = entity['id'];
    const entityComponents = entity['components'];
    if (typeof id !== 'string' || !isPlainObject(entityComponents)) {
      return [];
    }
    return Object.keys(entityComponents)
      .sort()
      .map((type) => ({
        entityId: id,
        type,
        pointer: joinPointer('', 'entities', String(index), 'components', type),
      }));
  });

  const references = collectReferences(path, document)
    .filter((site): site is { file: string; pointer: string; uid: string; path: string } => site.uid !== undefined)
    .map((site) => ({ pointer: site.pointer, uid: site.uid, path: site.path }))
    .sort((a, b) => (a.pointer < b.pointer ? -1 : a.pointer > b.pointer ? 1 : 0));

  const version = document['version'];
  const name = document['name'];
  const environment = document['environment'];
  const camera = document['camera'];

  return {
    ok: true,
    detail: {
      path,
      id: sceneId,
      version: typeof version === 'number' ? version : 1,
      name: typeof name === 'string' ? name : undefined,
      environment:
        isPlainObject(environment) && typeof environment['uid'] === 'string' && typeof environment['path'] === 'string'
          ? { uid: environment['uid'], path: environment['path'] }
          : undefined,
      camera: isPlainObject(camera) ? camera : undefined,
      entityOrder: entities.map((entity) => {
        const id = entity['id'];
        return typeof id === 'string' ? id : '';
      }),
      roots: buildTree(entities, undefined),
      components,
      references,
    },
  };
}

/**
 * 对场景文档应用 JSON Patch。
 *
 * - `test` 不成立 / 指针非法 / 越界 → 整体失败，**零写入**；
 * - Patch 不得修改场景 `id`（稳定 ID，09 §6）；
 * - Patch 后的文档必须仍然满足场景结构不变量（实体 id 唯一、parent 存在、无环、引用双轨、组件实例合法）。
 */
export async function updateScene(
  project: Project,
  sceneId: string,
  patch: readonly JsonPatchOp[],
  options: SceneOpsOptions = {},
): Promise<OperationResult> {
  const located = locateScene(project.getModel(), sceneId);
  if (!located.ok) {
    return { ok: false, errors: located.errors };
  }
  const { path, document } = located.scene;

  const patched = applyPatch(document, patch);
  if (!patched.ok) {
    return { ok: false, errors: patchIssuesToErrors(path, patched.errors) };
  }
  if (!isPlainObject(patched.value)) {
    return {
      ok: false,
      errors: [
        projectError('VALIDATION_FAILED', 'Patch 之后场景文档不再是对象', {
          path,
          pointer: '',
          hint: '场景文件根必须是对象；不要用 add/replace 把根替换成数组或标量',
        }),
      ],
    };
  }
  const next = patched.value;
  if (next['id'] !== document['id']) {
    return {
      ok: false,
      errors: [
        projectError('VALIDATION_FAILED', '不允许通过 Patch 修改场景 id', {
          path,
          pointer: '/id',
          hint: 'id 是稳定 ID（09 §6）；改名请改 /name。确需换 id 时新建场景并迁移内容',
        }),
      ],
    };
  }

  const invariantErrors = validateSceneInvariants(path, next, options.catalog);
  if (invariantErrors.length > 0) {
    return { ok: false, errors: invariantErrors };
  }

  const transaction = project.beginTransaction('scene.update');
  transaction.writeJson(path, next);
  return commitAndRefresh(project, transaction);
}
