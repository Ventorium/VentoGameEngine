/**
 * `@ventogame/packager` — VentoGame 平台资源分包打包器（P5 垂直切片）。
 *
 * 纯 TS 核心（不访问 Node/DOM/fs/计时器/随机/墙钟，不写磁盘）；
 * CLI 负责读写：读取项目走 agent-sdk Project API，产物由 CLI 写入 `builds/` 或 `--out`。
 *
 * 导出面：
 * - 目标/渠道矩阵与服务能力表；
 * - `resolveBuildTarget(manifest, selector)`；
 * - `planPackage(options)`（含预算 violations，不抛预算错）；
 * - `buildPackage(options)`（预算超限抛 `EngineError`，不静默产出超限包）；
 * - 微信包体限制常量与来源说明。
 */

export {
  BUILD_TARGET_MATRIX,
  PLATFORM_SERVICES,
  findBuildTargetMatrixEntry,
  formatAvailableBuildCombinations,
  listAvailableBuildCombinations,
} from './matrix';
export type {
  AvailableBuildCombination,
  BuildSupportStatus,
  BuildTargetMatrixEntry,
  PlatformServiceName,
} from './matrix';

export { isPackagerBundlePath, isPackagerProjectPath, resolveBuildTarget } from './target';

export { normalizeBundles, validatePreloadGraph } from './bundles';
export type { NormalizedBundles } from './bundles';

export {
  PACKAGER_GENERATOR,
  PACKAGER_IDENTITY,
  SUBPACKAGE_ROOT_PREFIX,
  WECHAT_GAME_JS_LIMIT_SOURCE,
  WECHAT_PACKAGE_LIMITS,
  WECHAT_SUBPACKAGE_LIMITS_SOURCE,
  buildPackage,
  planPackage,
} from './plan';

export type {
  AssetRefInput,
  BudgetViolation,
  BudgetViolationCode,
  BuildManifestDocument,
  BuildPackageOptions,
  BuildSelector,
  BuildTargetDocument,
  BundleDelivery,
  BundleSummary,
  DeviceOrientation,
  PackageBudget,
  PackageBudgetLimits,
  PackageBundle,
  PackageInput,
  PackagePlan,
  PackagerManifest,
  PackagerWarning,
  PlannedBundle,
  PlannedSubpackage,
  PlatformConfigInput,
  PlanPackageOptions,
  RemoteBundlesDocument,
  RenderBackend,
  ResolvedBuildTarget,
  SubpackageBudgetEntry,
  TargetDeclarationInput,
  WeChatGameConfig,
  WeChatSubpackageConfig,
} from './types';
