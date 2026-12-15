/**
 * 场景 / 实体 / 组件操作的类型模型（P0 切片 D1）。
 *
 * 约束：
 * - 所有写操作的返回值都是 C1 的 `OperationResult`（带 `operationId`，可 `project.rollback`）；
 * - 所有失败都是 `ProjectError[]`（06 §2.2 统一错误码），**不抛裸异常**；
 * - 组件类型必须来自调用方传入的 `ComponentCatalog`（C2 的 `loadComponentCatalog` 由上层调用），
 *   本层**不硬编码去 import 项目脚本**。
 */

import type { ComponentCatalog } from '../components';
import type { ProjectError } from '../project';
import type { JsonSchemaNode } from '../schema/types';

/** UID + path 双轨引用（09 §4）。`uid` 是权威引用，两者必须同时存在。 */
export interface AssetRefSpec {
  readonly uid: string;
  readonly path: string;
}

/** 实体规格（`addEntity` / `createScene` 用）。 */
export interface EntitySpec {
  /** 稳定 ID（09 §6）：重命名实体只改 `name`，不改 `id`。 */
  readonly id: string;
  /** 显示名。 */
  readonly name?: string;
  /** 父实体 id；`null` / 省略表示顶层实体。必须是同场景内存在的实体 id。 */
  readonly parent?: string | null;
  /** 组件类型名 → 组件实例（props）。 */
  readonly components?: Readonly<Record<string, unknown>>;
}

/** 场景规格（`createScene` 用）。 */
export interface SceneSpec {
  /** 场景稳定 ID（项目内唯一）。 */
  readonly id: string;
  /** 显示名。 */
  readonly name?: string;
  /** 文件路径，缺省 `scenes/<id>.scene.json`；必须落在 `scenes/` 下且以 `.scene.json` 结尾。 */
  readonly path?: string;
  /** 文件格式版本，缺省 1（由 `scene.schema.json` 的 `version` 决定）。 */
  readonly version?: number;
  /** 环境预设引用（必须 UID + path 双轨）。 */
  readonly environment?: AssetRefSpec;
  /** 初始相机。 */
  readonly camera?: Readonly<Record<string, unknown>>;
  /** 初始实体（按顺序写入 `entities`）。 */
  readonly entities?: readonly EntitySpec[];
}

/** 需要组件注册表才能安全执行的操作的公共选项。 */
export interface SceneOpsOptions {
  /**
   * 组件注册表（由上层用 C2 的 `loadComponentCatalog` 构建）。
   *
   * - 涉及组件实例写入的操作（`createScene` / `addEntity` / `updateScene` / `updateEntity` /
   *   `addComponent` / `updateComponent`）在数据里出现组件时**必须**提供；
   * - 缺失且数据里有组件 → `VALIDATION_FAILED`（不静默跳过校验）。
   */
  readonly catalog?: ComponentCatalog;
}

/** `addEntity` 的选项。 */
export interface AddEntityOptions extends SceneOpsOptions {
  /** 插入位置（`entities` 数组下标）；缺省追加到末尾。 */
  readonly index?: number;
}

/**
 * `removeEntity` 的选项。
 *
 * **子实体策略（明确选择）**：默认**拒绝删除**并列出全部子实体（`VALIDATION_FAILED` + hint），
 * 绝不静默留孤儿；显式传 `cascade: true` 才级联删除整棵子树。
 */
export interface RemoveEntityOptions {
  readonly cascade?: boolean;
}

/** 实体树节点（`inspectScene` 输出）。 */
export interface SceneEntityNode {
  readonly id: string;
  readonly name: string | undefined;
  readonly parent: string | undefined;
  /** 该实体挂载的组件类型名（升序）。 */
  readonly components: readonly string[];
  readonly children: readonly SceneEntityNode[];
}

/** 组件使用点（`inspectScene` 的组件清单）。 */
export interface SceneComponentUse {
  readonly entityId: string;
  readonly type: string;
  /** 组件实例在场景文件内的 JSON Pointer。 */
  readonly pointer: string;
}

/** 引用点（`inspectScene` 的引用清单）。 */
export interface SceneReference {
  readonly pointer: string;
  readonly uid: string;
  readonly path: string;
}

/**
 * 机器可读的场景详情。
 *
 * **不含场景文件原文**：只给结构（实体树 / 组件清单 / 引用清单），key 顺序由构造顺序固定。
 */
export interface SceneDetail {
  /** 场景文件的项目内相对路径。 */
  readonly path: string;
  readonly id: string;
  readonly version: number;
  readonly name: string | undefined;
  readonly environment: AssetRefSpec | undefined;
  readonly camera: Readonly<Record<string, unknown>> | undefined;
  /** `entities` 数组的原始顺序（稳定 ID 列表）。 */
  readonly entityOrder: readonly string[];
  /** 顶层实体及其子树。 */
  readonly roots: readonly SceneEntityNode[];
  readonly components: readonly SceneComponentUse[];
  readonly references: readonly SceneReference[];
}

export type SceneDetailResult =
  | { readonly ok: true; readonly detail: SceneDetail }
  | { readonly ok: false; readonly errors: readonly ProjectError[] };

/** `listComponents` 输出。 */
export interface ComponentInfo {
  /** 组件类型标识（场景 JSON 里 `components` 的键名）。 */
  readonly type: string;
  /** 声明该组件的文件（POSIX 路径）。 */
  readonly file: string;
  /** 派生后的 JSON Schema（可直接喂给 `component.get_schema` / MCP）。 */
  readonly schema: JsonSchemaNode;
}
