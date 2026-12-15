/**
 * 从项目 `scripts/components/*.ts` 加载组件定义。
 *
 * ## 动态 import 的实测结论（2026-12-15，Bun 1.4.5）
 *
 * 工具链跑在 Bun 上，用 `import()` 加载项目脚本（ESM + TS）：
 *
 * 1. **仓库内可直接 import**：Bun 会读取根 `tsconfig.json` 的 `paths`，
 *    `import { defineComponent } from '@ventogame/scene'` 在**没有 node_modules 符号链接**的情况下
 *    也能解析成功（`packages/scene/src/index.ts`）。
 * 2. **仓库外（宿主项目）必须自备解析**：没有 tsconfig paths 也没有 node_modules 时，
 *    动态 import 失败并抛 `ResolveMessage: Cannot find package '@ventogame/core'`。
 * 3. **`Bun.plugin({ onResolve })` 对 bare specifier 无效**（实测两种写法都不生效），
 *    因此**不能**靠运行时插件注入别名。
 * 4. `defineComponent` 实际由 `@ventogame/scene` 导出，`@ventogame/core` **没有**这个导出
 *    （import 会得到 `SyntaxError: Export named 'defineComponent' not found`）。
 *    09-project-structure.md §7.1 的示例写的是 `@ventogame/core`，与代码不一致。
 *
 * 因此本层提供 `importModule` 注入点：默认用动态 import；
 * 宿主环境无法解析 `@ventogame/*` 时，由调用方（CLI / Validator 启动器）提供自己的加载器
 * （例如先 `bun build --target=bun` 打包，或在项目里补 node_modules/tsconfig paths）。
 * **本层不改 `packages/core` / `packages/scene`，也不写任何磁盘文件。**
 */

import { readdir } from 'node:fs/promises';
import { posix } from 'node:path';
import { pathToFileURL } from 'node:url';

import { createComponentCatalog, type CreateComponentCatalogResult } from './catalog';
import { isComponentDefinition } from './definition';
import type { ComponentDefinition, ComponentIssue, ComponentSource } from './types';

export interface LoadComponentCatalogOptions {
  /** 项目 `scripts/components` 目录（绝对路径或相对 cwd）。目录不存在视为「零组件」，不报错。 */
  readonly dir: string;
  /** `specs/component-schema.schema.json` 的文档（已解析 JSON）。 */
  readonly metaSchema: unknown;
  /** 元 Schema 的 id（仅用于报错信息）。 */
  readonly metaSchemaId?: string;
  /**
   * 模块加载器注入点。缺省 `import(pathToFileURL(file).href)`。
   * 返回值是模块命名空间对象（`export default` / 具名导出）。
   */
  readonly importModule?: (file: string) => Promise<unknown>;
}

const COMPONENT_SUFFIX = '.ts';
const DECLARATION_SUFFIX = '.d.ts';

const DEFAULT_IMPORT_HINT =
  '项目脚本必须能在 Bun 下直接 import：仓库内依赖根 tsconfig.json 的 paths 解析 @ventogame/*；' +
  '宿主项目需自备 node_modules 或 tsconfig paths。defineComponent 由 @ventogame/scene 导出（不是 @ventogame/core）。' +
  '也可用 loadComponentCatalog({ importModule }) 注入自定义加载器。';

/** 默认加载器：动态 import（ESM）。 */
async function defaultImportModule(file: string): Promise<unknown> {
  return import(pathToFileURL(file).href);
}

function errorText(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

function isMissingDirectory(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const code: unknown = (error as Record<string, unknown>)['code'];
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/**
 * 从模块命名空间里取出组件定义。
 *
 * 规则：`default` 导出优先，其余具名导出里凡是结构上像组件定义的也一并收集；
 * 一个都没有时返回空数组（调用方报「导出不是组件定义」）。
 */
function extractDefinitions(module: unknown): readonly ComponentDefinition[] {
  if (typeof module !== 'object' || module === null) {
    return [];
  }
  const record = module as Record<string, unknown>;
  const keys = Object.keys(record).sort((a, b) => {
    if (a === 'default') {
      return -1;
    }
    if (b === 'default') {
      return 1;
    }
    return a < b ? -1 : a > b ? 1 : 0;
  });
  const definitions: ComponentDefinition[] = [];
  for (const key of keys) {
    const value = record[key];
    if (isComponentDefinition(value)) {
      definitions.push(value);
    }
  }
  return definitions;
}

/**
 * 扫描 `scripts/components/*.ts`（**不递归**），动态 import 并构建 catalog。
 *
 * - 目录不存在 → 合法，零组件（`catalog.size === 0`，`issues` 为空）；
 * - 单个文件 import 抛错 / 导出不是组件定义 → 产出 `VALIDATION_FAILED` issue（带文件路径与原因），继续处理其余文件；
 * - 读取目录本身失败（非「不存在」）→ `IO_ERROR`。
 */
export async function loadComponentCatalog(
  options: LoadComponentCatalogOptions,
): Promise<CreateComponentCatalogResult> {
  const { dir, metaSchema } = options;
  const importModule = options.importModule ?? defaultImportModule;

  let names: readonly string[];
  try {
    names = (await readdir(dir)).filter(
      (name) => name.endsWith(COMPONENT_SUFFIX) && !name.endsWith(DECLARATION_SUFFIX),
    );
  } catch (error) {
    if (isMissingDirectory(error)) {
      return createComponentCatalog([], {
        metaSchema,
        ...(options.metaSchemaId === undefined ? {} : { metaSchemaId: options.metaSchemaId }),
      });
    }
    const empty = createComponentCatalog([], {
      metaSchema,
      ...(options.metaSchemaId === undefined ? {} : { metaSchemaId: options.metaSchemaId }),
    });
    return {
      catalog: empty.catalog,
      issues: [
        {
          code: 'IO_ERROR',
          path: '',
          message: `读取组件目录失败：${posix.normalize(dir)}（${errorText(error)}）`,
          hint: '确认 scripts/components 目录可读',
        },
      ],
    };
  }

  const sorted = [...names].sort();
  const sources: ComponentSource[] = [];
  const issues: ComponentIssue[] = [];

  for (const name of sorted) {
    const file = posix.join(dir, name);
    let module: unknown;
    try {
      module = await importModule(file);
    } catch (error) {
      issues.push({
        code: 'VALIDATION_FAILED',
        path: '',
        message: `加载组件脚本失败：${file}（${errorText(error)}）`,
        file,
        hint: DEFAULT_IMPORT_HINT,
      });
      continue;
    }

    const definitions = extractDefinitions(module);
    if (definitions.length === 0) {
      issues.push({
        code: 'VALIDATION_FAILED',
        path: '',
        message: `${file} 没有导出组件定义（期望 default 或具名导出满足 { type, schema, defaults }）`,
        file,
        hint: '用 defineComponent({ type, schema, defaults }) 声明并 export default',
      });
      continue;
    }

    for (const definition of definitions) {
      sources.push({ file, definition });
    }
  }

  const built = createComponentCatalog(sources, {
    metaSchema,
    ...(options.metaSchemaId === undefined ? {} : { metaSchemaId: options.metaSchemaId }),
  });

  return { catalog: built.catalog, issues: [...issues, ...built.issues] };
}
