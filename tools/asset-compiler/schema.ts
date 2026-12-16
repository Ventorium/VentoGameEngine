/**
 * `asset-compiler` 的公共常量、类型与错误模型。
 *
 * 仅包含纯类型/常量/错误类，不读写文件、不依赖平台 API，供 lib / check-output / CLI 共享。
 * 输出格式与确定性规则见同目录 `README.md`。
 */

import type { MemoryCategory } from '../../packages/assets/src/index';

export const COMPILER_NAME = 'vento-asset-compiler';
export const COMPILER_VERSION = 1;
export const OUTPUT_SCHEMA_VERSION = 1;
export const CHECKSUM_ALGORITHM = 'sha256';
/** 未显式指定 `assets[].pack` 时归入的默认资源包。 */
export const DEFAULT_PACK_ID = 'default';
/** 每个 pack 目录下固定的 manifest 文件名；资源文件不得占用该路径。 */
export const PACK_MANIFEST_FILE = 'manifest.json';

/** 编译器失败的结构化错误（CLI/库共用）；`code` 稳定，`details` 便于程序处理。 */
export class AssetCompilerError extends Error {
  readonly code: string;
  readonly details: Readonly<Record<string, unknown>> | undefined;

  constructor(code: string, message: string, details?: Readonly<Record<string, unknown>>) {
    super(message);
    this.name = 'AssetCompilerError';
    this.code = code;
    this.details = details;
  }
}

// ---------------------------------------------------------------------------
// 共享纯函数（路径/校验和/类型守卫）
// ---------------------------------------------------------------------------

/** 普通对象（非 null、非数组、原型为 Object.prototype 或 null）。 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** 控制字符检查（与 `@ventogame/assets` 的 asset id 规则一致）。 */
export function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * 安全相对 POSIX 路径：非空、无控制字符、无反斜杠、非绝对路径/盘符、
 * 无空段、无 `.` 或 `..` 段、无结尾斜杠。
 */
export function isSafeRelativePath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 1024) return false;
  if (hasControlCharacter(value) || value.includes('\\')) return false;
  if (value.startsWith('/') || /^[A-Za-z]:/.test(value)) return false;
  const segments = value.split('/');
  for (const segment of segments) {
    if (segment.length === 0 || segment === '.' || segment === '..') return false;
  }
  return true;
}

/** 校验和字符串必须自描述：`sha256:<64 位小写十六进制>`。 */
export function isSafeChecksum(value: unknown): value is string {
  return typeof value === 'string' && /^sha256:[0-9a-f]{64}$/.test(value);
}

/** 非负安全整数（字节数/计数）。 */
export function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** 资源包 ID：单一路径段、字母数字开头、只含字母数字/`_`/`-`/`.`，不以 `.` 结尾。 */
export function isValidPackId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 128 &&
    /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) &&
    !value.endsWith('.')
  );
}

/** 稳定字典序比较（按 UTF-16 code unit，不依赖 locale）。 */
export function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// ---------------------------------------------------------------------------
// 输入格式（规范化 JSON；单一事实来源）
// ---------------------------------------------------------------------------

export interface AssetEstimatedBytesInput {
  readonly download?: number;
  readonly decode?: number;
  readonly gpu?: number;
}

export interface AssetSourceEntry {
  readonly id: string;
  readonly type: string;
  /** 相对 `rootDir` 的 POSIX 路径；必须存在、为普通文件且不得逃逸 root。 */
  readonly source: string;
  /** 所属资源包 ID；省略时归入 `default`。 */
  readonly pack?: string;
  readonly dependencies?: readonly string[];
  readonly category?: MemoryCategory;
  readonly estimatedBytes?: AssetEstimatedBytesInput;
  readonly metadata?: Readonly<Record<string, unknown>>;
  /** 包内输出相对路径；省略时默认与 `source` 相同。 */
  readonly runtimePath?: string;
}

export interface PackSourceDeclaration {
  readonly id: string;
  /** 可选：显式列出该包内的 asset id；提供时必须与 assets[].pack 推导结果一致。 */
  readonly assets?: readonly string[];
}

export interface AssetCompilerSource {
  readonly version: 1;
  readonly engineVersion: string;
  readonly assetVersion: string;
  readonly assets: readonly AssetSourceEntry[];
  /** 可选：显式声明分包；省略时由 `assets[].pack` 推导。 */
  readonly packs?: readonly PackSourceDeclaration[];
}

// ---------------------------------------------------------------------------
// 输出格式
// ---------------------------------------------------------------------------

/** `manifest.json` 中单个资源的定义；与 `@ventogame/assets` 的 `AssetDefinition` 形状一致。 */
export interface CompiledAssetDefinition {
  readonly type: string;
  readonly dependencies?: readonly string[];
  readonly category?: MemoryCategory;
  readonly estimatedBytes: Readonly<{ download: number; decode?: number; gpu?: number }>;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface BuildPackSummary {
  readonly packId: string;
  /** 相对 `outDir` 的 POSIX 路径，固定为 `packs/<packId>/manifest.json`。 */
  readonly manifest: string;
  readonly files: number;
  readonly totalBytes: number;
}

export interface BuildAssetEntry {
  readonly pack: string;
  /** 相对 pack 目录的 POSIX 路径。 */
  readonly path: string;
  /** 相对 `rootDir` 的 POSIX 路径（绝不写绝对路径，便于跨机器复现）。 */
  readonly sourcePath: string;
  readonly sizeBytes: number;
  readonly checksum: string;
}

export interface ShaderVariantFileEntry {
  /** 相对 `outDir/shaders` 的 POSIX 路径。 */
  readonly path: string;
  readonly sizeBytes: number;
  readonly checksum: string;
}

export interface ShaderVariantsInfo {
  /** 相对 `rootDir` 的 POSIX 路径；目录在 root 之外时记录目录名（绝不含绝对路径）。 */
  readonly sourceDir: string;
  readonly files: readonly ShaderVariantFileEntry[];
}

export interface BuildMetadata {
  readonly schemaVersion: typeof OUTPUT_SCHEMA_VERSION;
  readonly engineVersion: string;
  readonly assetVersion: string;
  readonly compiler: typeof COMPILER_NAME;
  readonly compilerVersion: typeof COMPILER_VERSION;
  readonly checksumAlgorithm: typeof CHECKSUM_ALGORITHM;
  readonly packs: readonly BuildPackSummary[];
  readonly assets: Readonly<Record<string, BuildAssetEntry>>;
  readonly shaderVariants?: ShaderVariantsInfo;
}

/** 输出 `outDir/manifest.json` 的完整形状。 */
export interface CompiledManifest {
  readonly version: typeof OUTPUT_SCHEMA_VERSION;
  readonly assets: Readonly<Record<string, CompiledAssetDefinition>>;
  readonly build: BuildMetadata;
}

/** pack 内单个文件条目；比 `PackFileEntry` 多一个 `assetId` 反向映射。 */
export interface CompiledPackFileEntry {
  readonly path: string;
  readonly sizeBytes: number;
  readonly checksum: string;
  readonly assetId: string;
}

/** `packs/<packId>/manifest.json`；兼容 `PackManifest`（额外字段：checksumAlgorithm / assetId）。 */
export interface CompiledPackManifest {
  readonly packId: string;
  readonly engineVersion: string;
  readonly assetVersion: string;
  readonly checksumAlgorithm: typeof CHECKSUM_ALGORITHM;
  readonly files: readonly CompiledPackFileEntry[];
}

// ---------------------------------------------------------------------------
// 库 API 与校验结果
// ---------------------------------------------------------------------------

export interface CompileAssetsOptions {
  /** 输入 manifest JSON 路径；与 `source` 二选一。 */
  readonly sourcePath?: string;
  /** 内存中的输入对象；与 `sourcePath` 二选一。 */
  readonly source?: AssetCompilerSource;
  /** 解析 `source` / `runtimePath` 的根目录；默认 `sourcePath` 所在目录或当前工作目录。 */
  readonly rootDir?: string;
  /** 输出目录；成功时原子替换。不得与输入（root/源文件/source manifest/shader 源目录）重叠。 */
  readonly outDir: string;
  /** 可选：WGSL 源目录；提供时调用构建期 `buildShaders` 产出 GLSL 变体与 meta 到 `shaders/`。 */
  readonly shaderSrcDir?: string;
  /** 传递给 `buildShaders`；默认 false（由 cargo 增量构建）。 */
  readonly skipCargoBuild?: boolean;
  /** 传递给 `buildShaders` 的日志开关；默认 false。 */
  readonly verbose?: boolean;
}

export interface CompileAssetsResult {
  readonly outDir: string;
  readonly manifestPath: string;
  readonly manifest: CompiledManifest;
  readonly packs: readonly BuildPackSummary[];
  readonly assets: Readonly<Record<string, BuildAssetEntry>>;
  readonly shaderVariants: ShaderVariantsInfo | undefined;
  /** 资源包内复制文件总数（不含 manifest 与 shader 变体）。 */
  readonly fileCount: number;
}

export interface ValidationIssue {
  readonly code: string;
  readonly message: string;
  /** 相对 `outDir` 的路径或 manifest 字段路径（诊断用）。 */
  readonly path?: string;
}

export interface ValidationResult {
  readonly ok: boolean;
  readonly errors: readonly ValidationIssue[];
}
