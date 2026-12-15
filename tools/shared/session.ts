/**
 * 工具链共享引导：**打开项目 + 加载组件目录**（CLI 与 MCP 共用，禁止各写一套）。
 *
 * 为什么需要它：`vento` 的每个命令与每个 MCP 工具都需要同一套前置状态
 * （Schema 注册表、Project 实例、组件 catalog）。引导逻辑一旦在 CLI 与 MCP 各写一份，
 * 两边对"组件目录不存在算不算错""catalog 加载失败要不要继续"就会漂移，
 * 而这类漂移会让同一个项目在两种工作面上得到不同结论。
 *
 * 硬约束：
 * - **零写入**：本模块只读盘（`Project.open` 不写盘）；写操作由调用方走 Project 事务。
 * - **不抛裸异常**：所有失败返回结构化 `ProjectError[]`。
 * - 组件目录不存在 = 合法零组件（与 `loadComponentCatalog` 一致）；
 *   组件定义本身有问题时**不阻止**打开项目 —— 问题随 `componentIssues` 交给 Validator 报告。
 */

import { readFile } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';

import {
  DEFAULT_SPECS_DIR,
  NodeProjectFs,
  Project,
  SchemaRegistry,
  loadComponentCatalog,
  parseJsonStrict,
  projectError,
  type ComponentCatalog,
  type ComponentIssue,
  type ProjectError,
} from '../../packages/agent-sdk/src/index';

/** 组件元 Schema 文件名（相对 `specs/`）。 */
export const COMPONENT_META_SCHEMA_FILE = 'component-schema.schema.json';

/** 项目内组件目录（相对项目根）。 */
export const COMPONENT_DIRECTORY = 'scripts/components';

export interface ProjectSession {
  /** 项目根目录（宿主绝对路径，仅用于磁盘 IO，不进入项目数据与错误信息）。 */
  readonly root: string;
  readonly fs: NodeProjectFs;
  readonly project: Project;
  readonly registry: SchemaRegistry;
  /** 组件注册表；项目没有组件目录时是空 catalog。 */
  readonly catalog: ComponentCatalog;
  /** 组件定义加载期问题（供 Validator 报告；**不阻止**本次会话）。 */
  readonly componentIssues: readonly ComponentIssue[];
}

export interface OpenSessionOptions {
  /** `specs/` 目录；缺省用仓库内 `specs/`。 */
  readonly specsDir?: string;
  /** 传给 `loadComponentCatalog` 的模块加载器注入点（宿主项目无法解析 `@ventogame/*` 时使用）。 */
  readonly importModule?: (file: string) => Promise<unknown>;
}

export type OpenSessionResult =
  | { readonly ok: true; readonly session: ProjectSession }
  | { readonly ok: false; readonly errors: readonly ProjectError[] };

const registryCache = new Map<string, Promise<SchemaRegistry>>();

/** 按 `specs` 目录缓存 Schema 注册表（同进程内重复打开项目不必重复读盘）。 */
export function loadRegistry(specsDir: string = DEFAULT_SPECS_DIR): Promise<SchemaRegistry> {
  const key = resolve(specsDir);
  const cached = registryCache.get(key);
  if (cached !== undefined) {
    return cached;
  }
  const loading = SchemaRegistry.load(key);
  registryCache.set(key, loading);
  return loading;
}

/** 读取组件元 Schema 文档；失败返回结构化错误。 */
async function readComponentMetaSchema(
  specsDir: string,
): Promise<{ readonly ok: true; readonly document: unknown } | { readonly ok: false; readonly errors: readonly ProjectError[] }> {
  const file = resolve(specsDir, COMPONENT_META_SCHEMA_FILE);
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    return {
      ok: false,
      errors: [
        projectError('IO_ERROR', `读取组件元 Schema 失败：${COMPONENT_META_SCHEMA_FILE}`, {
          path: '',
          hint: `specs 目录不可用：${specsDir}（用 --specs 指定）；原始错误：${error instanceof Error ? error.message : String(error)}`,
        }),
      ],
    };
  }
  const parsed = parseJsonStrict(text);
  if (!parsed.ok) {
    return {
      ok: false,
      errors: [
        projectError('INTERNAL_ERROR', `组件元 Schema 不是合法 JSON：${COMPONENT_META_SCHEMA_FILE}`, {
          path: '',
          hint: `这是工具链自身的 specs 文件损坏，不是项目问题；原始错误：${JSON.stringify(parsed.errors)}`,
        }),
      ],
    };
  }
  return { ok: true, document: parsed.value };
}

/**
 * 打开项目会话。
 *
 * 失败情形：项目打不开（Schema 违规 / 读盘失败 / 版本不支持）、specs 不可用。
 * 组件定义有问题**不算失败**（问题在 `session.componentIssues` 里）。
 */
export async function openProjectSession(
  projectRoot: string,
  options: OpenSessionOptions = {},
): Promise<OpenSessionResult> {
  const root = isAbsolute(projectRoot) ? projectRoot : resolve(process.cwd(), projectRoot);
  const specsDir = resolve(options.specsDir ?? DEFAULT_SPECS_DIR);

  const meta = await readComponentMetaSchema(specsDir);
  if (!meta.ok) {
    return meta;
  }

  let registry: SchemaRegistry;
  try {
    registry = await loadRegistry(specsDir);
  } catch (error) {
    return {
      ok: false,
      errors: [
        projectError('INTERNAL_ERROR', '加载 specs Schema 注册表失败', {
          path: '',
          hint: `specs 目录：${specsDir}；原始错误：${error instanceof Error ? error.message : String(error)}`,
        }),
      ],
    };
  }

  const fs = new NodeProjectFs(root);
  const opened = await Project.open(fs, { registry });
  if (!opened.ok) {
    return { ok: false, errors: opened.errors };
  }

  const loaded = await loadComponentCatalog({
    dir: resolve(root, COMPONENT_DIRECTORY),
    metaSchema: meta.document,
    metaSchemaId: COMPONENT_META_SCHEMA_FILE,
    ...(options.importModule === undefined ? {} : { importModule: options.importModule }),
  });

  return {
    ok: true,
    session: {
      root,
      fs,
      project: opened.project,
      registry,
      catalog: loaded.catalog,
      componentIssues: loaded.issues,
    },
  };
}
