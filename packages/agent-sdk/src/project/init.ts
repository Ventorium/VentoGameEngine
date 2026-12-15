/**
 * `init` —— 生成强制目录结构（`docs/architecture/09-project-structure.md` §2、ADR-0010 §1）。
 *
 * 产出：
 * - 全部强制目录（含空的 `scripts/systems`、`assets/src`、`tests` 等）；
 * - 最小合法 `vento.project.json`（入口场景用 UID + path 双轨）；
 * - 入口场景 `scenes/<id>.scene.json`；
 * - `.vento/uids.json`（登记入口场景）；
 * - `builds/.gitignore`（构建产物不入库）；
 * - `.vento/.gitignore`（操作日志不入库，理由见 `oplog.ts`）。
 *
 * 目标目录非空时默认拒绝（`VALIDATION_FAILED` + hint），必须显式 `allowNonEmpty`。
 * 全部产出在提交前经过 Schema 校验；失败不产生任何磁盘写入。
 */

import { SchemaRegistry } from '../schema/registry';
import { UidRegistry } from '../uid/registry';

import { projectError } from './errors';
import type { ProjectFs } from './fs';
import { DEFAULT_SPECS_DIR, SUPPORTED_VENTO_VERSIONS } from './load';
import { PROJECT_MANIFEST_PATH, REQUIRED_DIRECTORIES, UID_TABLE_PATH } from './layout';
import { Transaction, type OperationResult } from './transaction';

export interface InitPlatformConfig {
  readonly backend?: 'auto' | 'webgpu' | 'webgl2';
  readonly minFeatureLevel?: number;
  readonly subpackages?: readonly string[];
}

export interface InitOptions {
  /** 项目稳定 ID（`^[a-z0-9][a-z0-9-]*$`，由 Schema 校验）。 */
  readonly id: string;
  /** 项目显示名。 */
  readonly name: string;
  /** 项目清单格式版本，缺省 `'0.1'`。 */
  readonly vento?: string;
  /** 入口场景 id，缺省 `'main'`（路径 `scenes/<id>.scene.json`）。 */
  readonly entrySceneId?: string;
  /** 入口场景显示名，缺省用项目名。 */
  readonly entrySceneName?: string;
  readonly platforms?: Readonly<Record<string, InitPlatformConfig>>;
  readonly services?: readonly string[];
  readonly quality?: { readonly targetFPS?: number };
  /** 目标目录非空时是否允许继续（默认拒绝）。 */
  readonly allowNonEmpty?: boolean;
  readonly specsDir?: string;
  readonly registry?: SchemaRegistry;
}

const BUILDS_GITIGNORE = '*\n!.gitignore\n';
const VENTO_GITIGNORE = 'oplog.json\noplog/\n';

export async function initProject(fs: ProjectFs, options: InitOptions): Promise<OperationResult> {
  const registry = options.registry ?? (await SchemaRegistry.load(options.specsDir ?? DEFAULT_SPECS_DIR));
  const supported = SUPPORTED_VENTO_VERSIONS;
  const vento = options.vento ?? supported[0] ?? '0.1';
  if (!supported.includes(vento)) {
    return {
      ok: false,
      errors: [
        projectError('VERSION_MISMATCH', `不支持的项目清单版本 "${vento}"`, {
          path: PROJECT_MANIFEST_PATH,
          pointer: '/vento',
          hint: `受支持的版本：${supported.join(' / ')}`,
        }),
      ],
    };
  }

  const rootListing = await fs.listDir('');
  if (!rootListing.ok && rootListing.reason === 'IO_ERROR') {
    return {
      ok: false,
      errors: [projectError('IO_ERROR', `读取目标目录失败：${rootListing.message}`, { path: '' })],
    };
  }
  if (rootListing.ok && rootListing.entries.length > 0 && options.allowNonEmpty !== true) {
    return {
      ok: false,
      errors: [
        projectError('VALIDATION_FAILED', `目标目录非空（已有 ${rootListing.entries.length} 个条目）`, {
          path: '',
          hint: 'vento init 只在空目录生成骨架；确认要覆盖/合并时显式传 allowNonEmpty: true',
        }),
      ],
    };
  }

  const sceneId = options.entrySceneId ?? 'main';
  const scenePath = `scenes/${sceneId}.scene.json`;
  const uidRegistry = UidRegistry.empty();
  const registered = uidRegistry.register(scenePath);
  if (!registered.ok) {
    return {
      ok: false,
      errors: registered.errors.map((issue) =>
        projectError('INTERNAL_ERROR', `生成入口场景 UID 失败：${issue.message}`, { path: scenePath }),
      ),
    };
  }
  const entryUid = registered.value;

  const manifest: Record<string, unknown> = {
    vento,
    id: options.id,
    name: options.name,
    entry: { uid: entryUid, path: scenePath },
  };
  if (options.platforms !== undefined) {
    manifest['platforms'] = options.platforms;
  } else {
    manifest['platforms'] = { web: { backend: 'auto', minFeatureLevel: 0 } };
  }
  if (options.services !== undefined) {
    manifest['services'] = options.services;
  }
  if (options.quality !== undefined) {
    manifest['quality'] = options.quality;
  }

  const scene: Record<string, unknown> = {
    version: 1,
    id: sceneId,
    name: options.entrySceneName ?? options.name,
    entities: [],
  };

  const transaction = new Transaction({ fs, registry, kind: 'init' });
  for (const directory of REQUIRED_DIRECTORIES) {
    transaction.createDirectory(directory);
  }
  transaction.writeJson(PROJECT_MANIFEST_PATH, manifest);
  transaction.writeJson(scenePath, scene);
  transaction.writeJson(UID_TABLE_PATH, uidRegistry.toDocument());
  transaction.writeText('builds/.gitignore', BUILDS_GITIGNORE);
  transaction.writeText('.vento/.gitignore', VENTO_GITIGNORE);

  return transaction.commit();
}
