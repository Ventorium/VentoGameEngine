/**
 * 检查项 7 / 8：组件 `schema` 与实现一致 + 组件实例校验。
 *
 * - catalog 由调用方注入（`componentCatalog` / `loadComponents`），或由 Validator 通过
 *   `projectRoot` 调用 C2 的 `loadComponentCatalog`（目录固定为项目约定的 `scripts/components`）；
 * - **两者都没有时显式跳过**，绝不把「没有 catalog」伪装成「组件类型未注册」；
 * - 定义一致性用 `catalog.checkDefinition(type)`；
 * - 实例校验用 `catalog.validateInstance(type, raw, { pathPrefix })`，未注册类型 → `COMPONENT_NOT_FOUND`。
 */

import { posix } from 'node:path';

import { loadComponentCatalog } from '../components/load';
import type { ComponentCatalog, CreateComponentCatalogResult } from '../components/catalog';
import type { ComponentIssue } from '../components/types';
import { isValidProjectPath } from '../project/paths';
import { joinPointer } from '../schema/pointer';

import type { ValidationContext } from './context';
import type { SnapshotFile } from './snapshot';

export const COMPONENT_DIRECTORY = 'scripts/components';
export const DEFAULT_COMPONENT_META_SCHEMA_ID = 'component-schema.schema.json';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 组件声明文件 → 项目内相对路径；无法还原时返回 `""`（**绝不泄漏宿主绝对路径**）。 */
function toProjectRelative(file: string | undefined, projectRoot: string | undefined): string {
  if (file === undefined) {
    return '';
  }
  let normalized = file.split('\\').join('/');
  if (projectRoot !== undefined) {
    const root = projectRoot.split('\\').join('/').replace(/\/+$/, '');
    if (normalized.startsWith(`${root}/`)) {
      normalized = normalized.slice(root.length + 1);
    }
  }
  return isValidProjectPath(normalized) ? normalized : '';
}

function basename(file: string): string {
  const parts = file.split('\\').join('/').split('/');
  return parts[parts.length - 1] ?? file;
}

function addDefinitionIssue(context: ValidationContext, issue: ComponentIssue): void {
  const path = toProjectRelative(issue.file, context.options.projectRoot);
  const suffix = path === '' && issue.file !== undefined ? `（声明文件：${basename(issue.file)}）` : '';
  context.issues.add({
    code: issue.code,
    check: 'component-definition',
    severity: 'error',
    path,
    pointer: issue.path,
    message: `${issue.message}${suffix}`,
    ...(issue.hint === undefined ? {} : { hint: issue.hint }),
  });
}

async function resolveCatalog(context: ValidationContext): Promise<CreateComponentCatalogResult | undefined> {
  const { options, registry } = context;

  if (options.componentCatalog !== undefined) {
    return { catalog: options.componentCatalog, issues: options.componentIssues ?? [] };
  }

  if (options.loadComponents !== undefined) {
    const metaSchema = registry?.getDocument(options.componentMetaSchemaId ?? DEFAULT_COMPONENT_META_SCHEMA_ID);
    if (metaSchema === undefined) {
      return undefined;
    }
    return options.loadComponents({
      fs: context.fs,
      directory: COMPONENT_DIRECTORY,
      metaSchema,
      metaSchemaId: options.componentMetaSchemaId ?? DEFAULT_COMPONENT_META_SCHEMA_ID,
    });
  }

  if (options.projectRoot === undefined || registry === undefined) {
    return undefined;
  }

  const metaSchemaId = options.componentMetaSchemaId ?? DEFAULT_COMPONENT_META_SCHEMA_ID;
  if (!registry.has(metaSchemaId)) {
    return undefined;
  }
  return loadComponentCatalog({
    dir: posix.join(options.projectRoot.split('\\').join('/'), COMPONENT_DIRECTORY),
    metaSchema: registry.getDocument(metaSchemaId),
    metaSchemaId,
    ...(options.importModule === undefined ? {} : { importModule: options.importModule }),
  });
}

function sceneFiles(context: ValidationContext): readonly SnapshotFile[] {
  return context.snapshot.files.filter((file) => file.kind === 'scene' && file.parsed);
}

export async function checkComponents(context: ValidationContext): Promise<void> {
  const loaded = await resolveCatalog(context);

  if (loaded === undefined) {
    const reason =
      '没有可用的组件 catalog：未注入 componentCatalog / loadComponents，且未提供 projectRoot（或缺少组件元 Schema）；组件定义与实例均未检查';
    context.skip('component-definition', reason);
    context.skip('component-instance', reason);
    return;
  }

  const catalog: ComponentCatalog = loaded.catalog;

  for (const issue of loaded.issues) {
    addDefinitionIssue(context, issue);
  }
  for (const entry of catalog.list()) {
    for (const issue of catalog.checkDefinition(entry.type)) {
      addDefinitionIssue(context, issue);
    }
  }

  for (const file of sceneFiles(context)) {
    const data = file.data;
    if (!isPlainObject(data) || !Array.isArray(data['entities'])) {
      continue;
    }
    const entities = data['entities'] as readonly unknown[];
    entities.forEach((entity, index) => {
      if (!isPlainObject(entity)) {
        return;
      }
      const components = entity['components'];
      if (!isPlainObject(components)) {
        return;
      }
      for (const type of Object.keys(components)) {
        context.stats.componentInstances += 1;
        const pathPrefix = joinPointer('', 'entities', String(index), 'components', type);
        for (const issue of catalog.validateInstance(type, components[type], { pathPrefix })) {
          context.issues.add({
            code: issue.code,
            check: 'component-instance',
            severity: 'error',
            path: file.path,
            pointer: issue.path,
            message: issue.message,
            ...(issue.hint === undefined ? {} : { hint: issue.hint }),
          });
        }
      }
    });
  }
}
