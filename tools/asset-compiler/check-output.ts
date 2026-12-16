/**
 * 编译产物校验器与独立 CLI。
 *
 * `validateCompiledOutput(outDir)` 读取 `manifest.json`、每个 pack 的 `manifest.json`、
 * 复制后的资源文件与 shader 变体，逐项核对：
 * - manifest 结构、`@ventogame/assets` 的 `normalizeAssetManifest` 校验；
 * - 版本一致性（顶层 build ↔ pack manifest）、pack 引用覆盖；
 * - 文件大小与 sha256 校验和（不跳过校验）；
 * - 无多余/缺失文件（输出目录只允许被 manifest 声明的文件）。
 *
 * 独立用法：
 *   bun run tools/asset-compiler/check-output.ts <outDir> [--json] [--quiet]
 *
 * 退出码：0 通过 / 1 校验失败 / 2 用法错误。
 */

import { createHash } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, readdirSync, readSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { normalizeAssetManifest } from '../../packages/assets/src/index';
import type { AssetManifest } from '../../packages/assets/src/index';
import {
  CHECKSUM_ALGORITHM,
  COMPILER_NAME,
  COMPILER_VERSION,
  OUTPUT_SCHEMA_VERSION,
  PACK_MANIFEST_FILE,
  compareStrings,
  isNonNegativeSafeInteger,
  isPlainObject,
  isSafeChecksum,
  isSafeRelativePath,
  isValidPackId,
} from './schema';
import type { ValidationIssue, ValidationResult } from './schema';

/** 以流式分块方式计算文件 sha256（小写十六进制，不含前缀）。 */
export function computeFileSha256(filePath: string): string {
  const hash = createHash('sha256');
  const fd = openSync(filePath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const bytesRead = readSync(fd, buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

function listRelativeFiles(rootDir: string): string[] {
  const files: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      compareStrings(a.name, b.name),
    );
    for (const entry of entries) {
      const relativePath = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      const absolutePath = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(absolutePath, relativePath);
      } else {
        files.push(relativePath);
      }
    }
  };
  walk(rootDir, '');
  return files.sort(compareStrings);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isReservedPackFilePath(path: string): boolean {
  return path.toLowerCase() === PACK_MANIFEST_FILE.toLowerCase();
}

interface ObservedPackFile {
  readonly path: string;
  readonly sizeBytes: number | undefined;
  readonly checksum: string | undefined;
  readonly assetId: string | undefined;
}

interface BuildAssetShape {
  readonly pack: string;
  readonly path: string;
  readonly sourcePath: string;
  readonly sizeBytes: number;
  readonly checksum: string;
}

/**
 * 校验 `outDir` 下的完整编译产物。不修改任何文件；返回结构化错误列表。
 * 任何被声明文件都必须真实存在且大小/哈希匹配，任何未声明文件都会被拒绝。
 */
export function validateCompiledOutput(outDir: string): ValidationResult {
  const errors: ValidationIssue[] = [];
  const add = (code: string, message: string, path?: string): void => {
    errors.push(path === undefined ? { code, message } : { code, message, path });
  };
  const finish = (): ValidationResult => ({ ok: errors.length === 0, errors });

  const root = resolve(outDir);
  if (!existsSync(root)) {
    add('OUTPUT_NOT_FOUND', `output directory does not exist: ${root}`);
    return finish();
  }
  let rootIsDirectory = false;
  try {
    rootIsDirectory = statSync(root).isDirectory();
  } catch (error) {
    add('IO_ERROR', `cannot stat output directory: ${errorMessage(error)}`);
    return finish();
  }
  if (!rootIsDirectory) {
    add('OUTPUT_NOT_DIRECTORY', `output path is not a directory: ${root}`);
    return finish();
  }

  let actualFiles: string[];
  try {
    actualFiles = listRelativeFiles(root);
  } catch (error) {
    add('IO_ERROR', `cannot list output directory: ${errorMessage(error)}`);
    return finish();
  }
  const actualSet = new Set(actualFiles);
  const expectedFiles = new Set<string>(['manifest.json']);
  const missingReported = new Set<string>();

  if (!actualSet.has('manifest.json')) {
    add('MISSING_MANIFEST', 'manifest.json is missing from output directory', 'manifest.json');
    return finish();
  }

  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
  } catch (error) {
    add('INVALID_JSON', `manifest.json is not valid JSON: ${errorMessage(error)}`, 'manifest.json');
    return finish();
  }
  if (!isPlainObject(rawManifest)) {
    add('INVALID_MANIFEST', 'manifest.json must be a JSON object', 'manifest.json');
    return finish();
  }

  if (rawManifest.version !== OUTPUT_SCHEMA_VERSION) {
    add(
      'UNSUPPORTED_VERSION',
      `manifest.json version must be ${OUTPUT_SCHEMA_VERSION} (got ${String(rawManifest.version)})`,
      'manifest.json.version',
    );
  }

  const rawTopAssets = isPlainObject(rawManifest.assets) ? rawManifest.assets : undefined;
  if (rawTopAssets === undefined) {
    add(
      'INVALID_ASSET_MANIFEST',
      'manifest.json "assets" must be an object mapping asset ids to definitions',
      'manifest.json#assets',
    );
  } else {
    try {
      normalizeAssetManifest(rawManifest as unknown as AssetManifest);
    } catch (error) {
      add('INVALID_ASSET_MANIFEST', errorMessage(error), 'manifest.json#assets');
    }
  }
  const topAssetIds = new Set(rawTopAssets === undefined ? [] : Object.keys(rawTopAssets));

  const rawBuild = rawManifest.build;
  if (!isPlainObject(rawBuild)) {
    add('INVALID_BUILD', 'manifest.json must contain a "build" object', 'manifest.json#build');
    return finish();
  }

  if (rawBuild.schemaVersion !== OUTPUT_SCHEMA_VERSION) {
    add(
      'INVALID_BUILD',
      `build.schemaVersion must be ${OUTPUT_SCHEMA_VERSION}`,
      'manifest.json#build.schemaVersion',
    );
  }
  if (rawBuild.compiler !== COMPILER_NAME) {
    add(
      'UNSUPPORTED_COMPILER',
      `build.compiler must be "${COMPILER_NAME}"`,
      'manifest.json#build.compiler',
    );
  }
  if (rawBuild.compilerVersion !== COMPILER_VERSION) {
    add(
      'UNSUPPORTED_COMPILER_VERSION',
      `build.compilerVersion must be ${COMPILER_VERSION}`,
      'manifest.json#build.compilerVersion',
    );
  }
  if (rawBuild.checksumAlgorithm !== CHECKSUM_ALGORITHM) {
    add(
      'UNSUPPORTED_CHECKSUM_ALGORITHM',
      `build.checksumAlgorithm must be "${CHECKSUM_ALGORITHM}"`,
      'manifest.json#build.checksumAlgorithm',
    );
  }

  const engineVersion =
    typeof rawBuild.engineVersion === 'string' && rawBuild.engineVersion.length > 0
      ? rawBuild.engineVersion
      : undefined;
  if (engineVersion === undefined) {
    add(
      'INVALID_BUILD',
      'build.engineVersion must be a non-empty string',
      'manifest.json#build.engineVersion',
    );
  }
  const assetVersion =
    typeof rawBuild.assetVersion === 'string' && rawBuild.assetVersion.length > 0
      ? rawBuild.assetVersion
      : undefined;
  if (assetVersion === undefined) {
    add(
      'INVALID_BUILD',
      'build.assetVersion must be a non-empty string',
      'manifest.json#build.assetVersion',
    );
  }

  // ---- build.packs ---------------------------------------------------------
  interface PackSummaryShape {
    readonly packId: string;
    readonly files: number | undefined;
    readonly totalBytes: number | undefined;
  }
  const packSummaries: PackSummaryShape[] = [];
  const declaredPackIds = new Set<string>();
  const rawPacks = rawBuild.packs;
  if (!Array.isArray(rawPacks) || rawPacks.length === 0) {
    add('INVALID_BUILD', 'build.packs must be a non-empty array', 'manifest.json#build.packs');
  } else {
    const packOrder: string[] = [];
    for (let i = 0; i < rawPacks.length; i += 1) {
      const rawPack: unknown = rawPacks[i];
      const fieldPath = `manifest.json#build.packs[${i}]`;
      if (!isPlainObject(rawPack)) {
        add('INVALID_BUILD', 'pack summary must be an object', fieldPath);
        continue;
      }
      if (!isValidPackId(rawPack.packId)) {
        add('INVALID_PACK_ID', 'build.packs[].packId is not a valid pack id', `${fieldPath}.packId`);
        continue;
      }
      const packId = rawPack.packId;
      if (declaredPackIds.has(packId)) {
        add('DUPLICATE_PACK', `duplicate pack "${packId}" in build.packs`, `${fieldPath}.packId`);
        continue;
      }
      declaredPackIds.add(packId);
      packOrder.push(packId);
      const expectedManifest = `packs/${packId}/${PACK_MANIFEST_FILE}`;
      if (rawPack.manifest !== expectedManifest) {
        add(
          'PACK_MANIFEST_PATH_MISMATCH',
          `build.packs["${packId}"].manifest must be "${expectedManifest}"`,
          `${fieldPath}.manifest`,
        );
      }
      if (rawPack.files !== undefined && !isNonNegativeSafeInteger(rawPack.files)) {
        add('INVALID_BUILD', 'pack summary files must be a non-negative integer', `${fieldPath}.files`);
      }
      if (rawPack.totalBytes !== undefined && !isNonNegativeSafeInteger(rawPack.totalBytes)) {
        add(
          'INVALID_BUILD',
          'pack summary totalBytes must be a non-negative integer',
          `${fieldPath}.totalBytes`,
        );
      }
      packSummaries.push({
        packId,
        files: isNonNegativeSafeInteger(rawPack.files) ? rawPack.files : undefined,
        totalBytes: isNonNegativeSafeInteger(rawPack.totalBytes) ? rawPack.totalBytes : undefined,
      });
    }
    const sortedPackIds = [...packOrder].sort(compareStrings);
    if (packOrder.join('\u0000') !== sortedPackIds.join('\u0000')) {
      add('UNSORTED_PACKS', 'build.packs must be sorted by packId', 'manifest.json#build.packs');
    }
  }
  packSummaries.sort((a, b) => compareStrings(a.packId, b.packId));

  // ---- build.assets --------------------------------------------------------
  const rawBuildAssets = rawBuild.assets;
  const buildAssets = new Map<string, BuildAssetShape>();
  const buildAssetKeys = new Set<string>();
  if (!isPlainObject(rawBuildAssets)) {
    add('INVALID_BUILD', 'build.assets must be an object', 'manifest.json#build.assets');
  } else {
    for (const assetId of Object.keys(rawBuildAssets).sort(compareStrings)) {
      buildAssetKeys.add(assetId);
      const entry: unknown = rawBuildAssets[assetId];
      const fieldPath = `manifest.json#build.assets["${assetId}"]`;
      if (!topAssetIds.has(assetId)) {
        add(
          'UNKNOWN_BUILD_ASSET',
          `build.assets contains "${assetId}" which is not declared in manifest.assets`,
          fieldPath,
        );
      }
      if (!isPlainObject(entry)) {
        add('INVALID_BUILD', 'build asset entry must be an object', fieldPath);
        continue;
      }
      let valid = true;
      if (!isValidPackId(entry.pack)) {
        add('INVALID_PACK_ID', 'build asset pack is not a valid pack id', `${fieldPath}.pack`);
        valid = false;
      } else if (!declaredPackIds.has(entry.pack)) {
        add(
          'UNKNOWN_PACK',
          `build asset references undeclared pack "${entry.pack}"`,
          `${fieldPath}.pack`,
        );
        valid = false;
      }
      if (!isSafeRelativePath(entry.path) || isReservedPackFilePath(entry.path)) {
        add(
          'INVALID_OUTPUT_PATH',
          'build asset path must be a safe relative path and must not be manifest.json',
          `${fieldPath}.path`,
        );
        valid = false;
      }
      if (!isSafeRelativePath(entry.sourcePath)) {
        add(
          'INVALID_SOURCE_PATH',
          'build asset sourcePath must be a safe relative POSIX path (no absolute paths)',
          `${fieldPath}.sourcePath`,
        );
        valid = false;
      }
      if (!isNonNegativeSafeInteger(entry.sizeBytes)) {
        add('INVALID_SIZE_BYTES', 'build asset sizeBytes must be a non-negative integer', `${fieldPath}.sizeBytes`);
        valid = false;
      }
      if (!isSafeChecksum(entry.checksum)) {
        add(
          'INVALID_CHECKSUM_FORMAT',
          'build asset checksum must match sha256:<64 lowercase hex>',
          `${fieldPath}.checksum`,
        );
        valid = false;
      }
      if (valid && isValidPackId(entry.pack) && isSafeRelativePath(entry.path) && isSafeRelativePath(entry.sourcePath) && isNonNegativeSafeInteger(entry.sizeBytes) && isSafeChecksum(entry.checksum)) {
        buildAssets.set(assetId, {
          pack: entry.pack,
          path: entry.path,
          sourcePath: entry.sourcePath,
          sizeBytes: entry.sizeBytes,
          checksum: entry.checksum,
        });
      }
    }
    for (const assetId of [...topAssetIds].sort(compareStrings)) {
      if (!buildAssetKeys.has(assetId)) {
        add(
          'MISSING_BUILD_ASSET',
          `manifest asset "${assetId}" has no build.assets entry`,
          'manifest.json#build.assets',
        );
      }
    }
  }

  // ---- packs/<packId>/manifest.json + 文件校验 ------------------------------
  const packFileMaps = new Map<string, Map<string, ObservedPackFile>>();
  for (const summary of packSummaries) {
    const { packId } = summary;
    const manifestRel = `packs/${packId}/${PACK_MANIFEST_FILE}`;
    expectedFiles.add(manifestRel);
    const manifestAbs = join(root, 'packs', packId, PACK_MANIFEST_FILE);
    if (!existsSync(manifestAbs)) {
      add('MISSING_PACK_MANIFEST', `pack "${packId}" manifest is missing`, manifestRel);
      missingReported.add(manifestRel);
      continue;
    }
    let rawPackManifest: unknown;
    try {
      rawPackManifest = JSON.parse(readFileSync(manifestAbs, 'utf8'));
    } catch (error) {
      add('INVALID_JSON', `pack "${packId}" manifest is not valid JSON: ${errorMessage(error)}`, manifestRel);
      continue;
    }
    if (!isPlainObject(rawPackManifest)) {
      add('INVALID_PACK_MANIFEST', `pack "${packId}" manifest must be a JSON object`, manifestRel);
      continue;
    }
    if (rawPackManifest.packId !== packId) {
      add(
        'PACK_ID_MISMATCH',
        `pack manifest declares packId "${String(rawPackManifest.packId)}" but lives under "${packId}"`,
        `${manifestRel}#packId`,
      );
    }
    if (engineVersion !== undefined && rawPackManifest.engineVersion !== engineVersion) {
      add(
        'VERSION_MISMATCH',
        `pack "${packId}" engineVersion "${String(rawPackManifest.engineVersion)}" does not match manifest "${engineVersion}"`,
        `${manifestRel}#engineVersion`,
      );
    }
    if (assetVersion !== undefined && rawPackManifest.assetVersion !== assetVersion) {
      add(
        'VERSION_MISMATCH',
        `pack "${packId}" assetVersion "${String(rawPackManifest.assetVersion)}" does not match manifest "${assetVersion}"`,
        `${manifestRel}#assetVersion`,
      );
    }
    if (rawPackManifest.checksumAlgorithm !== CHECKSUM_ALGORITHM) {
      add(
        'UNSUPPORTED_CHECKSUM_ALGORITHM',
        `pack "${packId}" checksumAlgorithm must be "${CHECKSUM_ALGORITHM}"`,
        `${manifestRel}#checksumAlgorithm`,
      );
    }

    const rawFiles = rawPackManifest.files;
    if (!Array.isArray(rawFiles)) {
      add('INVALID_PACK_MANIFEST', `pack "${packId}" files must be an array`, `${manifestRel}#files`);
      continue;
    }
    if (rawFiles.length === 0) {
      add('EMPTY_PACK', `pack "${packId}" must contain at least one file`, `${manifestRel}#files`);
    }
    const observed = new Map<string, ObservedPackFile>();
    const pathOrder: string[] = [];
    let allSizesValid = true;
    let totalBytes = 0;
    for (let i = 0; i < rawFiles.length; i += 1) {
      const rawFile: unknown = rawFiles[i];
      const fileField = `${manifestRel}#files[${i}]`;
      if (!isPlainObject(rawFile)) {
        add('INVALID_PACK_MANIFEST', 'pack file entry must be an object', fileField);
        allSizesValid = false;
        continue;
      }
      if (!isSafeRelativePath(rawFile.path) || isReservedPackFilePath(rawFile.path)) {
        add(
          'INVALID_OUTPUT_PATH',
          'pack file path must be a safe relative path and must not be manifest.json',
          `${fileField}.path`,
        );
        allSizesValid = false;
        continue;
      }
      const filePath = rawFile.path;
      if (observed.has(filePath)) {
        add('DUPLICATE_PACK_FILE', `duplicate pack file path "${filePath}"`, `${fileField}.path`);
        continue;
      }
      pathOrder.push(filePath);

      const rawSizeBytes = rawFile.sizeBytes;
      const rawChecksum = rawFile.checksum;
      const sizeOk = isNonNegativeSafeInteger(rawSizeBytes);
      if (!sizeOk) {
        add('INVALID_SIZE_BYTES', 'pack file sizeBytes must be a non-negative integer', `${fileField}.sizeBytes`);
        allSizesValid = false;
      }
      const checksumOk = isSafeChecksum(rawChecksum);
      if (!checksumOk) {
        add(
          'INVALID_CHECKSUM_FORMAT',
          'pack file checksum must match sha256:<64 lowercase hex>',
          `${fileField}.checksum`,
        );
      }
      if (typeof rawFile.assetId !== 'string' || rawFile.assetId.length === 0) {
        add('MISSING_ASSET_ID', 'pack file entry must declare a non-empty assetId', `${fileField}.assetId`);
      }

      const observedEntry: ObservedPackFile = {
        path: filePath,
        sizeBytes: sizeOk ? rawSizeBytes : undefined,
        checksum: checksumOk ? rawChecksum : undefined,
        assetId: typeof rawFile.assetId === 'string' && rawFile.assetId.length > 0 ? rawFile.assetId : undefined,
      };
      observed.set(filePath, observedEntry);
      if (sizeOk) totalBytes += rawSizeBytes;

      const outputRel = `packs/${packId}/${filePath}`;
      expectedFiles.add(outputRel);
      const outputAbs = join(root, 'packs', packId, ...filePath.split('/'));
      if (!existsSync(outputAbs)) {
        add('MISSING_FILE', `declared pack file is missing: ${outputRel}`, outputRel);
        missingReported.add(outputRel);
        continue;
      }
      let actualSize: number;
      try {
        const stat = statSync(outputAbs);
        if (!stat.isFile()) {
          add('NOT_A_FILE', `declared pack path is not a regular file: ${outputRel}`, outputRel);
          continue;
        }
        actualSize = stat.size;
      } catch (error) {
        add('IO_ERROR', `cannot stat ${outputRel}: ${errorMessage(error)}`, outputRel);
        continue;
      }
      if (sizeOk && actualSize !== rawSizeBytes) {
        add(
          'SIZE_MISMATCH',
          `size mismatch for ${outputRel}: manifest ${rawSizeBytes}, actual ${actualSize}`,
          outputRel,
        );
      }
      if (checksumOk) {
        let actualChecksum: string;
        try {
          actualChecksum = `sha256:${computeFileSha256(outputAbs)}`;
        } catch (error) {
          add('IO_ERROR', `cannot hash ${outputRel}: ${errorMessage(error)}`, outputRel);
          continue;
        }
        if (actualChecksum !== rawChecksum) {
          add(
            'CHECKSUM_MISMATCH',
            `checksum mismatch for ${outputRel}: manifest ${rawChecksum}, actual ${actualChecksum}`,
            outputRel,
          );
        }
      }
    }
    packFileMaps.set(packId, observed);

    const sortedPaths = [...pathOrder].sort(compareStrings);
    if (pathOrder.join('\u0000') !== sortedPaths.join('\u0000')) {
      add('UNSORTED_PACK_FILES', `pack "${packId}" files must be sorted by path`, `${manifestRel}#files`);
    }
    if (summary.files !== undefined && summary.files !== rawFiles.length) {
      add(
        'PACK_FILE_COUNT_MISMATCH',
        `build.packs["${packId}"].files is ${summary.files} but pack manifest has ${rawFiles.length} entries`,
        manifestRel,
      );
    }
    if (allSizesValid && summary.totalBytes !== undefined && summary.totalBytes !== totalBytes) {
      add(
        'PACK_TOTAL_BYTES_MISMATCH',
        `build.packs["${packId}"].totalBytes is ${summary.totalBytes} but files sum to ${totalBytes}`,
        manifestRel,
      );
    }
  }

  // ---- build.assets ↔ pack manifest 交叉校验 --------------------------------
  for (const [assetId, entry] of [...buildAssets.entries()].sort((a, b) =>
    compareStrings(a[0], b[0]),
  )) {
    const filesForPack = packFileMaps.get(entry.pack);
    if (filesForPack === undefined) continue;
    const packFile = filesForPack.get(entry.path);
    if (packFile === undefined) {
      add(
        'ASSET_NOT_IN_PACK_MANIFEST',
        `build asset "${assetId}" references ${entry.pack}/${entry.path} which is not listed in that pack manifest`,
        `packs/${entry.pack}/${PACK_MANIFEST_FILE}`,
      );
      continue;
    }
    if (packFile.assetId !== assetId) {
      add(
        'ASSET_ID_MISMATCH',
        `pack file "${entry.path}" declares assetId "${String(packFile.assetId)}" but build.assets maps it to "${assetId}"`,
        `packs/${entry.pack}/${PACK_MANIFEST_FILE}`,
      );
    }
    if (packFile.sizeBytes !== entry.sizeBytes) {
      add(
        'ASSET_METADATA_MISMATCH',
        `sizeBytes mismatch between build.assets["${assetId}"] and pack manifest entry "${entry.path}"`,
        `packs/${entry.pack}/${PACK_MANIFEST_FILE}`,
      );
    }
    if (packFile.checksum !== entry.checksum) {
      add(
        'ASSET_METADATA_MISMATCH',
        `checksum mismatch between build.assets["${assetId}"] and pack manifest entry "${entry.path}"`,
        `packs/${entry.pack}/${PACK_MANIFEST_FILE}`,
      );
    }
  }
  for (const [packId, filesForPack] of [...packFileMaps.entries()].sort((a, b) =>
    compareStrings(a[0], b[0]),
  )) {
    for (const [filePath, packFile] of [...filesForPack.entries()].sort((a, b) =>
      compareStrings(a[0], b[0]),
    )) {
      if (packFile.assetId === undefined) continue;
      if (!buildAssetKeys.has(packFile.assetId)) {
        add(
          'UNKNOWN_ASSET_REFERENCE',
          `pack file "${filePath}" references unknown asset "${packFile.assetId}"`,
          `packs/${packId}/${PACK_MANIFEST_FILE}`,
        );
        continue;
      }
      const mapped = buildAssets.get(packFile.assetId);
      if (mapped !== undefined && (mapped.pack !== packId || mapped.path !== filePath)) {
        add(
          'ASSET_MAPPING_MISMATCH',
          `build.assets["${packFile.assetId}"] points to ${mapped.pack}/${mapped.path}, not ${packId}/${filePath}`,
          `packs/${packId}/${PACK_MANIFEST_FILE}`,
        );
      }
    }
  }

  // ---- shader 变体 ----------------------------------------------------------
  const rawShaderVariants = rawBuild.shaderVariants;
  if (rawShaderVariants !== undefined) {
    const shaderField = 'manifest.json#build.shaderVariants';
    if (!isPlainObject(rawShaderVariants)) {
      add('INVALID_SHADER_VARIANTS', 'build.shaderVariants must be an object', shaderField);
    } else {
      const sourceDir = rawShaderVariants.sourceDir;
      if (typeof sourceDir !== 'string' || (sourceDir !== '.' && !isSafeRelativePath(sourceDir))) {
        add(
          'INVALID_SHADER_SOURCE_DIR',
          'shaderVariants.sourceDir must be "." or a safe relative POSIX path',
          `${shaderField}.sourceDir`,
        );
      }
      const rawShaderFiles = rawShaderVariants.files;
      if (!Array.isArray(rawShaderFiles) || rawShaderFiles.length === 0) {
        add(
          'INVALID_SHADER_VARIANTS',
          'shaderVariants.files must be a non-empty array',
          `${shaderField}.files`,
        );
      } else {
        const seenShaderPaths = new Set<string>();
        const shaderPathOrder: string[] = [];
        for (let i = 0; i < rawShaderFiles.length; i += 1) {
          const rawFile: unknown = rawShaderFiles[i];
          const fileField = `${shaderField}.files[${i}]`;
          if (!isPlainObject(rawFile)) {
            add('INVALID_SHADER_VARIANTS', 'shader variant file entry must be an object', fileField);
            continue;
          }
          if (!isSafeRelativePath(rawFile.path)) {
            add(
              'INVALID_OUTPUT_PATH',
              'shader variant file path must be a safe relative POSIX path',
              `${fileField}.path`,
            );
            continue;
          }
          const filePath = rawFile.path;
          if (seenShaderPaths.has(filePath)) {
            add('DUPLICATE_SHADER_FILE', `duplicate shader variant path "${filePath}"`, `${fileField}.path`);
            continue;
          }
          seenShaderPaths.add(filePath);
          shaderPathOrder.push(filePath);
          const rawSizeBytes = rawFile.sizeBytes;
          const rawChecksum = rawFile.checksum;
          const sizeOk = isNonNegativeSafeInteger(rawSizeBytes);
          if (!sizeOk) {
            add(
              'INVALID_SIZE_BYTES',
              'shader variant sizeBytes must be a non-negative integer',
              `${fileField}.sizeBytes`,
            );
          }
          const checksumOk = isSafeChecksum(rawChecksum);
          if (!checksumOk) {
            add(
              'INVALID_CHECKSUM_FORMAT',
              'shader variant checksum must match sha256:<64 lowercase hex>',
              `${fileField}.checksum`,
            );
          }
          const outputRel = `shaders/${filePath}`;
          expectedFiles.add(outputRel);
          const outputAbs = join(root, 'shaders', ...filePath.split('/'));
          if (!existsSync(outputAbs)) {
            add('MISSING_FILE', `declared shader variant is missing: ${outputRel}`, outputRel);
            missingReported.add(outputRel);
            continue;
          }
          let actualSize: number;
          try {
            const stat = statSync(outputAbs);
            if (!stat.isFile()) {
              add('NOT_A_FILE', `declared shader variant is not a regular file: ${outputRel}`, outputRel);
              continue;
            }
            actualSize = stat.size;
          } catch (error) {
            add('IO_ERROR', `cannot stat ${outputRel}: ${errorMessage(error)}`, outputRel);
            continue;
          }
          if (sizeOk && actualSize !== rawSizeBytes) {
            add(
              'SIZE_MISMATCH',
              `size mismatch for ${outputRel}: manifest ${rawSizeBytes}, actual ${actualSize}`,
              outputRel,
            );
          }
          if (checksumOk) {
            let actualChecksum: string;
            try {
              actualChecksum = `sha256:${computeFileSha256(outputAbs)}`;
            } catch (error) {
              add('IO_ERROR', `cannot hash ${outputRel}: ${errorMessage(error)}`, outputRel);
              continue;
            }
            if (actualChecksum !== rawChecksum) {
              add(
                'CHECKSUM_MISMATCH',
                `checksum mismatch for ${outputRel}: manifest ${rawChecksum}, actual ${actualChecksum}`,
                outputRel,
              );
            }
          }
        }
        const sortedShaderPaths = [...shaderPathOrder].sort(compareStrings);
        if (shaderPathOrder.join('\u0000') !== sortedShaderPaths.join('\u0000')) {
          add(
            'UNSORTED_SHADER_FILES',
            'shaderVariants.files must be sorted by path',
            `${shaderField}.files`,
          );
        }
      }
    }
  }

  // ---- 文件清单比对：只允许声明文件，声明文件不得缺失 ----------------------
  for (const file of actualFiles) {
    if (!expectedFiles.has(file)) {
      add('UNEXPECTED_FILE', `undeclared file in output: ${file}`, file);
    }
  }
  for (const file of [...expectedFiles].sort(compareStrings)) {
    if (!actualSet.has(file) && !missingReported.has(file)) {
      add('MISSING_FILE', `declared file is missing: ${file}`, file);
    }
  }

  return finish();
}

// ---------------------------------------------------------------------------
// 独立 CLI（check-output.ts <outDir>）
// ---------------------------------------------------------------------------

interface CheckCliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

const defaultIo: CheckCliIo = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
};

const CHECK_HELP = [
  '用法: bun run tools/asset-compiler/check-output.ts <outDir> [--json] [--quiet]',
  '',
  '校验 asset-compiler 输出目录：manifest.json、packs/*/manifest.json、复制文件与 shaders 变体的大小/sha256。',
  '退出码：0 通过 / 1 校验失败 / 2 用法错误。',
  '--json    stdout 输出单个 JSON 结果；诊断走 stderr',
  '--quiet   成功时不输出文本（错误仍写 stderr）',
  '--help    显示帮助',
].join('\n');

interface CheckCliOptions {
  readonly outDir: string;
  readonly json: boolean;
  readonly quiet: boolean;
}

function parseCheckCli(argv: readonly string[]): CheckCliOptions {
  let outDir: string | undefined;
  let json = false;
  let quiet = false;
  let positionalOnly = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (!positionalOnly && arg === '--') {
      positionalOnly = true;
      continue;
    }
    if (!positionalOnly && arg === '--json') {
      json = true;
      continue;
    }
    if (!positionalOnly && arg === '--quiet') {
      quiet = true;
      continue;
    }
    if (!positionalOnly && arg.startsWith('-')) {
      throw new Error(`unknown argument: ${arg}`);
    }
    if (outDir !== undefined) {
      throw new Error(`unexpected extra argument: ${arg}`);
    }
    outDir = arg;
  }
  if (outDir === undefined || outDir.length === 0) {
    throw new Error('missing <outDir> argument');
  }
  return { outDir: resolve(outDir), json, quiet };
}

export interface CheckCliRunResult {
  readonly exitCode: number;
  readonly result: ValidationResult;
}

/** 执行独立校验 CLI（可测试/可嵌入）；不调用 process.exit。 */
export async function runCheckCli(
  argv: readonly string[],
  io: CheckCliIo = defaultIo,
): Promise<CheckCliRunResult> {
  const wantsJson = argv.includes('--json');
  const wantsHelp = argv.includes('--help') || argv.includes('-h');
  if (wantsHelp) {
    io.stdout(`${CHECK_HELP}\n`);
    return { exitCode: 0, result: { ok: true, errors: [] } };
  }
  let options: CheckCliOptions;
  try {
    options = parseCheckCli(argv);
  } catch (error) {
    const message = errorMessage(error);
    if (wantsJson) {
      io.stdout(
        `${JSON.stringify({
          ok: false,
          command: 'check',
          exitCode: 2,
          code: 'USAGE_ERROR',
          message,
          error: { code: 'USAGE_ERROR', message },
        })}\n`,
      );
    }
    io.stderr(`✗ [USAGE_ERROR] ${message}\nRun with --help for usage.\n`);
    return { exitCode: 2, result: { ok: false, errors: [{ code: 'USAGE_ERROR', message }] } };
  }

  const result = validateCompiledOutput(options.outDir);
  if (options.json) {
    io.stdout(
      `${JSON.stringify({
        ok: result.ok,
        command: 'check',
        exitCode: result.ok ? 0 : 1,
        outDir: options.outDir,
        manifestPath: join(options.outDir, 'manifest.json'),
        errors: result.errors,
        ...(result.ok
          ? {}
          : {
              code: 'OUTPUT_INVALID',
              message: `compiled output validation failed with ${result.errors.length} error(s)`,
              details: { errors: result.errors },
              error: {
                code: 'OUTPUT_INVALID',
                message: `compiled output validation failed with ${result.errors.length} error(s)`,
                details: { errors: result.errors },
              },
            }),
      })}\n`,
    );
  } else if (result.ok) {
    if (!options.quiet) {
      io.stdout(`✓ output valid: ${options.outDir}\n`);
    }
  }
  if (!result.ok) {
    if (!options.json) {
      for (const issue of result.errors) {
        const where = issue.path === undefined ? '' : ` (${issue.path})`;
        io.stderr(`✗ [${issue.code}] ${issue.message}${where}\n`);
      }
      io.stderr(`✗ validation failed: ${result.errors.length} error(s)\n`);
    } else {
      io.stderr(
        `✗ [OUTPUT_INVALID] validation failed: ${result.errors.length} error(s)\n`,
      );
    }
  }
  return { exitCode: result.ok ? 0 : 1, result };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const wantsJson = argv.includes('--json');
  try {
    const outcome = await runCheckCli(argv);
    process.exitCode = outcome.exitCode;
  } catch (error) {
    const message = errorMessage(error);
    if (wantsJson) {
      process.stdout.write(
        `${JSON.stringify({
          ok: false,
          command: 'check',
          exitCode: 1,
          code: 'INTERNAL_ERROR',
          message,
          error: { code: 'INTERNAL_ERROR', message },
        })}\n`,
      );
    }
    process.stderr.write(`✗ [INTERNAL_ERROR] ${message}\n`);
    process.exitCode = 1;
  }
}
