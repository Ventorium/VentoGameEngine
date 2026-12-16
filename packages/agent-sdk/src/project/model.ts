/**
 * 项目内存模型。
 *
 * 加载只做三件事：**严格解析 → Schema 校验 → 版本检查**。
 * 引用存在性、UID/path 一致性等**语义校验留给 Validator**（本切片不做）。
 */

import type { SchemaRegistry } from '../schema/registry';
import type { UidRegistry } from '../uid/registry';

import type { ProjectFileKind } from './layout';

export interface ProjectFile {
  /** 项目内相对 POSIX 路径。 */
  readonly path: string;
  readonly kind: ProjectFileKind;
  /** `specs/` 里的 Schema id（`services/ads.json` → `ads.schema.json`；其余 `services/*.json` 目前无 Schema）。 */
  readonly schemaId: string | undefined;
  /** 磁盘上的原文。 */
  readonly text: string;
  /** 严格解析后的数据。 */
  readonly data: unknown;
  /** 原文是否已是 canonical 形式（`vento fmt` 是否需要改它）。 */
  readonly canonical: boolean;
}

export interface ProjectModel {
  /** 项目清单（`vento.project.json`）。 */
  readonly manifest: ProjectFile;
  /** UID 映射表文件；`.vento/uids.json` 缺失时为 `undefined`（此时 `uids` 为空表）。 */
  readonly uidTable: ProjectFile | undefined;
  readonly uids: UidRegistry;
  /** 数据文件（scenes / resources / env / bundles / services），按路径升序。 */
  readonly files: ReadonlyMap<string, ProjectFile>;
  /** 存在的强制目录（升序）。 */
  readonly presentDirectories: readonly string[];
  /** 缺失的强制目录（升序）。 */
  readonly missingDirectories: readonly string[];
  readonly registry: SchemaRegistry;
}
