/**
 * 场景 / 实体 / 组件操作（P0 切片 D1）子导出。
 *
 * 依赖方向：`scene-ops/` → `project/`（C1 事务与错误模型）+ `components/`（C2 组件注册表）
 * + `patch/`（JSON Patch）+ `schema/`；**不依赖任何 Runtime 包**。
 *
 * 设计取舍：
 * - 采用**函数式** API（`createScene(project, ...)`），不改 `Project` 类，
 *   调度方在本波结束后统一接线到 `packages/agent-sdk/src/index.ts`；
 * - 组件注册表由**调用方传入**（C2 的 `loadComponentCatalog` 由上层调用），
 *   agent-sdk 内部**不硬编码去 import 项目脚本**；
 * - 所有写操作走 `Project.beginTransaction()` + `Transaction.writeJson`，
 *   校验失败零写入，返回 `OperationResult`（带 `operationId`，可 `project.rollback`）。
 */

export {
  defaultScenePath,
  isSceneFilePath,
  listSceneFiles,
  locateScene,
  validateSceneInvariants,
  validateSceneReferences,
  validateSceneStructure,
} from './document';
export type { SceneFileInfo } from './document';

export { buildEntityObject, createScene, inspectScene, updateScene } from './scenes';
export { addEntity, removeEntity, updateEntity } from './entities';
export { addComponent, listComponents, removeComponent, updateComponent } from './components';
export type { ComponentOpsOptions } from './components';

export type {
  AddEntityOptions,
  AssetRefSpec,
  ComponentInfo,
  EntitySpec,
  RemoveEntityOptions,
  SceneComponentUse,
  SceneDetail,
  SceneDetailResult,
  SceneEntityNode,
  SceneOpsOptions,
  SceneReference,
  SceneSpec,
} from './types';
