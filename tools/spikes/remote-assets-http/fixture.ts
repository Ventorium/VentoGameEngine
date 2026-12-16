/**
 * Fixture project + real `asset-compiler` compilation helpers for the remote-assets
 * HTTP + filesystem spike.
 *
 * The spike creates a tiny source project with two packs (binary + text + empty +
 * space-in-path files), compiles it with the real `compileAssets` (no shaders, so no
 * cargo/naga build), and serves the compiled output directory over local HTTP. A v2
 * fixture is compiled as well so checksum rollback / atomic replacement / version
 * mismatch scenarios operate on genuinely different manifests and bytes.
 */

import { createHash } from 'node:crypto';
import {
  cpSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import { packManifestsEqual, parsePackManifest } from '@ventogame/remote-assets';
import { compileAssets } from '../../asset-compiler/lib';
import type { AssetCompilerSource, CompileAssetsResult } from '../../asset-compiler/lib';

export const FIXTURE_ENGINE_VERSION = 'engine-1.0.0';
export const FIXTURE_ASSET_VERSION = 'asset-1.0.0';
export const FIXTURE_PACK_IDS = ['base', 'chapter-1'] as const;
export type FixtureVersion = 'v1' | 'v2';

export interface PackFileEntryView {
  readonly path: string;
  readonly sizeBytes: number;
  readonly checksum: string;
}

export interface PackManifestView {
  readonly packId: string;
  readonly engineVersion: string;
  readonly assetVersion: string;
  readonly files: readonly PackFileEntryView[];
}

export interface ExpectedPack {
  readonly packId: string;
  readonly manifest: PackManifestView;
  readonly manifestBytes: Uint8Array;
  readonly files: ReadonlyMap<string, Uint8Array>;
  readonly payloadBytes: number;
}

export interface CompiledFixture {
  readonly version: FixtureVersion;
  readonly projectDir: string;
  readonly outDir: string;
  readonly sourcePath: string;
  readonly result: CompileAssetsResult;
}

function writeFileAt(root: string, relativePath: string, data: string | Uint8Array): void {
  const absolute = join(root, ...relativePath.split('/'));
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, data);
}

function binaryBytes(length: number, seed: number, step: number): Uint8Array {
  const bytes = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) {
    bytes[index] = (index * step + seed) & 0xff;
  }
  return bytes;
}

function fixtureSource(version: FixtureVersion): AssetCompilerSource {
  const assets: AssetCompilerSource['assets'] = [
    {
      id: 'config/game',
      type: 'json',
      source: 'assets/config-game.json',
      pack: 'base',
      runtimePath: 'config/game.json',
    },
    {
      id: 'textures/player',
      type: 'texture',
      source: 'assets/player.bin',
      pack: 'base',
      runtimePath: 'textures/player.bin',
    },
    {
      id: 'texts/hello',
      type: 'text',
      source: 'assets/hello.txt',
      pack: 'base',
      runtimePath: 'texts/hello world.txt',
    },
    {
      id: 'audio/silence',
      type: 'audio',
      source: 'assets/silence.bin',
      pack: 'base',
      runtimePath: 'audio/silence.bin',
    },
    {
      id: version === 'v1' ? 'legacy/only-v1' : 'maps/new-area',
      type: 'data',
      source: version === 'v1' ? 'assets/legacy.txt' : 'assets/new-area.bin',
      pack: 'base',
      runtimePath: version === 'v1' ? 'legacy/only-v1.txt' : 'maps/new-area.bin',
    },
    {
      id: 'maps/level1',
      type: 'data',
      source: 'assets/level-1.bin',
      pack: 'chapter-1',
      runtimePath: 'maps/level-1.bin',
    },
    {
      id: 'dialogue/intro',
      type: 'data',
      source: 'assets/intro.txt',
      pack: 'chapter-1',
      runtimePath: 'dialogue/intro.txt',
    },
  ];
  return {
    version: 1,
    engineVersion: FIXTURE_ENGINE_VERSION,
    assetVersion: FIXTURE_ASSET_VERSION,
    assets,
  };
}

export function writeFixtureProject(projectDir: string, version: FixtureVersion): string {
  mkdirSync(projectDir, { recursive: true });
  if (version === 'v1') {
    writeFileAt(
      projectDir,
      'assets/config-game.json',
      '{"title":"VentoGame remote-assets local HTTP spike","revision":1,"flags":["real-http","real-fs","range"]}\n',
    );
    writeFileAt(projectDir, 'assets/player.bin', binaryBytes(200, 13, 7));
    writeFileAt(
      projectDir,
      'assets/hello.txt',
      'Hello from the local CDN v1 (space in path -> %20).\n',
    );
    writeFileAt(projectDir, 'assets/silence.bin', new Uint8Array(0));
    writeFileAt(
      projectDir,
      'assets/legacy.txt',
      'Legacy file that exists only in base v1; atomic replace must remove it.\n',
    );
    writeFileAt(projectDir, 'assets/level-1.bin', binaryBytes(260, 5, 11));
    writeFileAt(
      projectDir,
      'assets/intro.txt',
      'Chapter 1: the innkeeper speaks. (v1)\n'.repeat(2),
    );
  } else {
    writeFileAt(
      projectDir,
      'assets/config-game.json',
      '{"title":"VentoGame remote-assets local HTTP spike","revision":2,"flags":["real-http","real-fs","range","atomic"]}\n',
    );
    writeFileAt(projectDir, 'assets/player.bin', binaryBytes(210, 91, 5));
    writeFileAt(
      projectDir,
      'assets/hello.txt',
      'Hello from the local CDN v2 (space in path -> %20).\n',
    );
    writeFileAt(projectDir, 'assets/silence.bin', new Uint8Array(0));
    writeFileAt(projectDir, 'assets/new-area.bin', binaryBytes(140, 17, 3));
    writeFileAt(projectDir, 'assets/level-1.bin', binaryBytes(275, 29, 13));
    writeFileAt(
      projectDir,
      'assets/intro.txt',
      'Chapter 1: the innkeeper returns. (v2)\n'.repeat(2),
    );
  }
  const sourcePath = join(projectDir, 'source.json');
  writeFileSync(sourcePath, `${JSON.stringify(fixtureSource(version), null, 2)}\n`, 'utf8');
  return sourcePath;
}

export async function compileFixture(options: {
  readonly runDir: string;
  readonly version: FixtureVersion;
}): Promise<CompiledFixture> {
  const projectDir = join(options.runDir, `project-${options.version}`);
  const outDir = join(options.runDir, `cdn-${options.version}`);
  const sourcePath = writeFixtureProject(projectDir, options.version);
  const result = await compileAssets({ sourcePath, rootDir: projectDir, outDir });
  return { version: options.version, projectDir, outDir, sourcePath, result };
}

export function loadPackFromCompiledDir(outDir: string, packId: string): ExpectedPack {
  const packDir = join(outDir, 'packs', packId);
  const manifestBytes = new Uint8Array(readFileSync(join(packDir, 'manifest.json')));
  const manifestText = Buffer.from(manifestBytes).toString('utf8');
  const parsed = parsePackManifest(manifestText, packId);
  if (!parsed.ok) {
    throw new Error(
      `compiled pack manifest is invalid (${packId}): ${parsed.issue.code} ${parsed.issue.message}`,
    );
  }
  const files = new Map<string, Uint8Array>();
  let payloadBytes = 0;
  for (const entry of parsed.manifest.files) {
    const bytes = new Uint8Array(
      readFileSync(join(packDir, ...entry.path.split('/'))),
    );
    if (bytes.length !== entry.sizeBytes) {
      throw new Error(
        `compiled file size mismatch (${packId}/${entry.path}): manifest ${entry.sizeBytes}, disk ${bytes.length}`,
      );
    }
    files.set(entry.path, bytes);
    payloadBytes += entry.sizeBytes;
  }
  return {
    packId,
    manifest: parsed.manifest,
    manifestBytes,
    files,
    payloadBytes,
  };
}

export function copyCdnRoot(fromDir: string, toDir: string): void {
  rmSync(toDir, { recursive: true, force: true });
  cpSync(fromDir, toDir, { recursive: true });
}

export function publishPackToCdn(cdnDir: string, compiledOutDir: string, packId: string): void {
  const sourceDir = join(compiledOutDir, 'packs', packId);
  const targetDir = join(cdnDir, 'packs', packId);
  rmSync(targetDir, { recursive: true, force: true });
  cpSync(sourceDir, targetDir, { recursive: true });
}

export function writePackManifestVersions(
  cdnDir: string,
  packId: string,
  versions: { readonly engineVersion?: string; readonly assetVersion?: string },
): void {
  const manifestPath = join(cdnDir, 'packs', packId, 'manifest.json');
  const parsed: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`pack manifest is not a JSON object: ${manifestPath}`);
  }
  const record = parsed as Record<string, unknown>;
  if (versions.engineVersion !== undefined) record.engineVersion = versions.engineVersion;
  if (versions.assetVersion !== undefined) record.assetVersion = versions.assetVersion;
  writeFileSync(manifestPath, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
}

export function corruptFileSameSize(filePath: string): Uint8Array {
  const original = new Uint8Array(readFileSync(filePath));
  if (original.length === 0) {
    throw new Error(`cannot corrupt an empty file: ${filePath}`);
  }
  const tampered = original.slice();
  tampered[0] = (tampered[0] ?? 0) ^ 0xff;
  writeFileSync(filePath, tampered);
  return tampered;
}

export function sha256ChecksumSync(data: Uint8Array): string {
  return `sha256:${createHash('sha256').update(data).digest('hex')}`;
}

export function pathExistsSync(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch {
    return false;
  }
}

export function walkFilesSync(root: string): string[] {
  const result: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      const absolute = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(absolute, relative);
      } else if (entry.isFile()) {
        result.push(relative);
      }
    }
  };
  walk(root, '');
  return result.sort();
}

export function snapshotTreeSync(root: string): Record<string, string> {
  const snapshot: Record<string, string> = {};
  for (const relative of walkFilesSync(root)) {
    const data = new Uint8Array(readFileSync(join(root, ...relative.split('/'))));
    snapshot[relative] = `${data.length}:${createHash('sha256').update(data).digest('hex')}`;
  }
  return snapshot;
}

export function snapshotsEqual(a: Readonly<Record<string, string>>, b: Readonly<Record<string, string>>): boolean {
  const aKeys = Object.keys(a).sort();
  const bKeys = Object.keys(b).sort();
  if (aKeys.length !== bKeys.length) return false;
  for (let index = 0; index < aKeys.length; index += 1) {
    const key = aKeys[index];
    if (key === undefined || key !== bKeys[index]) return false;
    if (a[key] !== b[key]) return false;
  }
  return true;
}

export interface StorageResidue {
  readonly incomingDirs: readonly string[];
  readonly backupEntries: readonly string[];
}

export function findStorageResidue(root: string): StorageResidue {
  const incomingDirs: string[] = [];
  const backupEntries: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      const absolute = join(dir, entry.name);
      if (entry.name === '.incoming') {
        incomingDirs.push(relative);
      }
      if (entry.name.includes('.vento-backup-')) {
        backupEntries.push(relative);
        continue;
      }
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        walk(absolute, relative);
      }
    }
  };
  walk(root, '');
  return {
    incomingDirs: incomingDirs.sort(),
    backupEntries: backupEntries.sort(),
  };
}

export function listInstalledPackDirs(root: string): string[] {
  const packsDir = join(root, 'packs');
  let entries;
  try {
    entries = readdirSync(packsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => entry.name)
    .sort();
}

export interface DiskPackInspection {
  readonly packId: string;
  readonly packDirExists: boolean;
  readonly files: readonly string[];
  readonly installedManifestValid: boolean;
  readonly manifestMatches: boolean;
  readonly filesPresent: boolean;
  readonly filesMatch: boolean;
  readonly noExtraFiles: boolean;
  readonly incomingResidue: number;
  readonly backupResidue: number;
  readonly clean: boolean;
}

export function inspectInstalledPack(storageRoot: string, expected: ExpectedPack): DiskPackInspection {
  const packDir = join(storageRoot, 'packs', expected.packId);
  let packDirExists = false;
  try {
    packDirExists = statSync(packDir).isDirectory();
  } catch {
    packDirExists = false;
  }
  const files = packDirExists ? walkFilesSync(packDir) : [];
  const expectedFilePaths = ['manifest.json', ...expected.manifest.files.map((file) => file.path)].sort();
  const actualSorted = [...files].sort();
  const actualSet = new Set(actualSorted);

  let installedManifestValid = false;
  let manifestMatches = false;
  const manifestPath = join(packDir, 'manifest.json');
  try {
    const manifestText = readFileSync(manifestPath, 'utf8');
    const parsed = parsePackManifest(manifestText, expected.packId);
    if (parsed.ok) {
      installedManifestValid = true;
      manifestMatches = packManifestsEqual(parsed.manifest, expected.manifest);
    }
  } catch {
    installedManifestValid = false;
  }

  let filesPresent = true;
  let filesMatch = true;
  for (const entry of expected.manifest.files) {
    if (!actualSet.has(entry.path)) {
      filesPresent = false;
      filesMatch = false;
      continue;
    }
    try {
      const data = new Uint8Array(readFileSync(join(packDir, ...entry.path.split('/'))));
      if (data.length !== entry.sizeBytes) filesMatch = false;
      if (sha256ChecksumSync(data) !== entry.checksum) filesMatch = false;
    } catch {
      filesPresent = false;
      filesMatch = false;
    }
  }

  const noExtraFiles =
    actualSorted.length === expectedFilePaths.length &&
    expectedFilePaths.every((path, index) => actualSorted[index] === path);
  const residue = findStorageResidue(storageRoot);
  const clean =
    packDirExists &&
    installedManifestValid &&
    manifestMatches &&
    filesPresent &&
    filesMatch &&
    noExtraFiles &&
    residue.incomingDirs.length === 0 &&
    residue.backupEntries.length === 0;

  return {
    packId: expected.packId,
    packDirExists,
    files: actualSorted,
    installedManifestValid,
    manifestMatches,
    filesPresent,
    filesMatch,
    noExtraFiles,
    incomingResidue: residue.incomingDirs.length,
    backupResidue: residue.backupEntries.length,
    clean,
  };
}

export function cdnPackPath(packId: string, filePath: string): string {
  return `packs/${packId}/${filePath}`;
}
