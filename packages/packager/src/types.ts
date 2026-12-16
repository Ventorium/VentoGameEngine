/**
 * `@ventogame/packager` 对外类型（纯数据，可直接序列化）。
 *
 * 约定：
 * - 输入对象只读，packager 不修改调用方数据；
 * - 所有路径都是项目内相对 POSIX 路径（不包含宿主绝对路径/用户名）；
 * - 所有输出确定性、无时间戳/随机数。
 */

import type { PlatformServiceName } from './matrix';

export type DeviceOrientation = 'portrait' | 'landscape' | 'landscapeLeft' | 'landscapeRight';
export type RenderBackend = 'auto' | 'webgpu' | 'webgl2';
export type BundleDelivery = 'bundled' | 'subpackage' | 'remote';

export interface AssetRefInput {
  readonly uid: string;
  readonly path: string;
}

export interface TargetDeclarationInput {
  readonly platform: string;
  readonly channel?: string;
  readonly backend?: RenderBackend;
  readonly minFeatureLevel?: number;
  /** target `subpackages`：列出平台分包边界（`bundles/*.bundle.json` 路径）。 */
  readonly subpackages?: readonly string[];
  /** 可选：声明为微信独立分包的分包 bundle 路径（必须是 `subpackages` 的子集）。 */
  readonly independentSubpackages?: readonly string[];
  /** 微信 `game.json` 的 `deviceOrientation`；缺省 `portrait`（官方默认值）。 */
  readonly deviceOrientation?: DeviceOrientation;
  /** `deviceOrientation` 的别名（两者同时给出时必须一致）。 */
  readonly orientation?: DeviceOrientation;
  readonly [key: string]: unknown;
}

export interface PlatformConfigInput {
  readonly backend?: RenderBackend;
  readonly minFeatureLevel?: number;
  readonly subpackages?: readonly string[];
  readonly deviceOrientation?: DeviceOrientation;
  readonly [key: string]: unknown;
}

/**
 * 项目清单输入（结构兼容 `vento.project.json`）。
 *
 * `targets` 的权威定义见 `docs/architecture/08-platform-services.md` §6 与 `specs/project.schema.json`：
 * `{ targets: { web: { platform: 'browser', channel: 'none' }, ... } }`。
 */
export interface PackagerManifest {
  readonly vento?: string;
  readonly id?: string;
  readonly name?: string;
  readonly targets?: Readonly<Record<string, TargetDeclarationInput>>;
  readonly platforms?: Readonly<Record<string, PlatformConfigInput>>;
  readonly services?: readonly string[];
  /** 可选：项目级默认朝向（target 级配置优先）。 */
  readonly deviceOrientation?: DeviceOrientation;
  /** `deviceOrientation` 的别名。 */
  readonly orientation?: DeviceOrientation;
  readonly [key: string]: unknown;
}

/** bundle 输入（结构兼容 `bundles/*.bundle.json` + CLI 注入的来源路径）。 */
export interface PackageBundle {
  readonly version?: number;
  readonly id: string;
  readonly name?: string;
  readonly delivery?: BundleDelivery;
  readonly priority?: number;
  readonly estimatedBytes?: number;
  readonly includes?: readonly AssetRefInput[];
  readonly preloadWith?: AssetRefInput | null;
  /** 项目内来源路径；缺省按约定推导为 `bundles/<id>.bundle.json`。 */
  readonly path?: string;
  readonly [key: string]: unknown;
}

export interface BuildSelector {
  /** 项目清单 `targets` 中声明的目标名（对应 CLI `--target`）。 */
  readonly targetName?: string;
  /** `targetName` 的别名（兼容旧调用方）。 */
  readonly targetKey?: string;
  /** 运行平台（与 `targetName` 二选一）。 */
  readonly platform?: string;
  /** 发行渠道（仅与 `platform` 搭配；缺省 `none`）。 */
  readonly channel?: string;
}

export interface ResolvedBuildTarget {
  readonly targetName: string;
  readonly platform: string;
  readonly channel: string;
  readonly backend: RenderBackend;
  readonly minFeatureLevel: number;
  readonly deviceOrientation: DeviceOrientation;
  /** target 声明的分包边界（保持声明顺序；plan 中会再校验并按 root 排序输出）。 */
  readonly subpackages: readonly string[];
  /** target 声明的独立分包（subpackage 路径子集）。 */
  readonly independentSubpackages: readonly string[];
  /** 项目清单声明的服务依赖（升序）。 */
  readonly services: readonly PlatformServiceName[];
  /** 该组合实际提供的服务。 */
  readonly supportedServices: readonly PlatformServiceName[];
  readonly supportsSubpackages: boolean;
  readonly evidence: string;
}

export interface PackageInput {
  readonly manifest: PackagerManifest;
  readonly bundles: readonly PackageBundle[];
}

export interface BuildPackageOptions extends PackageInput, BuildSelector {
  /** 预留：项目内文件路径清单；本切片只做配置/清单，不打包真实二进制资源（可选、不参与计算）。 */
  readonly files?: readonly string[];
}

export interface PlanPackageOptions extends PackageInput, BuildSelector {
  /** 已解析的目标；给出时忽略 `targetName`/`platform`/`channel`。 */
  readonly target?: ResolvedBuildTarget;
  readonly files?: readonly string[];
}

export interface BundleSummary {
  readonly id: string;
  readonly path: string;
  readonly name: string;
  readonly delivery: BundleDelivery;
  readonly priority: number | null;
  readonly estimatedBytes: number;
  readonly includes: readonly AssetRefInput[];
  readonly preloadWith: AssetRefInput | null;
}

export interface PlannedBundle extends BundleSummary {
  readonly delivery: BundleDelivery;
}

export interface PlannedSubpackage {
  readonly name: string;
  readonly root: string;
  readonly independent: boolean;
  readonly bundle: PlannedBundle;
  readonly estimatedBytes: number;
}

export interface WeChatSubpackageConfig {
  readonly name: string;
  readonly root: string;
  readonly independent?: true;
}

export interface WeChatGameConfig {
  readonly deviceOrientation: DeviceOrientation;
  readonly subpackages?: readonly WeChatSubpackageConfig[];
}

export interface RemoteBundlesDocument {
  readonly schemaVersion: 1;
  readonly target: {
    readonly platform: string;
    readonly channel: string;
  };
  readonly bundles: readonly BundleSummary[];
}

export interface PackagerWarning {
  readonly code: 'ESTIMATED_BYTES_MISSING' | 'PRIORITY_MISSING';
  readonly path: string;
  readonly message: string;
}

export type BudgetViolationCode =
  | 'MAIN_PACKAGE_BUDGET_EXCEEDED'
  | 'TOTAL_PACKAGE_BUDGET_EXCEEDED'
  | 'INDEPENDENT_SUBPACKAGE_BUDGET_EXCEEDED';

export interface SubpackageBudgetEntry {
  readonly name: string;
  readonly root: string;
  readonly independent: boolean;
  readonly estimatedBytes: number;
  readonly limitBytes: number | null;
  readonly exceeded: boolean;
}

export interface PackageBudgetLimits {
  readonly mainBytes: number | null;
  readonly totalBytes: number | null;
  readonly independentSubpackageBytes: number | null;
  readonly ordinarySubpackageBytes: number | null;
}

export interface BudgetViolation {
  readonly code: BudgetViolationCode;
  readonly scope: 'main' | 'total' | 'subpackage';
  readonly name: string | null;
  readonly root: string | null;
  readonly estimatedBytes: number;
  readonly limitBytes: number;
  readonly message: string;
  readonly path: string;
  readonly hint: string;
}

export interface PackageBudget {
  /** 明确标注：这是按声明 `estimatedBytes` 的估算，不是真实文件字节测量。 */
  readonly estimated: true;
  readonly basis: 'declared-estimatedBytes';
  readonly mainBytes: number;
  readonly remoteBytes: number;
  readonly totalBytes: number;
  readonly subpackages: readonly SubpackageBudgetEntry[];
  readonly limits: PackageBudgetLimits;
  readonly limitsSource: string | null;
  readonly passed: boolean;
  readonly violations: readonly BudgetViolation[];
}

export interface BuildTargetDocument {
  readonly name: string;
  readonly platform: string;
  readonly channel: string;
  readonly backend: RenderBackend;
  readonly minFeatureLevel: number;
  readonly deviceOrientation: DeviceOrientation;
  readonly services: readonly PlatformServiceName[];
  readonly supportedServices: readonly PlatformServiceName[];
  readonly subpackageSupport: boolean;
  readonly evidence: string;
}

export interface BuildManifestDocument {
  readonly schemaVersion: 1;
  readonly generator: {
    readonly name: '@ventogame/packager';
    readonly version: string;
  };
  readonly project: {
    readonly id: string;
    readonly name: string;
  };
  readonly target: BuildTargetDocument;
  readonly packages: {
    readonly main: {
      readonly bundles: readonly BundleSummary[];
      readonly estimatedBytes: number;
    };
    readonly subpackages: readonly PlannedSubpackage[];
    readonly remote: {
      readonly bundles: readonly BundleSummary[];
      readonly estimatedBytes: number;
    };
  };
  readonly budget: PackageBudget;
  readonly artifacts: readonly string[];
  readonly warnings: readonly PackagerWarning[];
}

export interface PackagePlan {
  readonly target: ResolvedBuildTarget;
  readonly classification: {
    readonly main: readonly PlannedBundle[];
    readonly subpackages: readonly PlannedSubpackage[];
    readonly remote: readonly PlannedBundle[];
  };
  readonly budget: PackageBudget;
  readonly warnings: readonly PackagerWarning[];
  readonly documents: {
    readonly buildManifest: BuildManifestDocument;
    readonly gameConfig: WeChatGameConfig | undefined;
    readonly remoteBundles: RemoteBundlesDocument;
  };
  /** 输出文件内容（相对输出目录路径 → 文本）；不包含二进制资源。 */
  readonly artifacts: Readonly<Record<string, string>>;
}
