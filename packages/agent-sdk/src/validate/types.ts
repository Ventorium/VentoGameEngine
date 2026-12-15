/**
 * Validator 的对外类型（P0 切片 D2）。
 *
 * 约束：
 * - 错误结构与 C1 的 `ProjectError` 对齐（`code` / `path` / `pointer` / `message` / `hint?`），
 *   额外增加 `severity`（error / warning）、`check`（哪一项检查产出的）与脚本专用的 `line` / `column`。
 * - **零写入**：Validator 只使用 `ProjectFs` 的只读能力（`readText` / `exists` / `listDir`）。
 * - **不抛裸异常**：所有失败都进 `ValidationResult`；工具链内部错误用 `INTERNAL_ERROR`。
 */

import type { ComponentCatalog, CreateComponentCatalogResult } from '../components/catalog';
import type { ComponentIssue } from '../components/types';
import type { ProjectErrorCode } from '../project/errors';
import type { ProjectFs } from '../project/fs';
import type { SchemaRegistry } from '../schema/registry';
import type { ScanScriptTreeResult } from '../scripts/types';

import type { CheckId } from './checks';

export type ValidationSeverity = 'error' | 'warning';

/** 对 AI 友好的结构化问题。 */
export interface ValidationIssue {
  /** 统一错误码（`docs/architecture/06-agent-api.md` §2.2）。 */
  readonly code: ProjectErrorCode;
  /** 产出该问题的检查项。 */
  readonly check: CheckId;
  readonly severity: ValidationSeverity;
  /** 项目内相对 POSIX 文件路径；与具体文件无关时为 `""`。 */
  readonly path: string;
  /** 数据内位置，RFC 6901 JSON Pointer；不适用时为 `""`。 */
  readonly pointer: string;
  readonly message: string;
  /** 可操作的修复提示。 */
  readonly hint?: string;
  /** 脚本类问题保留源码位置（1 起始）。 */
  readonly line?: number;
  readonly column?: number;
}

/** 显式未检查的项（绝不静默通过）。 */
export interface SkippedCheck {
  readonly check: CheckId;
  readonly reason: string;
}

/** 诊断用统计（仅供 CLI / AI 判断规模与耗时，不参与 `ok` 判定）。 */
export interface ValidationStats {
  /** 实际读盘并解析的项目 JSON 文件数（含清单与 UID 表）。 */
  readonly filesScanned: number;
  /** 数据文件数（scenes / resources / env / bundles / services）。 */
  readonly dataFiles: number;
  readonly scenes: number;
  readonly entities: number;
  readonly componentInstances: number;
  /** 扫描到的 UID + path 引用点数量。 */
  readonly references: number;
  /** 扫描的脚本文件数。 */
  readonly scripts: number;
  /** UID 表条目数。 */
  readonly uidEntries: number;
  /** 耗时（毫秒，`performance.now()` 差值，仅供诊断）。 */
  readonly durationMs: number;
}

export interface ValidationResult {
  /** 仅当 `errors` 为空时为 `true`（警告与 skipped 不影响）。 */
  readonly ok: boolean;
  readonly errors: readonly ValidationIssue[];
  readonly warnings: readonly ValidationIssue[];
  readonly skipped: readonly SkippedCheck[];
  readonly stats: ValidationStats;
}

/** 组件 catalog 加载器注入点（复用 C2 的 `loadComponentCatalog`）。 */
export type ComponentCatalogLoader = (input: {
  readonly fs: ProjectFs;
  /** 项目内目录，固定为 `scripts/components`。 */
  readonly directory: string;
  /** `specs/component-schema.schema.json` 的文档。 */
  readonly metaSchema: unknown;
  readonly metaSchemaId: string;
}) => Promise<CreateComponentCatalogResult>;

/** 脚本扫描器注入点（复用 C2 的 `scanScriptTree`）。 */
export type ScriptScanner = (input: {
  readonly fs: ProjectFs;
  /** 项目内目录，固定为 `scripts`。 */
  readonly directory: string;
  readonly includeWarnings: boolean;
}) => Promise<ScanScriptTreeResult>;

export interface ValidateProjectOptions {
  /** 预先加载好的 Schema 注册表；缺省按 `specsDir` 加载。 */
  readonly registry?: SchemaRegistry;
  /** `specs/` 目录（可配置）；缺省用仓库内 `specs/`。 */
  readonly specsDir?: string;
  /** 支持的项目清单版本；缺省 `['0.1']`。 */
  readonly supportedVentoVersions?: readonly string[];
  /**
   * 宿主项目根目录（绝对路径）。
   *
   * 仅在**没有**注入 `componentCatalog` / `loadComponents` / `scanScripts` 时使用：
   * 默认组件加载器与脚本扫描器需要真实磁盘路径（`loadComponentCatalog` / `scanScriptTree` 走 `node:fs`）。
   * 不提供且未注入时，脚本检查仍会用 `ProjectFs` + `scanScript` 完成，
   * 组件相关两项则**显式跳过**。
   */
  readonly projectRoot?: string;
  /** 直接注入已构建的组件 catalog（测试 / MCP 沙箱）。 */
  readonly componentCatalog?: ComponentCatalog;
  /** 与 `componentCatalog` 配套的加载期问题。 */
  readonly componentIssues?: readonly ComponentIssue[];
  /** 注入组件 catalog 加载器。 */
  readonly loadComponents?: ComponentCatalogLoader;
  /** 组件元 Schema id；缺省 `component-schema.schema.json`。 */
  readonly componentMetaSchemaId?: string;
  /** 传给默认 `loadComponentCatalog` 的模块加载器注入点。 */
  readonly importModule?: (file: string) => Promise<unknown>;
  /** 注入脚本扫描器；缺省用 `ProjectFs` + `scanScript`（等价于 `scanScriptTree`）。 */
  readonly scanScripts?: ScriptScanner;
  /** 是否附带脚本警告（TODO 密度 / 文件过大）；缺省 false。 */
  readonly includeScriptWarnings?: boolean;
  /** 可选的全项目 bundle 体积预算（字节）；超出只产出警告。 */
  readonly bundleBudgetBytes?: number;
}
