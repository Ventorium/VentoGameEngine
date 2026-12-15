/**
 * 场景 / 实体 / 组件 CLI 命令。
 *
 * 全部走 agent-sdk 的 `scene-ops` 薄封装；CLI 只负责：
 * - 解析参数与 JSON 输入（`--spec` / `--props` / `--patch`）；
 * - 把组件 catalog 从会话注入；
 * - 把 `OperationResult` / `SceneDetailResult` 映射为统一输出。
 * 禁止在 CLI 里复制任何场景操作逻辑（AGENTS.md 红线 3）。
 */

import {
  addComponent,
  addEntity,
  createScene,
  inspectScene,
  listComponents,
  removeComponent,
  removeEntity,
  updateComponent,
  updateEntity,
  updateScene,
  type EntitySpec,
  type OperationResult,
  type SceneDetailResult,
  type SceneSpec,
} from '../../packages/agent-sdk/src/index';

import { booleanFlag, requireFlag, requirePositional, type ParsedArgs } from './args';
import { readJsonObject, readJsonPatch } from './input';
import type { JsonPatchOp } from '../../packages/agent-sdk/src/index';
import { exitCodeOfErrors } from './errors';
import { failOutcome, getSession, okOutcome, type CommandContext, type CommandOutcome } from './context';

/** `vento scene create`：新建场景 + 登记 UID。 */
export async function cmdSceneCreate(args: ParsedArgs, ctx: CommandContext): Promise<CommandOutcome> {
  const command = 'scene.create';
  const session = await sessionOrOutcome(ctx, command);
  if (!session.ok) {
    return session.outcome;
  }
  const id = requireFlag(args, command, 'id');
  const name = flagValueOrUndefined(args, 'name');
  const path = flagValueOrUndefined(args, 'path');
  const specRaw = flagValueOrUndefined(args, 'spec');

  let spec: SceneSpec = { id };
  if (specRaw !== undefined) {
    const object = await readJsonObject(specRaw, { flag: '--spec', projectRoot: session.session.root });
    spec = { ...object, id } as SceneSpec;
  }
  if (name !== undefined) {
    spec = { ...spec, name };
  }
  if (path !== undefined) {
    spec = { ...spec, path };
  }
  return operationOutcome(command, await createScene(session.session.project, spec, { catalog: session.session.catalog }));
}

/** `vento scene inspect <sceneId>`：输出实体树 / 组件清单 / 引用清单。 */
export async function cmdSceneInspect(args: ParsedArgs, ctx: CommandContext): Promise<CommandOutcome> {
  const command = 'scene.inspect';
  const sceneId = requirePositional(args, command, 0);
  const session = await sessionOrOutcome(ctx, command);
  if (!session.ok) {
    return session.outcome;
  }
  return detailOutcome(command, inspectScene(session.session.project, sceneId));
}

/** `vento scene update <sceneId> --patch ...`：对场景文档应用 JSON Patch。 */
export async function cmdSceneUpdate(args: ParsedArgs, ctx: CommandContext): Promise<CommandOutcome> {
  const command = 'scene.update';
  const sceneId = requirePositional(args, command, 0);
  const session = await sessionOrOutcome(ctx, command);
  if (!session.ok) {
    return session.outcome;
  }
  const patch = await readJsonPatch(requireFlag(args, command, 'patch'), {
    flag: '--patch',
    projectRoot: session.session.root,
  });
  return operationOutcome(command, await updateScene(session.session.project, sceneId, patch as readonly JsonPatchOp[], { catalog: session.session.catalog }));
}

/** `vento entity add <sceneId> --spec ...`：新增实体。 */
export async function cmdEntityAdd(args: ParsedArgs, ctx: CommandContext): Promise<CommandOutcome> {
  const command = 'entity.add';
  const sceneId = requirePositional(args, command, 0);
  const session = await sessionOrOutcome(ctx, command);
  if (!session.ok) {
    return session.outcome;
  }
  const object = await readJsonObject(requireFlag(args, command, 'spec'), {
    flag: '--spec',
    projectRoot: session.session.root,
  });
  const entity = object as unknown as EntitySpec;
  return operationOutcome(command, await addEntity(session.session.project, sceneId, entity, { catalog: session.session.catalog }));
}

/** `vento entity remove <sceneId> <entityId> [--cascade]`：删除实体（有子实体默认拒绝）。 */
export async function cmdEntityRemove(args: ParsedArgs, ctx: CommandContext): Promise<CommandOutcome> {
  const command = 'entity.remove';
  const sceneId = requirePositional(args, command, 0);
  const entityId = requirePositional(args, command, 1);
  const session = await sessionOrOutcome(ctx, command);
  if (!session.ok) {
    return session.outcome;
  }
  const cascade = booleanFlag(args, 'cascade');
  return operationOutcome(command, await removeEntity(session.session.project, sceneId, entityId, { cascade }));
}

/** `vento entity update <sceneId> <entityId> --patch ...`：改实体名 / parent / 顺序。 */
export async function cmdEntityUpdate(args: ParsedArgs, ctx: CommandContext): Promise<CommandOutcome> {
  const command = 'entity.update';
  const sceneId = requirePositional(args, command, 0);
  const entityId = requirePositional(args, command, 1);
  const session = await sessionOrOutcome(ctx, command);
  if (!session.ok) {
    return session.outcome;
  }
  const patch = await readJsonPatch(requireFlag(args, command, 'patch'), {
    flag: '--patch',
    projectRoot: session.session.root,
  });
  return operationOutcome(command, await updateEntity(session.session.project, sceneId, entityId, patch as readonly JsonPatchOp[], { catalog: session.session.catalog }));
}

/** `vento component add <sceneId> <entityId> <type> --props ...`：挂载组件。 */
export async function cmdComponentAdd(args: ParsedArgs, ctx: CommandContext): Promise<CommandOutcome> {
  const command = 'component.add';
  const sceneId = requirePositional(args, command, 0);
  const entityId = requirePositional(args, command, 1);
  const type = requirePositional(args, command, 2);
  const session = await sessionOrOutcome(ctx, command);
  if (!session.ok) {
    return session.outcome;
  }
  const props = await readJsonObject(requireFlag(args, command, 'props'), {
    flag: '--props',
    projectRoot: session.session.root,
  });
  return operationOutcome(
    command,
    await addComponent(session.session.project, sceneId, entityId, type, props, { catalog: session.session.catalog }),
  );
}

/** `vento component update <sceneId> <entityId> <type> --patch ...`：更新组件实例。 */
export async function cmdComponentUpdate(args: ParsedArgs, ctx: CommandContext): Promise<CommandOutcome> {
  const command = 'component.update';
  const sceneId = requirePositional(args, command, 0);
  const entityId = requirePositional(args, command, 1);
  const type = requirePositional(args, command, 2);
  const session = await sessionOrOutcome(ctx, command);
  if (!session.ok) {
    return session.outcome;
  }
  const patch = await readJsonPatch(requireFlag(args, command, 'patch'), {
    flag: '--patch',
    projectRoot: session.session.root,
  });
  return operationOutcome(
    command,
    await updateComponent(session.session.project, sceneId, entityId, type, patch as readonly JsonPatchOp[], { catalog: session.session.catalog }),
  );
}

/** `vento component remove <sceneId> <entityId> <type>`：卸载组件。 */
export async function cmdComponentRemove(args: ParsedArgs, ctx: CommandContext): Promise<CommandOutcome> {
  const command = 'component.remove';
  const sceneId = requirePositional(args, command, 0);
  const entityId = requirePositional(args, command, 1);
  const type = requirePositional(args, command, 2);
  const session = await sessionOrOutcome(ctx, command);
  if (!session.ok) {
    return session.outcome;
  }
  return operationOutcome(command, await removeComponent(session.session.project, sceneId, entityId, type));
}

/** `vento components`：列出已注册组件及其 JSON Schema。 */
export async function cmdComponents(_args: ParsedArgs, ctx: CommandContext): Promise<CommandOutcome> {
  const command = 'components';
  const session = await sessionOrOutcome(ctx, command);
  if (!session.ok) {
    return session.outcome;
  }
  const components = listComponents(session.session.catalog);
  const issues = session.session.componentIssues;
  return okOutcome(command, {
    components,
    ...(issues.length === 0 ? {} : { issues }),
  });
}

function operationOutcome(command: string, result: OperationResult): CommandOutcome {
  if (!result.ok) {
    return failOutcome(command, result.errors, exitCodeOfErrors(result.errors));
  }
  return okOutcome(command, {
    ok: true,
    operationId: result.operationId,
    kind: result.kind,
    changedFiles: result.changedFiles,
    before: result.before,
    after: result.after,
    ...(result.rollbackOf === undefined ? {} : { rollbackOf: result.rollbackOf }),
    ...(result.warnings.length === 0 ? {} : { warnings: result.warnings }),
  });
}

function detailOutcome(command: string, result: SceneDetailResult): CommandOutcome {
  if (!result.ok) {
    return failOutcome(command, result.errors, exitCodeOfErrors(result.errors));
  }
  return okOutcome(command, result.detail);
}

async function sessionOrOutcome(ctx: CommandContext, command: string) {
  return getSession(ctx, command);
}

function flagValueOrUndefined(args: ParsedArgs, name: string): string | undefined {
  const value = args.flags.get(name);
  return typeof value === 'string' ? value : undefined;
}
