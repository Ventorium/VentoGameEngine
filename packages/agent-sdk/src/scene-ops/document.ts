/**
 * 场景文档的定位、读取与**结构不变量校验**。
 *
 * 所有场景 / 实体 / 组件写操作在进入事务之前都必须过一遍 `validateSceneInvariants`：
 * - 实体 `id` 场景内唯一（重复 → `ID_CONFLICT`）；
 * - `parent` 必须是同场景内存在的实体 id（缺失 → `ENTITY_NOT_FOUND`）；
 * - 父子关系**不得成环**（环 → `VALIDATION_FAILED`）；
 * - 引用必须 UID + path 双轨，**不得产生只写 path 的引用**（09 §4 / §12）；
 * - 传入 `catalog` 时，场景内**每一个**组件实例都必须通过 `catalog.validateInstance`
 *   （组件类型未注册 → `COMPONENT_NOT_FOUND`；schema 外的字段 → `SCHEMA_VIOLATION`，不静默丢弃）。
 *
 * 校验全部通过才开事务；因此**任何失败都不产生磁盘写入**。
 */

import type { ComponentCatalog, ComponentIssue } from '../components';
import type { PatchIssue } from '../patch';
import { collectReferences, projectError, type ProjectError, type ProjectModel } from '../project';
import { joinPointer } from '../schema/pointer';

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 缺省场景文件路径。 */
export function defaultScenePath(sceneId: string): string {
  return `scenes/${sceneId}.scene.json`;
}

/** 是否是合法的场景文件路径（`scenes/**.scene.json`）。 */
export function isSceneFilePath(path: string): boolean {
  return path.startsWith('scenes/') && path.endsWith('.scene.json') && !path.includes('..');
}

export interface SceneFileInfo {
  readonly path: string;
  readonly id: string;
  readonly document: Record<string, unknown>;
}

/** 项目内全部场景文件（按路径升序），带声明的场景 id。 */
export function listSceneFiles(model: ProjectModel): readonly SceneFileInfo[] {
  const result: SceneFileInfo[] = [];
  for (const file of model.files.values()) {
    if (file.kind !== 'scene' || !isPlainObject(file.data)) {
      continue;
    }
    const id = file.data['id'];
    result.push({ path: file.path, id: typeof id === 'string' ? id : '', document: file.data });
  }
  return result.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export type LocateSceneResult =
  | { readonly ok: true; readonly scene: SceneFileInfo }
  | { readonly ok: false; readonly errors: readonly ProjectError[] };

/** 按场景 id 定位场景文件；找不到 / id 重复都返回结构化错误。 */
export function locateScene(model: ProjectModel, sceneId: string): LocateSceneResult {
  const scenes = listSceneFiles(model);
  const matched = scenes.filter((scene) => scene.id === sceneId);
  if (matched.length === 0) {
    return {
      ok: false,
      errors: [
        projectError('SCENE_NOT_FOUND', `场景不存在：${sceneId}`, {
          path: '',
          hint: `已存在的场景 id：${scenes.map((scene) => scene.id).join(' ') || '(无)'}；用 project.inspect 查看全部场景`,
        }),
      ],
    };
  }
  if (matched.length > 1) {
    return {
      ok: false,
      errors: [
        projectError('ID_CONFLICT', `场景 id "${sceneId}" 被多个文件声明`, {
          path: matched[0]?.path ?? '',
          hint: `冲突文件：${matched.map((scene) => scene.path).join(' ')}；场景 id 必须在项目内唯一`,
        }),
      ],
    };
  }
  const scene = matched[0];
  if (scene === undefined) {
    return {
      ok: false,
      errors: [projectError('INTERNAL_ERROR', `场景定位结果为空：${sceneId}`, { path: '' })],
    };
  }
  return { ok: true, scene };
}

/** 取 `entities` 数组（缺省视为空数组）。 */
export function readEntities(document: Record<string, unknown>): Record<string, unknown>[] {
  const entities = document['entities'];
  if (!Array.isArray(entities)) {
    return [];
  }
  return entities.filter((item): item is Record<string, unknown> => isPlainObject(item));
}

/** 实体在 `entities` 里的下标；不存在返回 `-1`。 */
export function findEntityIndex(entities: readonly Record<string, unknown>[], entityId: string): number {
  return entities.findIndex((entity) => entity['id'] === entityId);
}

/** 实体 id 列表（保持文件顺序）。 */
export function entityIds(entities: readonly Record<string, unknown>[]): string[] {
  return entities.map((entity) => {
    const id = entity['id'];
    return typeof id === 'string' ? id : '';
  });
}

/** 把组件层 issue 映射为 ProjectError（文件路径 + JSON Pointer 同时存在）。 */
export function componentIssuesToErrors(path: string, issues: readonly ComponentIssue[]): ProjectError[] {
  return issues.map((item) =>
    projectError(item.code, item.message, {
      path,
      pointer: item.path,
      ...(item.hint === undefined ? {} : { hint: item.hint }),
    }),
  );
}

/** 校验实体 id 唯一 / parent 存在 / 无环。 */
function checkEntityGraph(path: string, entities: readonly Record<string, unknown>[]): ProjectError[] {
  const errors: ProjectError[] = [];
  const indexById = new Map<string, number>();

  entities.forEach((entity, index) => {
    const id = entity['id'];
    if (typeof id !== 'string' || id === '') {
      // 形状问题由 scene.schema.json 在事务提交时拦截，这里不重复报。
      return;
    }
    const existing = indexById.get(id);
    if (existing !== undefined) {
      errors.push(
        projectError('ID_CONFLICT', `实体 id "${id}" 在场景内重复`, {
          path,
          pointer: joinPointer('', 'entities', String(index), 'id'),
          hint: `实体 id 必须在场景内唯一（09 §6）；它已出现在 /entities/${existing}，请换一个新 id 或改用 updateEntity`,
        }),
      );
      return;
    }
    indexById.set(id, index);
  });

  const parentOf = new Map<string, string | null>();
  entities.forEach((entity, index) => {
    const id = entity['id'];
    if (typeof id !== 'string' || id === '') {
      return;
    }
    const parent = entity['parent'];
    if (parent === undefined || parent === null) {
      parentOf.set(id, null);
      return;
    }
    if (typeof parent !== 'string') {
      // 类型问题交给 Schema。
      parentOf.set(id, null);
      return;
    }
    if (!indexById.has(parent)) {
      errors.push(
        projectError('ENTITY_NOT_FOUND', `实体 "${id}" 的 parent "${parent}" 在本场景内不存在`, {
          path,
          pointer: joinPointer('', 'entities', String(index), 'parent'),
          hint: `parent 必须是同场景内存在的实体 id；当前实体：${[...indexById.keys()].join(' ') || '(无)'}`,
        }),
      );
      parentOf.set(id, null);
      return;
    }
    parentOf.set(id, parent);
  });

  // 环检测：从每个实体沿 parent 上溯，重复访问即成环。
  const reported = new Set<string>();
  for (const start of indexById.keys()) {
    if (reported.has(start)) {
      continue;
    }
    const chain: string[] = [];
    const visited = new Set<string>();
    let current: string | null = start;
    while (current !== null) {
      if (visited.has(current)) {
        const cycleStart = chain.indexOf(current);
        const cycle = [...chain.slice(cycleStart), current];
        for (const id of cycle) {
          reported.add(id);
        }
        errors.push(
          projectError('VALIDATION_FAILED', `实体父子关系成环：${cycle.join(' → ')}`, {
            path,
            pointer: joinPointer('', 'entities', String(indexById.get(current) ?? 0), 'parent'),
            hint: '父子关系必须是森林（无环）；把环上任意一个实体的 parent 改成 null 或移到环外',
          }),
        );
        break;
      }
      visited.add(current);
      chain.push(current);
      const next: string | null = parentOf.get(current) ?? null;
      current = next;
    }
  }

  return errors;
}

/** 校验引用双轨：任何只写 `path` 不写 `uid` 的引用都拒绝（09 §12）。 */
export function validateSceneReferences(path: string, document: unknown): ProjectError[] {
  const errors: ProjectError[] = [];
  for (const site of collectReferences(path, document)) {
    if (site.uid === undefined) {
      errors.push(
        projectError('VALIDATION_FAILED', '资源引用只写了 path，没有写 uid', {
          path,
          pointer: site.pointer,
          hint: 'uid 是权威引用（09 §4 / §12）；请补上 uid，或删除该引用',
        }),
      );
    }
  }
  return errors;
}

/** 校验场景内全部组件实例（需要 `catalog`）。 */
function checkComponents(
  path: string,
  entities: readonly Record<string, unknown>[],
  catalog: ComponentCatalog,
): ProjectError[] {
  const errors: ProjectError[] = [];
  entities.forEach((entity, index) => {
    const components = entity['components'];
    if (!isPlainObject(components)) {
      return;
    }
    for (const [type, instance] of Object.entries(components)) {
      const prefix = joinPointer('', 'entities', String(index), 'components', type);
      errors.push(...componentIssuesToErrors(path, catalog.validateInstance(type, instance, { pathPrefix: prefix })));
    }
  });
  return errors;
}

/** 场景内是否出现组件实例。 */
export function hasComponents(entities: readonly Record<string, unknown>[]): boolean {
  return entities.some((entity) => isPlainObject(entity['components']) && Object.keys(entity['components']).length > 0);
}

/**
 * 把 JSON Patch 失败映射为 ProjectError（统一 `VALIDATION_FAILED`，Patch 自己的细分码写进 message）。
 *
 * 语义：`test` 不成立、指针非法、越界都属于「语义校验失败」，**零写入**。
 */
export function patchIssuesToErrors(path: string, issues: readonly PatchIssue[]): ProjectError[] {
  return issues.map((item) =>
    projectError('VALIDATION_FAILED', `JSON Patch 失败（op[${item.opIndex}] ${item.op || '?'} / ${item.code}）：${item.message}`, {
      path,
      pointer: item.pointer,
      ...(item.hint === undefined ? {} : { hint: item.hint }),
    }),
  );
}

/**
 * 场景文档的**结构**不变量：实体 id 唯一 / parent 存在 / 无环 / 引用双轨。
 *
 * 与组件注册表无关，因此不需要 `catalog`。
 */
export function validateSceneStructure(path: string, document: Record<string, unknown>): ProjectError[] {
  const entities = readEntities(document);
  return [...checkEntityGraph(path, entities), ...validateSceneReferences(path, document)];
}

/**
 * 场景文档的结构不变量校验（写操作进入事务前的统一关卡）。
 *
 * @param path 场景文件的项目内相对路径（进错误信息）。
 * @param document 场景文档。
 * @param catalog 组件注册表；数据里出现组件时必须提供。
 */
export function validateSceneInvariants(
  path: string,
  document: Record<string, unknown>,
  catalog: ComponentCatalog | undefined,
): ProjectError[] {
  const entities = readEntities(document);
  const errors: ProjectError[] = [...checkEntityGraph(path, entities), ...validateSceneReferences(path, document)];

  if (hasComponents(entities)) {
    if (catalog === undefined) {
      errors.push(
        projectError('VALIDATION_FAILED', '场景里出现组件实例，但没有提供 ComponentCatalog', {
          path,
          pointer: '/entities',
          hint: '用 loadComponentCatalog({ dir: <项目>/scripts/components, metaSchema }) 构建 catalog 后传入操作选项；agent-sdk 不会自行 import 项目脚本',
        }),
      );
    } else {
      errors.push(...checkComponents(path, entities, catalog));
    }
  }

  return errors;
}
