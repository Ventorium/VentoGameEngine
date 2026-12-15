/**
 * `validateProject` —— `vento validate` 背后的 Validator（P0 切片 D2）。
 *
 * 职责：把项目**只读**读进来，跑完 `docs/architecture/09-project-structure.md` §10 列出的检查，
 * 产出对 AI 友好的结构化结果。
 *
 * 硬性约束：
 * - **零写入**：只使用 `ProjectFs` 的 `readText` / `exists` / `listDir`；
 * - **不抛裸异常**：所有失败进结果；工具链内部错误用 `INTERNAL_ERROR`（保留 cause 描述）；
 * - **收集全部错误**：任何一项失败都不中断后续检查；
 * - **不检查的项必须显式出现在 `skipped` 里**，绝不静默通过。
 *
 * 依赖方向：`validate/` → `schema/` + `json/` + `uid/` + `project/`（只读部分）+ `components/` + `scripts/`；
 * **不 import 任何 Runtime 包**（`@ventogame/core` / `scene` / `platform` / `engine`）。
 */

import { SchemaRegistry } from '../schema/registry';
import { DEFAULT_SPECS_DIR } from '../project/load';
import type { ProjectFs } from '../project/fs';
import { UID_TABLE_PATH } from '../project/layout';

import { ALWAYS_SKIPPED_CHECKS, CHECKS } from './checks';
import type { CheckId } from './checks';
import { ValidationContext, type CheckFunction } from './context';
import { checkBundleBudget } from './check-bundles';
import { checkComponents } from './check-components';
import { checkJsonCanonical, checkJsonSchema } from './check-json';
import { checkReferences, checkUidConsistency } from './check-references';
import { checkSceneSemantics } from './check-scene';
import { checkScripts } from './check-scripts';
import { checkDirectoryStructure } from './check-structure';
import { IssueCollector, sortIssues } from './issues';
import { readSnapshot } from './snapshot';
import type { ValidateProjectOptions, ValidationResult, ValidationStats } from './types';

export { ALWAYS_SKIPPED_CHECKS, CHECKS, describeCheck } from './checks';
export type { CheckDescriptor, CheckId, CheckLevel, CheckStatus } from './checks';
export { COMPONENT_DIRECTORY, DEFAULT_COMPONENT_META_SCHEMA_ID } from './check-components';
export { SCRIPT_DIRECTORY } from './check-scripts';
export { UID_REGISTERABLE_DIRECTORIES } from './snapshot';
export type { ProjectSnapshot, RawUidEntry, SnapshotFile } from './snapshot';
export type { CheckFunction } from './context';
export type {
  ComponentCatalogLoader,
  ScriptScanner,
  SkippedCheck,
  ValidateProjectOptions,
  ValidationIssue,
  ValidationResult,
  ValidationSeverity,
  ValidationStats,
} from './types';

const EMPTY_STATS: ValidationStats = {
  filesScanned: 0,
  dataFiles: 0,
  scenes: 0,
  entities: 0,
  componentInstances: 0,
  references: 0,
  scripts: 0,
  uidEntries: 0,
  durationMs: 0,
};

function causeText(error: unknown): string {
  if (error instanceof Error) {
    return `${error.name}: ${error.message}`;
  }
  return String(error);
}

async function loadRegistry(
  options: ValidateProjectOptions,
  issues: IssueCollector,
): Promise<SchemaRegistry | undefined> {
  if (options.registry !== undefined) {
    return options.registry;
  }
  try {
    return await SchemaRegistry.load(options.specsDir ?? DEFAULT_SPECS_DIR);
  } catch (error) {
    issues.error('json-schema', 'INTERNAL_ERROR', `加载 specs/ 失败：${causeText(error)}`, {
      path: '',
      hint: '检查 specsDir 指向的目录是否存在且可读；这是工具链配置问题，不是项目数据问题',
    });
    return undefined;
  }
}

async function runCheck(context: ValidationContext, id: CheckId, check: CheckFunction): Promise<void> {
  try {
    await check(context);
  } catch (error) {
    context.issues.error(id, 'INTERNAL_ERROR', `检查项 ${id} 内部错误：${causeText(error)}`, {
      path: '',
      hint: '这是工具链缺陷（不是项目数据问题）；请附项目快照上报',
    });
  }
}

/**
 * 校验项目。
 *
 * @param project 项目文件系统（`Project.open` 用的同一个 `ProjectFs`）。Validator 自己重新只读读盘，
 *                不复用 `Project` 的内存模型 —— `loadProject` 遇到任何错误就整体失败，
 *                而 Validator 必须收集全部错误。
 * @param options Schema / 组件 catalog / 脚本扫描器注入点。
 */
export async function validateProject(
  project: ProjectFs,
  options: ValidateProjectOptions = {},
): Promise<ValidationResult> {
  const started = performance.now();
  const loadIssues = new IssueCollector();
  let context: ValidationContext | undefined;

  try {
    const registry = await loadRegistry(options, loadIssues);
    const snapshot = await readSnapshot(project, loadIssues);

    context = new ValidationContext(project, registry, snapshot, options);
    context.issues.addAll(loadIssues.all());
    for (const descriptor of ALWAYS_SKIPPED_CHECKS) {
      context.skip(descriptor.id, descriptor.reason ?? '本切片未实现');
    }

    context.stats.filesScanned = snapshot.files.length;
    context.stats.dataFiles = snapshot.files.filter(
      (file) => file.path !== snapshot.manifest?.path && file.path !== UID_TABLE_PATH,
    ).length;

    await runCheck(context, 'directory-structure', checkDirectoryStructure);
    await runCheck(context, 'json-schema', checkJsonSchema);
    await runCheck(context, 'json-canonical', checkJsonCanonical);
    await runCheck(context, 'uid-consistency', checkUidConsistency);
    await runCheck(context, 'reference-integrity', checkReferences);
    await runCheck(context, 'script-platform-api', checkScripts);
    await runCheck(context, 'component-definition', checkComponents);
    await runCheck(context, 'scene-semantics', checkSceneSemantics);
    await runCheck(context, 'bundle-budget', checkBundleBudget);

    const sorted = sortIssues(context.issues.all());
    const stats = context.stats;

    return {
      ok: sorted.every((issue) => issue.severity !== 'error'),
      errors: sorted.filter((issue) => issue.severity === 'error'),
      warnings: sorted.filter((issue) => issue.severity === 'warning'),
      skipped: [...context.skipped()],
      stats: {
        filesScanned: stats.filesScanned,
        dataFiles: stats.dataFiles,
        scenes: stats.scenes,
        entities: stats.entities,
        componentInstances: stats.componentInstances,
        references: stats.references,
        scripts: stats.scripts,
        uidEntries: stats.uidEntries,
        durationMs: Math.round((performance.now() - started) * 100) / 100,
      },
    };
  } catch (error) {
    // 兜底：Validator 绝不抛裸异常
    const fallback = [
      ...loadIssues.all(),
      ...(context === undefined ? [] : context.issues.all()),
      {
        code: 'INTERNAL_ERROR' as const,
        check: 'json-schema' as const,
        severity: 'error' as const,
        path: '',
        pointer: '',
        message: `Validator 内部错误：${causeText(error)}`,
        hint: '这是工具链缺陷（不是项目数据问题）；请附项目快照上报',
      },
    ];
    const all = sortIssues(fallback);
    return {
      ok: false,
      errors: all.filter((issue) => issue.severity === 'error'),
      warnings: all.filter((issue) => issue.severity === 'warning'),
      skipped: ALWAYS_SKIPPED_CHECKS.map((descriptor) => ({
        check: descriptor.id,
        reason: descriptor.reason ?? '本切片未实现',
      })),
      stats: { ...EMPTY_STATS, durationMs: Math.round((performance.now() - started) * 100) / 100 },
    };
  }
}

/** 全部检查项 id（`CHECKS` 的顺序），供 CLI / MCP 枚举。 */
export function listCheckIds(): readonly CheckId[] {
  return CHECKS.map((descriptor) => descriptor.id);
}
