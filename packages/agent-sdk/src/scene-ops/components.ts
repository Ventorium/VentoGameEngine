/**
 * 组件级操作：`addComponent` / `updateComponent` / `removeComponent` / `listComponents`
 * （06 §2 Project API）。
 *
 * 硬约束：
 * - **组件类型必须已注册**：新增 / 更新时类型必须在 `ComponentCatalog` 里存在
 *   （缺失 → `COMPONENT_NOT_FOUND`，hint 列出可用类型）；
 * - 写入前必须过 `catalog.validateInstance(type, raw, { pathPrefix })`：
 *   **schema 外的字段即报错**，不得静默丢弃（AGENTS.md 红线 6、09 §7.1）；
 * - `updateComponent` 的 Patch 作用于**该组件实例对象**；
 * - **props 默认值策略（明确选择）**：**落盘只写调用方显式给出的字段**，**不**用
 *   `catalog.resolveProps` 补齐默认值。理由：
 *   1. 场景文件不塞满默认值，diff 干净、回滚易审查；
 *   2. 组件 `defaults` 变更时不会让全项目场景文件集体漂移（默认值是代码事实，不是场景数据）；
 *   3. 运行时由组件定义补齐，语义等价；
 *   4. 规范化 JSON 本来就「不按 default 省略字段」，两者互不冲突。
 *   需要完整 props 时由调用方显式调 `catalog.resolveProps(type, raw)`（只读，不落盘）。
 */

import type { ComponentCatalog } from '../components';
import { cloneJsonValue } from '../json';
import { applyPatch, type JsonPatchOp } from '../patch';
import { Project, projectError, type OperationResult, type ProjectError } from '../project';
import { joinPointer } from '../schema/pointer';

import { commitAndRefresh } from './commit';
import {
  componentIssuesToErrors,
  findEntityIndex,
  isPlainObject,
  locateScene,
  patchIssuesToErrors,
  readEntities,
  validateSceneReferences,
} from './document';
import type { ComponentInfo } from './types';

/** 需要组件注册表的操作选项（catalog 必填）。 */
export interface ComponentOpsOptions {
  readonly catalog: ComponentCatalog;
}

/** 取 catalog；未提供时返回结构化错误（不静默跳过组件校验）。 */
function requireCatalog(
  catalog: ComponentCatalog | undefined,
  path: string,
  pointer: string,
):
  | { readonly ok: true; readonly catalog: ComponentCatalog }
  | { readonly ok: false; readonly errors: readonly ProjectError[] } {
  if (catalog === undefined) {
    return {
      ok: false,
      errors: [
        projectError('VALIDATION_FAILED', '组件操作必须提供 ComponentCatalog', {
          path,
          pointer,
          hint: '用 loadComponentCatalog({ dir: <项目>/scripts/components, metaSchema }) 构建 catalog 后传入；agent-sdk 不会自行 import 项目脚本',
        }),
      ],
    };
  }
  return { ok: true, catalog };
}

/** 列出组件注册表里的全部组件（type + JSON Schema + 来源文件），按 type 升序。 */
export function listComponents(catalog: ComponentCatalog): readonly ComponentInfo[] {
  return catalog.list().map((entry) => ({
    type: entry.type,
    file: entry.file,
    schema: entry.jsonSchema,
  }));
}

interface EntityTarget {
  readonly path: string;
  readonly document: Record<string, unknown>;
  readonly index: number;
  readonly entity: Record<string, unknown>;
  readonly components: Record<string, unknown>;
}

type EntityTargetResult =
  | { readonly ok: true; readonly target: EntityTarget }
  | { readonly ok: false; readonly errors: readonly ProjectError[] };

/** 定位「场景 → 实体 → components 对象」。 */
function locateEntityComponents(project: Project, sceneId: string, entityId: string): EntityTargetResult {
  const located = locateScene(project.getModel(), sceneId);
  if (!located.ok) {
    return { ok: false, errors: located.errors };
  }
  const { path, document } = located.scene;
  const entities = readEntities(document);
  const index = findEntityIndex(entities, entityId);
  const entity = index >= 0 ? entities[index] : undefined;
  if (entity === undefined) {
    return {
      ok: false,
      errors: [
        projectError('ENTITY_NOT_FOUND', `实体不存在：${entityId}`, {
          path,
          pointer: '/entities',
          hint: `当前实体：${entities.map((item) => String(item['id'])).join(' ') || '(无)'}`,
        }),
      ],
    };
  }
  const raw = entity['components'];
  const components: Record<string, unknown> = isPlainObject(raw) ? raw : {};
  return { ok: true, target: { path, document, index, entity, components } };
}

/**
 * 给实体挂载组件。
 *
 * @param props 组件实例（只写显式给出的字段；默认值由运行时补齐，见文件头注释）。
 */
export async function addComponent(
  project: Project,
  sceneId: string,
  entityId: string,
  type: string,
  props: unknown,
  options: ComponentOpsOptions,
): Promise<OperationResult> {
  const target = locateEntityComponents(project, sceneId, entityId);
  if (!target.ok) {
    return { ok: false, errors: target.errors };
  }
  const { path, index, components } = target.target;
  const prefix = joinPointer('', 'entities', String(index), 'components', type);

  const catalogResult = requireCatalog(options.catalog, path, prefix);
  if (!catalogResult.ok) {
    return { ok: false, errors: catalogResult.errors };
  }
  const catalog = catalogResult.catalog;

  if (Object.prototype.hasOwnProperty.call(components, type)) {
    return {
      ok: false,
      errors: [
        projectError('ID_CONFLICT', `实体 "${entityId}" 已经挂载了组件 "${type}"`, {
          path,
          pointer: prefix,
          hint: '同一实体上每个组件类型只能有一个实例；修改请用 updateComponent，或先 removeComponent',
        }),
      ],
    };
  }

  const issues = catalog.validateInstance(type, props, { pathPrefix: prefix });
  if (issues.length > 0) {
    return { ok: false, errors: componentIssuesToErrors(path, issues) };
  }

  const next = cloneJsonValue(target.target.document) as Record<string, unknown>;
  const nextEntities = readEntities(next);
  const nextEntity = nextEntities[index];
  if (nextEntity === undefined) {
    return { ok: false, errors: [projectError('INTERNAL_ERROR', `实体定位结果为空：${entityId}`, { path })] };
  }
  const nextComponents: Record<string, unknown> = isPlainObject(nextEntity['components'])
    ? (nextEntity['components'] as Record<string, unknown>)
    : {};
  nextComponents[type] = cloneJsonValue(props);
  nextEntity['components'] = nextComponents;
  next['entities'] = nextEntities;

  const referenceErrors = validateSceneReferences(path, next);
  if (referenceErrors.length > 0) {
    return { ok: false, errors: referenceErrors };
  }

  const transaction = project.beginTransaction('component.add');
  transaction.writeJson(path, next);
  return commitAndRefresh(project, transaction);
}

/**
 * 修改组件实例：Patch 作用于**该组件实例对象**（指针相对实例，如 `/max`、`/asset/path`）。
 */
export async function updateComponent(
  project: Project,
  sceneId: string,
  entityId: string,
  type: string,
  patch: readonly JsonPatchOp[],
  options: ComponentOpsOptions,
): Promise<OperationResult> {
  const target = locateEntityComponents(project, sceneId, entityId);
  if (!target.ok) {
    return { ok: false, errors: target.errors };
  }
  const { path, index, components } = target.target;
  const prefix = joinPointer('', 'entities', String(index), 'components', type);

  const catalogResult = requireCatalog(options.catalog, path, prefix);
  if (!catalogResult.ok) {
    return { ok: false, errors: catalogResult.errors };
  }
  const catalog = catalogResult.catalog;

  if (!Object.prototype.hasOwnProperty.call(components, type)) {
    return {
      ok: false,
      errors: [
        projectError('COMPONENT_NOT_FOUND', `实体 "${entityId}" 上没有组件 "${type}"`, {
          path,
          pointer: prefix,
          hint: `该实体已挂载：${Object.keys(components).join(' ') || '(无)'}；新增请用 addComponent`,
        }),
      ],
    };
  }

  const patched = applyPatch(components[type], patch);
  if (!patched.ok) {
    return { ok: false, errors: patchIssuesToErrors(path, patched.errors) };
  }
  if (!isPlainObject(patched.value)) {
    return {
      ok: false,
      errors: [
        projectError('VALIDATION_FAILED', 'Patch 之后组件实例不再是对象', {
          path,
          pointer: prefix,
          hint: '组件实例必须是 props 对象；不要把实例整体替换成数组或标量',
        }),
      ],
    };
  }

  const issues = catalog.validateInstance(type, patched.value, { pathPrefix: prefix });
  if (issues.length > 0) {
    return { ok: false, errors: componentIssuesToErrors(path, issues) };
  }

  const next = cloneJsonValue(target.target.document) as Record<string, unknown>;
  const nextEntities = readEntities(next);
  const nextEntity = nextEntities[index];
  if (nextEntity === undefined) {
    return { ok: false, errors: [projectError('INTERNAL_ERROR', `实体定位结果为空：${entityId}`, { path })] };
  }
  const nextComponents: Record<string, unknown> = isPlainObject(nextEntity['components'])
    ? (nextEntity['components'] as Record<string, unknown>)
    : {};
  nextComponents[type] = patched.value;
  nextEntity['components'] = nextComponents;
  next['entities'] = nextEntities;

  const referenceErrors = validateSceneReferences(path, next);
  if (referenceErrors.length > 0) {
    return { ok: false, errors: referenceErrors };
  }

  const transaction = project.beginTransaction('component.update');
  transaction.writeJson(path, next);
  return commitAndRefresh(project, transaction);
}

/**
 * 移除实体上的组件实例。
 *
 * 不要求 `catalog`：允许清理注册表里已经不存在的历史组件类型。
 */
export async function removeComponent(
  project: Project,
  sceneId: string,
  entityId: string,
  type: string,
): Promise<OperationResult> {
  const target = locateEntityComponents(project, sceneId, entityId);
  if (!target.ok) {
    return { ok: false, errors: target.errors };
  }
  const { path, index, components } = target.target;
  const prefix = joinPointer('', 'entities', String(index), 'components', type);

  if (!Object.prototype.hasOwnProperty.call(components, type)) {
    return {
      ok: false,
      errors: [
        projectError('COMPONENT_NOT_FOUND', `实体 "${entityId}" 上没有组件 "${type}"`, {
          path,
          pointer: prefix,
          hint: `该实体已挂载：${Object.keys(components).join(' ') || '(无)'}`,
        }),
      ],
    };
  }

  const next = cloneJsonValue(target.target.document) as Record<string, unknown>;
  const nextEntities = readEntities(next);
  const nextEntity = nextEntities[index];
  if (nextEntity === undefined) {
    return { ok: false, errors: [projectError('INTERNAL_ERROR', `实体定位结果为空：${entityId}`, { path })] };
  }
  const nextComponents: Record<string, unknown> = isPlainObject(nextEntity['components'])
    ? (nextEntity['components'] as Record<string, unknown>)
    : {};
  delete nextComponents[type];
  if (Object.keys(nextComponents).length === 0) {
    delete nextEntity['components'];
  } else {
    nextEntity['components'] = nextComponents;
  }
  next['entities'] = nextEntities;

  const transaction = project.beginTransaction('component.remove');
  transaction.writeJson(path, next);
  return commitAndRefresh(project, transaction);
}
