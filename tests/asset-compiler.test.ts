/**
 * `asset-compiler` 构建期工具测试：输入校验矩阵、成功编译/确定性、原子写入、
 * WGSL 变体（真实调用 buildShaders）、产物校验器正反例、CLI 与静态约束。
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { normalizeAssetManifest } from '../packages/assets/src/index';
import type { PackManifest } from '../packages/platform-services/src/remote-assets';
import { runCheckCli } from '../tools/asset-compiler/check-output';
import {
  AssetCompilerError,
  compileAssets,
  validateCompiledOutput,
} from '../tools/asset-compiler/lib';
import type {
  AssetCompilerSource,
  CompiledManifest,
  CompiledPackManifest,
  ValidationResult,
} from '../tools/asset-compiler/lib';
import { runCli } from '../tools/asset-compiler/main';

const REPO_ROOT = resolve(import.meta.dir, '..');
const MAIN_PATH = join(REPO_ROOT, 'tools', 'asset-compiler', 'main.ts');
const CHECK_OUTPUT_PATH = join(REPO_ROOT, 'tools', 'asset-compiler', 'check-output.ts');
const VALID_SHADER_DIR = join(REPO_ROOT, 'tests', 'fixtures', 'shaders', 'valid');
const INVALID_SHADER_DIR = join(REPO_ROOT, 'tests', 'fixtures', 'shaders', 'invalid');
const SHADER_COMPILER_BIN = join(
  REPO_ROOT,
  'target',
  'release',
  process.platform === 'win32' ? 'vento-shader-compiler.exe' : 'vento-shader-compiler',
);
const HAS_SHADER_COMPILER = existsSync(SHADER_COMPILER_BIN);
const SKIP_CARGO = HAS_SHADER_COMPILER;

// ---------------------------------------------------------------------------
// 测试辅助
// ---------------------------------------------------------------------------

const tempDirs: string[] = [];

function makeWorkDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `vento-asset-compiler-${label}-`));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function writeFileAt(root: string, relativePath: string, data: string | Uint8Array): string {
  const absolute = join(root, ...relativePath.split('/'));
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, data);
  return absolute;
}

function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

function snapshotDir(root: string): Record<string, string> {
  const result: Record<string, string> = {};
  const walk = (dir: string, prefix: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      const absolute = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(absolute, rel);
      } else {
        const data = readFileSync(absolute);
        result[rel] = `${data.length}:${sha256Hex(data)}`;
      }
    }
  };
  walk(root, '');
  return result;
}

function tempSiblings(parentDir: string): string[] {
  return readdirSync(parentDir).filter((name) => name.startsWith('.vento-asset-compiler-'));
}

function readJson<T>(filePath: string): T {
  return JSON.parse(readFileSync(filePath, 'utf8')) as T;
}

function writeJson(filePath: string, value: unknown): void {
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

interface BaseWorkspace {
  readonly workDir: string;
  readonly root: string;
  readonly sourcePath: string;
  readonly outDir: string;
  readonly bytes: Readonly<Record<string, Buffer>>;
}

function createBaseWorkspace(label = 'base'): BaseWorkspace {
  const workDir = makeWorkDir(label);
  const root = join(workDir, 'project');
  mkdirSync(root, { recursive: true });
  const bytes: Record<string, Buffer> = {
    'assets/config/game.json': Buffer.from('{"title":"demo"}\n', 'utf8'),
    'assets/imported/player.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x10, 0x20, 0x30]),
    'assets/audio/theme.ogg': Buffer.from('OggS-fake-audio-\u0000\u0001', 'utf8'),
  };
  for (const [relativePath, data] of Object.entries(bytes)) {
    writeFileAt(root, relativePath, data);
  }
  const source: AssetCompilerSource = {
    version: 1,
    engineVersion: '0.1.0',
    assetVersion: '1.0.0',
    assets: [
      { id: 'config/game', type: 'json', source: 'assets/config/game.json', pack: 'base' },
      {
        id: 'textures/player',
        type: 'texture',
        source: 'assets/imported/player.png',
        pack: 'base',
        dependencies: ['config/game'],
        category: 'textures',
        estimatedBytes: { decode: 4096, gpu: 8192 },
        metadata: { b: 2, a: 1 },
        runtimePath: 'player.png',
      },
      {
        id: 'audio/theme',
        type: 'audio',
        source: 'assets/audio/theme.ogg',
        pack: 'extra',
        dependencies: ['config/game'],
        estimatedBytes: { download: 999 },
      },
    ],
  };
  const sourcePath = join(root, 'assets.source.json');
  writeFileSync(sourcePath, `${JSON.stringify(source, null, 2)}\n`, 'utf8');
  return { workDir, root, sourcePath, outDir: join(workDir, 'out'), bytes };
}

function baseValidSource(): Record<string, unknown> {
  return {
    version: 1,
    engineVersion: '0.1.0',
    assetVersion: '1.0.0',
    assets: [{ id: 'a', type: 'binary', source: 'assets/a.bin' }],
  };
}

function expectInvalid(result: ValidationResult, codes: readonly string[]): void {
  expect(result.ok).toBe(false);
  const found = new Set(result.errors.map((issue) => issue.code));
  for (const code of codes) {
    expect(found.has(code)).toBe(true);
  }
  for (const issue of result.errors) {
    expect(issue.code.length).toBeGreaterThan(0);
    expect(issue.message.length).toBeGreaterThan(0);
  }
}

function runBunScript(
  script: string,
  args: readonly string[],
): { exitCode: number; stdout: string; stderr: string } {
  const result = Bun.spawnSync({
    cmd: [process.execPath, 'run', script, ...args],
    cwd: REPO_ROOT,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

// ---------------------------------------------------------------------------
// 成功编译与输出格式
// ---------------------------------------------------------------------------

describe('asset-compiler — 成功编译与输出格式', () => {
  test('编译 base 场景：目录结构、manifest、pack manifest、字节一致与 normalizeAssetManifest 兼容', async () => {
    const ws = createBaseWorkspace('success');
    const rootBefore = snapshotDir(ws.root);

    const result = await compileAssets({ sourcePath: ws.sourcePath, outDir: ws.outDir });
    expect(result.outDir).toBe(resolve(ws.outDir));
    expect(result.manifestPath).toBe(join(resolve(ws.outDir), 'manifest.json'));
    expect(result.fileCount).toBe(3);
    expect(result.shaderVariants).toBeUndefined();

    expect(existsSync(join(ws.outDir, 'manifest.json'))).toBe(true);
    expect(existsSync(join(ws.outDir, 'packs', 'base', 'manifest.json'))).toBe(true);
    expect(existsSync(join(ws.outDir, 'packs', 'extra', 'manifest.json'))).toBe(true);
    expect(existsSync(join(ws.outDir, 'shaders'))).toBe(false);

    const manifest = readJson<CompiledManifest>(join(ws.outDir, 'manifest.json'));
    expect(Object.keys(manifest)).toEqual(['version', 'assets', 'build']);
    expect(manifest.version).toBe(1);
    expect(manifest.build.schemaVersion).toBe(1);
    expect(manifest.build.compiler).toBe('vento-asset-compiler');
    expect(manifest.build.compilerVersion).toBe(1);
    expect(manifest.build.checksumAlgorithm).toBe('sha256');
    expect(manifest.build.engineVersion).toBe('0.1.0');
    expect(manifest.build.assetVersion).toBe('1.0.0');

    const sortedIds = ['audio/theme', 'config/game', 'textures/player'];
    expect(Object.keys(manifest.assets)).toEqual(sortedIds);
    expect(Object.keys(manifest.build.assets)).toEqual(sortedIds);
    expect(manifest.build.packs.map((pack) => pack.packId)).toEqual(['base', 'extra']);

    // normalizeAssetManifest 通过，并保留 dependencies / category / estimatedBytes / metadata。
    const normalized = normalizeAssetManifest(manifest);
    expect(normalized.version).toBe(1);
    expect(Object.keys(normalized.assets)).toEqual(sortedIds);
    const playerDef = manifest.assets['textures/player'];
    expect(playerDef).toBeDefined();
    expect(playerDef?.type).toBe('texture');
    expect(playerDef?.dependencies).toEqual(['config/game']);
    expect(playerDef?.category).toBe('textures');
    expect(playerDef?.estimatedBytes).toEqual({
      download: ws.bytes['assets/imported/player.png']!.length,
      decode: 4096,
      gpu: 8192,
    });
    expect(playerDef?.metadata).toEqual({ a: 1, b: 2 });
    expect(Object.keys(playerDef?.metadata ?? {})).toEqual(['a', 'b']);

    const normalizedPlayer = normalized.assets['textures/player'];
    expect(normalizedPlayer?.dependencies).toEqual(['config/game']);
    expect(normalizedPlayer?.category).toBe('textures');
    expect(normalizedPlayer?.metadata).toEqual({ a: 1, b: 2 });

    const normalizedConfig = normalized.assets['config/game'];
    expect(normalizedConfig?.estimatedBytes?.download).toBe(ws.bytes['assets/config/game.json']!.length);
    expect(normalizedConfig?.dependencies).toEqual([]);

    const audioDef = manifest.assets['audio/theme'];
    expect(audioDef?.dependencies).toEqual(['config/game']);
    expect(audioDef?.estimatedBytes).toEqual({ download: 999 });

    // pack manifest 兼容 PackManifest，文件排序/大小/sha256 与真实文件一致。
    const basePack = readJson<CompiledPackManifest>(join(ws.outDir, 'packs', 'base', 'manifest.json'));
    const compatiblePack: PackManifest = basePack;
    expect(compatiblePack.packId).toBe('base');
    expect(compatiblePack.engineVersion).toBe('0.1.0');
    expect(compatiblePack.assetVersion).toBe('1.0.0');
    expect(basePack.checksumAlgorithm).toBe('sha256');
    expect(basePack.files.map((file) => file.path)).toEqual([
      'assets/config/game.json',
      'player.png',
    ]);
    expect(basePack.files.map((file) => file.assetId)).toEqual(['config/game', 'textures/player']);

    const extraPack = readJson<CompiledPackManifest>(join(ws.outDir, 'packs', 'extra', 'manifest.json'));
    expect(extraPack.files.map((file) => file.path)).toEqual(['assets/audio/theme.ogg']);
    expect(extraPack.files.map((file) => file.assetId)).toEqual(['audio/theme']);

    for (const pack of [basePack, extraPack]) {
      for (const file of pack.files) {
        const absolute = join(ws.outDir, 'packs', pack.packId, ...file.path.split('/'));
        const actual = readFileSync(absolute);
        expect(file.sizeBytes).toBe(actual.length);
        expect(file.checksum).toBe(`sha256:${sha256Hex(actual)}`);
        expect(file.checksum).toMatch(/^sha256:[0-9a-f]{64}$/);
      }
    }

    // 源字节逐字节一致（player 用 runtimePath，config/audio 默认等于 source）。
    expect(
      readFileSync(join(ws.outDir, 'packs', 'base', 'player.png')).equals(
        ws.bytes['assets/imported/player.png']!,
      ),
    ).toBe(true);
    expect(
      readFileSync(join(ws.outDir, 'packs', 'base', 'assets', 'config', 'game.json')).equals(
        ws.bytes['assets/config/game.json']!,
      ),
    ).toBe(true);
    expect(
      readFileSync(join(ws.outDir, 'packs', 'extra', 'assets', 'audio', 'theme.ogg')).equals(
        ws.bytes['assets/audio/theme.ogg']!,
      ),
    ).toBe(true);

    const playerBuild = manifest.build.assets['textures/player'];
    expect(playerBuild).toEqual({
      pack: 'base',
      path: 'player.png',
      sourcePath: 'assets/imported/player.png',
      sizeBytes: ws.bytes['assets/imported/player.png']!.length,
      checksum: `sha256:${sha256Hex(ws.bytes['assets/imported/player.png']!)}`,
    });
    expect(manifest.build.packs).toEqual([
      {
        packId: 'base',
        manifest: 'packs/base/manifest.json',
        files: 2,
        totalBytes:
          ws.bytes['assets/config/game.json']!.length + ws.bytes['assets/imported/player.png']!.length,
      },
      {
        packId: 'extra',
        manifest: 'packs/extra/manifest.json',
        files: 1,
        totalBytes: ws.bytes['assets/audio/theme.ogg']!.length,
      },
    ]);

    // 输出不含绝对路径。
    for (const rel of ['manifest.json', 'packs/base/manifest.json', 'packs/extra/manifest.json']) {
      const text = readFileSync(join(ws.outDir, ...rel.split('/')), 'utf8');
      expect(text).not.toContain(ws.root);
      expect(text).not.toContain(ws.workDir);
    }

    const validation = validateCompiledOutput(ws.outDir);
    expect(validation).toEqual({ ok: true, errors: [] });

    // 源目录只读。
    expect(snapshotDir(ws.root)).toEqual(rootBefore);
  });

  test('重复编译逐字节确定；同 outDir 替换后清理过期文件与临时目录', async () => {
    const ws = createBaseWorkspace('determinism');
    await compileAssets({ sourcePath: ws.sourcePath, outDir: ws.outDir });
    const first = snapshotDir(ws.outDir);

    await compileAssets({ sourcePath: ws.sourcePath, outDir: ws.outDir });
    expect(snapshotDir(ws.outDir)).toEqual(first);

    const out2 = join(ws.workDir, 'out2');
    await compileAssets({ sourcePath: ws.sourcePath, outDir: out2 });
    expect(snapshotDir(out2)).toEqual(first);

    writeFileAt(ws.outDir, 'stale.txt', 'stale');
    writeFileAt(ws.outDir, 'packs/base/stale.bin', Buffer.from('stale-pack'));
    await compileAssets({ sourcePath: ws.sourcePath, outDir: ws.outDir });
    expect(existsSync(join(ws.outDir, 'stale.txt'))).toBe(false);
    expect(existsSync(join(ws.outDir, 'packs', 'base', 'stale.bin'))).toBe(false);
    expect(snapshotDir(ws.outDir)).toEqual(first);
    expect(tempSiblings(ws.workDir)).toEqual([]);
  });

  test('未指定 pack 归入 default；显式 packs 声明一致；同 runtimePath 可跨包；outDir 可在 root 内', async () => {
    const work = makeWorkDir('default-pack');
    const root = join(work, 'root');
    writeFileAt(root, 'a.bin', Buffer.from('aaa'));
    writeFileAt(root, 'b.bin', Buffer.from('bbb'));

    // 1) 省略 packs：由 assets[].pack 推导，省略 pack 进 default。
    const defaultSource: AssetCompilerSource = {
      version: 1,
      engineVersion: '1.0.0',
      assetVersion: '1.2.3',
      assets: [{ id: 'a', type: 'binary', source: 'a.bin' }],
    };
    const outDefault = join(work, 'out-default');
    const defaultResult = await compileAssets({
      source: defaultSource,
      rootDir: root,
      outDir: outDefault,
    });
    expect(defaultResult.packs.map((pack) => pack.packId)).toEqual(['default']);
    expect(existsSync(join(outDefault, 'packs', 'default', 'manifest.json'))).toBe(true);
    expect(readJson<CompiledPackManifest>(join(outDefault, 'packs', 'default', 'manifest.json')).files[0]?.path).toBe('a.bin');

    // 2) 显式 packs 声明（一个显式列成员、一个省略列表），且同 runtimePath 跨包允许。
    const explicitSource: AssetCompilerSource = {
      version: 1,
      engineVersion: '1.0.0',
      assetVersion: '1.2.3',
      assets: [
        { id: 'a', type: 'binary', source: 'a.bin', pack: 'p1', runtimePath: 'same.bin' },
        { id: 'b', type: 'binary', source: 'b.bin', pack: 'p2', runtimePath: 'same.bin' },
      ],
      packs: [{ id: 'p1', assets: ['a'] }, { id: 'p2' }],
    };
    const outExplicit = join(root, 'dist', 'assets');
    const explicitResult = await compileAssets({
      source: explicitSource,
      rootDir: root,
      outDir: outExplicit,
    });
    expect(explicitResult.packs.map((pack) => pack.packId)).toEqual(['p1', 'p2']);
    expect(validateCompiledOutput(outExplicit).ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 输入校验矩阵
// ---------------------------------------------------------------------------

function prepareValidationRoot(
  workDir: string,
  root: string,
  setup?: (workDir: string, root: string) => void,
): void {
  mkdirSync(join(root, 'assets', 'dir'), { recursive: true });
  writeFileAt(root, 'assets/a.bin', Buffer.from('aaa'));
  writeFileAt(root, 'assets/b.bin', Buffer.from('bbb'));
  writeFileAt(root, 'assets/glsl.glsl', 'not actually shader source');
  writeFileAt(root, 'manifest.json', Buffer.from('{}'));
  setup?.(workDir, root);
}

interface InputErrorCase {
  readonly name: string;
  readonly source: () => unknown;
  readonly code: string;
  readonly pathPart?: string;
}

const inputErrorCases: readonly InputErrorCase[] = [
  {
    name: '顶层不是对象',
    source: () => 'not-an-object',
    code: 'INVALID_SOURCE',
    pathPart: 'source',
  },
  {
    name: 'version 不是 1',
    source: () => ({ ...baseValidSource(), version: 2 }),
    code: 'INVALID_SOURCE',
    pathPart: 'version',
  },
  {
    name: 'engineVersion 为空',
    source: () => ({ ...baseValidSource(), engineVersion: '' }),
    code: 'INVALID_SOURCE',
    pathPart: 'engineVersion',
  },
  {
    name: 'engineVersion 首尾空白',
    source: () => ({ ...baseValidSource(), engineVersion: ' 1.0 ' }),
    code: 'INVALID_SOURCE',
    pathPart: 'engineVersion',
  },
  {
    name: 'assetVersion 缺失',
    source: () => {
      const value = baseValidSource();
      delete value.assetVersion;
      return value;
    },
    code: 'INVALID_SOURCE',
    pathPart: 'assetVersion',
  },
  {
    name: 'assets 为空数组',
    source: () => ({ ...baseValidSource(), assets: [] }),
    code: 'INVALID_SOURCE',
    pathPart: 'assets',
  },
  {
    name: 'assets 不是数组',
    source: () => ({ ...baseValidSource(), assets: {} }),
    code: 'INVALID_SOURCE',
    pathPart: 'assets',
  },
  {
    name: 'asset 条目不是对象',
    source: () => ({ ...baseValidSource(), assets: ['x'] }),
    code: 'INVALID_SOURCE',
    pathPart: 'assets[0]',
  },
  {
    name: '未知顶层字段',
    source: () => ({ ...baseValidSource(), extra: true }),
    code: 'INVALID_SOURCE',
    pathPart: 'extra',
  },
  {
    name: '未知 asset 字段',
    source: () => ({
      ...baseValidSource(),
      assets: [{ id: 'a', type: 'binary', source: 'assets/a.bin', foo: 1 }],
    }),
    code: 'INVALID_SOURCE',
    pathPart: 'assets[0].foo',
  },
  {
    name: 'asset id 为空',
    source: () => ({
      ...baseValidSource(),
      assets: [{ id: '   ', type: 'binary', source: 'assets/a.bin' }],
    }),
    code: 'INVALID_ASSET_ID',
    pathPart: 'assets[0].id',
  },
  {
    name: 'asset id 重复',
    source: () => ({
      ...baseValidSource(),
      assets: [
        { id: 'a', type: 'binary', source: 'assets/a.bin' },
        { id: 'a', type: 'binary', source: 'assets/b.bin' },
      ],
    }),
    code: 'DUPLICATE_ASSET_ID',
    pathPart: 'assets[1].id',
  },
  {
    name: 'type 为空',
    source: () => ({
      ...baseValidSource(),
      assets: [{ id: 'a', type: '', source: 'assets/a.bin' }],
    }),
    code: 'INVALID_SOURCE',
    pathPart: 'assets[0].type',
  },
  {
    name: 'source 缺失',
    source: () => ({
      ...baseValidSource(),
      assets: [{ id: 'a', type: 'binary' }],
    }),
    code: 'INVALID_SOURCE_PATH',
    pathPart: 'assets[0].source',
  },
  {
    name: 'source 绝对路径',
    source: () => ({
      ...baseValidSource(),
      assets: [{ id: 'a', type: 'binary', source: '/etc/passwd' }],
    }),
    code: 'INVALID_SOURCE_PATH',
    pathPart: 'assets[0].source',
  },
  {
    name: 'source Windows 盘符',
    source: () => ({
      ...baseValidSource(),
      assets: [{ id: 'a', type: 'binary', source: 'C:/assets/a.bin' }],
    }),
    code: 'INVALID_SOURCE_PATH',
    pathPart: 'assets[0].source',
  },
  {
    name: 'source 越界 ../',
    source: () => ({
      ...baseValidSource(),
      assets: [{ id: 'a', type: 'binary', source: '../outside.bin' }],
    }),
    code: 'INVALID_SOURCE_PATH',
    pathPart: 'assets[0].source',
  },
  {
    name: 'source 反斜杠',
    source: () => ({
      ...baseValidSource(),
      assets: [{ id: 'a', type: 'binary', source: 'assets\\a.bin' }],
    }),
    code: 'INVALID_SOURCE_PATH',
    pathPart: 'assets[0].source',
  },
  {
    name: 'source 空段',
    source: () => ({
      ...baseValidSource(),
      assets: [{ id: 'a', type: 'binary', source: 'assets//a.bin' }],
    }),
    code: 'INVALID_SOURCE_PATH',
    pathPart: 'assets[0].source',
  },
  {
    name: 'source . 段',
    source: () => ({
      ...baseValidSource(),
      assets: [{ id: 'a', type: 'binary', source: './assets/a.bin' }],
    }),
    code: 'INVALID_SOURCE_PATH',
    pathPart: 'assets[0].source',
  },
  {
    name: 'source 文件不存在',
    source: () => ({
      ...baseValidSource(),
      assets: [{ id: 'a', type: 'binary', source: 'assets/missing.bin' }],
    }),
    code: 'SOURCE_NOT_FOUND',
    pathPart: 'assets[0].source',
  },
  {
    name: 'source 是目录（不支持文件）',
    source: () => ({
      ...baseValidSource(),
      assets: [{ id: 'a', type: 'binary', source: 'assets/dir' }],
    }),
    code: 'UNSUPPORTED_FILE',
    pathPart: 'assets[0].source',
  },
  {
    name: 'source 是 .glsl（禁止手写 GLSL）',
    source: () => ({
      ...baseValidSource(),
      assets: [{ id: 'a', type: 'shader', source: 'assets/glsl.glsl' }],
    }),
    code: 'UNSUPPORTED_FILE',
    pathPart: 'assets[0].source',
  },
  {
    name: 'source symlink 逃逸 root',
    source: () => ({
      ...baseValidSource(),
      assets: [{ id: 'a', type: 'binary', source: 'assets/link.bin' }],
    }),
    code: 'SOURCE_PATH_ESCAPE',
    pathPart: 'assets[0].source',
  },
  {
    name: 'pack id 越界',
    source: () => ({
      ...baseValidSource(),
      assets: [{ id: 'a', type: 'binary', source: 'assets/a.bin', pack: '../x' }],
    }),
    code: 'INVALID_PACK_ID',
    pathPart: 'assets[0].pack',
  },
  {
    name: 'pack id 含斜杠',
    source: () => ({
      ...baseValidSource(),
      assets: [{ id: 'a', type: 'binary', source: 'assets/a.bin', pack: 'a/b' }],
    }),
    code: 'INVALID_PACK_ID',
    pathPart: 'assets[0].pack',
  },
  {
    name: 'packs 为空数组',
    source: () => ({ ...baseValidSource(), packs: [] }),
    code: 'INVALID_SOURCE',
    pathPart: 'packs',
  },
  {
    name: 'pack 声明未知字段',
    source: () => ({ ...baseValidSource(), packs: [{ id: 'default', extra: true }] }),
    code: 'INVALID_SOURCE',
    pathPart: 'packs[0].extra',
  },
  {
    name: 'pack id 重复',
    source: () => ({
      ...baseValidSource(),
      packs: [{ id: 'default' }, { id: 'default' }],
    }),
    code: 'DUPLICATE_PACK_ID',
    pathPart: 'packs[1].id',
  },
  {
    name: 'pack 未声明',
    source: () => ({
      ...baseValidSource(),
      assets: [{ id: 'a', type: 'binary', source: 'assets/a.bin', pack: 'base' }],
      packs: [{ id: 'other' }],
    }),
    code: 'UNDECLARED_PACK',
    pathPart: 'assets[0].pack',
  },
  {
    name: 'pack 列表引用未知 asset',
    source: () => ({
      ...baseValidSource(),
      packs: [{ id: 'default', assets: ['ghost'] }],
    }),
    code: 'UNKNOWN_PACK_ASSET',
    pathPart: 'packs[0].assets[0]',
  },
  {
    name: 'pack 列表重复 asset',
    source: () => ({
      ...baseValidSource(),
      packs: [{ id: 'default', assets: ['a', 'a'] }],
    }),
    code: 'DUPLICATE_PACK_ASSET',
    pathPart: 'packs[0].assets[1]',
  },
  {
    name: 'pack 列表类型错误',
    source: () => ({
      ...baseValidSource(),
      packs: [{ id: 'default', assets: 'a' }],
    }),
    code: 'INVALID_SOURCE',
    pathPart: 'packs[0].assets',
  },
  {
    name: 'pack 列表跨包归属不一致',
    source: () => ({
      ...baseValidSource(),
      assets: [
        { id: 'a', type: 'binary', source: 'assets/a.bin', pack: 'base' },
        { id: 'b', type: 'binary', source: 'assets/b.bin', pack: 'other' },
      ],
      packs: [{ id: 'base', assets: ['b'] }, { id: 'other' }],
    }),
    code: 'PACK_ASSIGNMENT_MISMATCH',
    pathPart: 'packs[0].assets[0]',
  },
  {
    name: 'pack 显式列表遗漏归属 asset',
    source: () => ({
      ...baseValidSource(),
      packs: [{ id: 'default', assets: [] }],
    }),
    code: 'PACK_ASSET_LIST_MISMATCH',
    pathPart: 'packs[0].assets',
  },
  {
    name: '空 pack',
    source: () => ({
      ...baseValidSource(),
      packs: [{ id: 'default' }, { id: 'unused' }],
    }),
    code: 'EMPTY_PACK',
    pathPart: 'packs[1].id',
  },
  {
    name: '依赖缺失',
    source: () => ({
      ...baseValidSource(),
      assets: [{ id: 'a', type: 'binary', source: 'assets/a.bin', dependencies: ['ghost'] }],
    }),
    code: 'MISSING_DEPENDENCY',
    pathPart: 'assets[0].dependencies[0]',
  },
  {
    name: '依赖重复',
    source: () => ({
      ...baseValidSource(),
      assets: [
        { id: 'a', type: 'binary', source: 'assets/a.bin', dependencies: ['b', 'b'] },
        { id: 'b', type: 'binary', source: 'assets/b.bin' },
      ],
    }),
    code: 'DUPLICATE_DEPENDENCY',
    pathPart: 'assets[0].dependencies[1]',
  },
  {
    name: '依赖循环（两节点）',
    source: () => ({
      ...baseValidSource(),
      assets: [
        { id: 'a', type: 'binary', source: 'assets/a.bin', dependencies: ['b'] },
        { id: 'b', type: 'binary', source: 'assets/b.bin', dependencies: ['a'] },
      ],
    }),
    code: 'DEPENDENCY_CYCLE',
    pathPart: 'assets',
  },
  {
    name: '依赖自环',
    source: () => ({
      ...baseValidSource(),
      assets: [{ id: 'a', type: 'binary', source: 'assets/a.bin', dependencies: ['a'] }],
    }),
    code: 'DEPENDENCY_CYCLE',
    pathPart: 'assets[0].dependencies[0]',
  },
  {
    name: '依赖类型错误',
    source: () => ({
      ...baseValidSource(),
      assets: [{ id: 'a', type: 'binary', source: 'assets/a.bin', dependencies: [42] }],
    }),
    code: 'INVALID_DEPENDENCY',
    pathPart: 'assets[0].dependencies[0]',
  },
  {
    name: 'category 非法',
    source: () => ({
      ...baseValidSource(),
      assets: [{ id: 'a', type: 'binary', source: 'assets/a.bin', category: 'texture' }],
    }),
    code: 'INVALID_CATEGORY',
    pathPart: 'assets[0].category',
  },
  {
    name: 'estimatedBytes 非对象',
    source: () => ({
      ...baseValidSource(),
      assets: [{ id: 'a', type: 'binary', source: 'assets/a.bin', estimatedBytes: 12 }],
    }),
    code: 'INVALID_ESTIMATED_BYTES',
    pathPart: 'assets[0].estimatedBytes',
  },
  {
    name: 'estimatedBytes 负数',
    source: () => ({
      ...baseValidSource(),
      assets: [
        { id: 'a', type: 'binary', source: 'assets/a.bin', estimatedBytes: { decode: -1 } },
      ],
    }),
    code: 'INVALID_ESTIMATED_BYTES',
    pathPart: 'assets[0].estimatedBytes.decode',
  },
  {
    name: 'estimatedBytes 非有限',
    source: () => ({
      ...baseValidSource(),
      assets: [
        { id: 'a', type: 'binary', source: 'assets/a.bin', estimatedBytes: { gpu: Number.NaN } },
      ],
    }),
    code: 'INVALID_ESTIMATED_BYTES',
    pathPart: 'assets[0].estimatedBytes.gpu',
  },
  {
    name: 'estimatedBytes 小数',
    source: () => ({
      ...baseValidSource(),
      assets: [
        { id: 'a', type: 'binary', source: 'assets/a.bin', estimatedBytes: { download: 1.5 } },
      ],
    }),
    code: 'INVALID_ESTIMATED_BYTES',
    pathPart: 'assets[0].estimatedBytes.download',
  },
  {
    name: 'estimatedBytes 未知字段',
    source: () => ({
      ...baseValidSource(),
      assets: [
        { id: 'a', type: 'binary', source: 'assets/a.bin', estimatedBytes: { disk: 1 } },
      ],
    }),
    code: 'INVALID_SOURCE',
    pathPart: 'assets[0].estimatedBytes.disk',
  },
  {
    name: 'metadata 非对象',
    source: () => ({
      ...baseValidSource(),
      assets: [{ id: 'a', type: 'binary', source: 'assets/a.bin', metadata: [] }],
    }),
    code: 'INVALID_METADATA',
    pathPart: 'assets[0].metadata',
  },
  {
    name: 'metadata 含非 JSON 数字',
    source: () => ({
      ...baseValidSource(),
      assets: [
        { id: 'a', type: 'binary', source: 'assets/a.bin', metadata: { score: Number.POSITIVE_INFINITY } },
      ],
    }),
    code: 'INVALID_METADATA',
    pathPart: 'assets[0].metadata.score',
  },
  {
    name: 'metadata 含 undefined',
    source: () => ({
      ...baseValidSource(),
      assets: [
        { id: 'a', type: 'binary', source: 'assets/a.bin', metadata: { missing: undefined } },
      ],
    }),
    code: 'INVALID_METADATA',
    pathPart: 'assets[0].metadata.missing',
  },
  {
    name: 'runtimePath 绝对路径',
    source: () => ({
      ...baseValidSource(),
      assets: [{ id: 'a', type: 'binary', source: 'assets/a.bin', runtimePath: '/tmp/x.bin' }],
    }),
    code: 'INVALID_RUNTIME_PATH',
    pathPart: 'assets[0].runtimePath',
  },
  {
    name: 'runtimePath 越界',
    source: () => ({
      ...baseValidSource(),
      assets: [{ id: 'a', type: 'binary', source: 'assets/a.bin', runtimePath: '../x.bin' }],
    }),
    code: 'INVALID_RUNTIME_PATH',
    pathPart: 'assets[0].runtimePath',
  },
  {
    name: 'runtimePath 反斜杠',
    source: () => ({
      ...baseValidSource(),
      assets: [{ id: 'a', type: 'binary', source: 'assets/a.bin', runtimePath: 'a\\b.bin' }],
    }),
    code: 'INVALID_RUNTIME_PATH',
    pathPart: 'assets[0].runtimePath',
  },
  {
    name: 'runtimePath 占用 manifest.json',
    source: () => ({
      ...baseValidSource(),
      assets: [{ id: 'a', type: 'binary', source: 'assets/a.bin', runtimePath: 'manifest.json' }],
    }),
    code: 'INVALID_RUNTIME_PATH',
    pathPart: 'assets[0].runtimePath',
  },
  {
    name: '默认 runtimePath 与 manifest.json 冲突',
    source: () => ({
      ...baseValidSource(),
      assets: [{ id: 'a', type: 'binary', source: 'manifest.json' }],
    }),
    code: 'INVALID_RUNTIME_PATH',
    pathPart: 'assets[0].runtimePath',
  },
  {
    name: 'runtimePath 同包重复',
    source: () => ({
      ...baseValidSource(),
      assets: [
        { id: 'a', type: 'binary', source: 'assets/a.bin', runtimePath: 'same.bin' },
        { id: 'b', type: 'binary', source: 'assets/b.bin', runtimePath: 'same.bin' },
      ],
    }),
    code: 'RUNTIME_PATH_CONFLICT',
    pathPart: 'runtimePath',
  },
  {
    name: 'runtimePath 文件/目录祖先冲突',
    source: () => ({
      ...baseValidSource(),
      assets: [
        { id: 'a', type: 'binary', source: 'assets/a.bin', runtimePath: 'dir' },
        { id: 'b', type: 'binary', source: 'assets/b.bin', runtimePath: 'dir/file.bin' },
      ],
    }),
    code: 'RUNTIME_PATH_CONFLICT',
    pathPart: 'runtimePath',
  },
  {
    name: '默认 runtimePath（同 source）冲突',
    source: () => ({
      ...baseValidSource(),
      assets: [
        { id: 'a', type: 'binary', source: 'assets/a.bin' },
        { id: 'b', type: 'binary', source: 'assets/a.bin' },
      ],
    }),
    code: 'RUNTIME_PATH_CONFLICT',
    pathPart: 'runtimePath',
  },
];

describe('asset-compiler — 输入校验矩阵', () => {
  for (let index = 0; index < inputErrorCases.length; index += 1) {
    const errorCase = inputErrorCases[index];
    if (errorCase === undefined) continue;
    test(`输入校验[${index}]: ${errorCase.name} → ${errorCase.code}`, async () => {
      const workDir = makeWorkDir('invalid');
      const root = join(workDir, 'project');
      mkdirSync(root, { recursive: true });
      prepareValidationRoot(workDir, root, (work, projectRoot) => {
        if (errorCase.name === 'source symlink 逃逸 root') {
          const outside = join(work, 'outside.bin');
          writeFileSync(outside, 'outside');
          symlinkSync(outside, join(projectRoot, 'assets', 'link.bin'));
        }
      });
      const outDir = join(workDir, 'out');
      let caught: unknown;
      try {
        await compileAssets({
          source: errorCase.source() as unknown as AssetCompilerSource,
          rootDir: root,
          outDir,
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(AssetCompilerError);
      const compilerError = caught as AssetCompilerError;
      expect(compilerError.code).toBe(errorCase.code);
      if (errorCase.pathPart !== undefined) {
        expect(String(compilerError.details?.path ?? '')).toContain(errorCase.pathPart);
      }
      expect(existsSync(outDir)).toBe(false);
      expect(tempSiblings(workDir)).toEqual([]);
    });
  }

  test('源 manifest 文件错误：缺失、目录、非法 JSON', async () => {
    const work = makeWorkDir('manifest-errors');
    const out = join(work, 'out');

    let caught: unknown;
    try {
      await compileAssets({ sourcePath: join(work, 'missing.json'), outDir: out });
    } catch (error) {
      caught = error;
    }
    expect((caught as AssetCompilerError).code).toBe('SOURCE_MANIFEST_NOT_FOUND');

    const dirPath = join(work, 'manifest-dir');
    mkdirSync(dirPath);
    caught = undefined;
    try {
      await compileAssets({ sourcePath: dirPath, outDir: out });
    } catch (error) {
      caught = error;
    }
    expect((caught as AssetCompilerError).code).toBe('SOURCE_MANIFEST_INVALID');

    const badJson = join(work, 'bad.json');
    writeFileSync(badJson, '{ not json', 'utf8');
    caught = undefined;
    try {
      await compileAssets({ sourcePath: badJson, outDir: out });
    } catch (error) {
      caught = error;
    }
    expect((caught as AssetCompilerError).code).toBe('INVALID_SOURCE_JSON');
    expect(existsSync(out)).toBe(false);
  });

  test('rootDir / outDir 参数校验', async () => {
    const ws = createBaseWorkspace('path-guard');
    const rootBefore = snapshotDir(ws.root);

    let caught: unknown;
    try {
      await compileAssets({
        sourcePath: ws.sourcePath,
        rootDir: join(ws.workDir, 'no-such-root'),
        outDir: ws.outDir,
      });
    } catch (error) {
      caught = error;
    }
    expect((caught as AssetCompilerError).code).toBe('INVALID_ROOT');

    // outDir 与 root 重叠 / 包含 root 均拒绝且不破坏输入。
    for (const badOut of [ws.root, ws.workDir]) {
      caught = undefined;
      try {
        await compileAssets({ sourcePath: ws.sourcePath, outDir: badOut });
      } catch (error) {
        caught = error;
      }
      expect((caught as AssetCompilerError).code).toBe('OUTDIR_OVERLAPS_INPUT');
    }
    expect(snapshotDir(ws.root)).toEqual(rootBefore);

    const existingFile = join(ws.workDir, 'existing-file');
    writeFileSync(existingFile, 'not a dir', 'utf8');
    caught = undefined;
    try {
      await compileAssets({ sourcePath: ws.sourcePath, outDir: existingFile });
    } catch (error) {
      caught = error;
    }
    expect((caught as AssetCompilerError).code).toBe('INVALID_OUTDIR');
  });
});

// ---------------------------------------------------------------------------
// 原子写入与失败保护
// ---------------------------------------------------------------------------

describe('asset-compiler — 原子写入与失败保护', () => {
  test('输入校验失败时旧 outDir 保持不变且无临时残留', async () => {
    const ws = createBaseWorkspace('atomic-invalid');
    writeFileAt(ws.outDir, 'keep.txt', 'old-output');
    writeFileAt(ws.outDir, 'packs/old/data.bin', Buffer.from('old-pack'));
    const outBefore = snapshotDir(ws.outDir);
    const rootBefore = snapshotDir(ws.root);

    const source = readJson<Record<string, unknown>>(ws.sourcePath);
    const assets = source.assets as Record<string, unknown>[];
    assets[0] = { ...assets[0], source: 'assets/missing.bin' };
    writeJson(ws.sourcePath, source);
    const rootWithBadSource = snapshotDir(ws.root);

    let caught: unknown;
    try {
      await compileAssets({ sourcePath: ws.sourcePath, outDir: ws.outDir });
    } catch (error) {
      caught = error;
    }
    expect((caught as AssetCompilerError).code).toBe('SOURCE_NOT_FOUND');
    expect(snapshotDir(ws.outDir)).toEqual(outBefore);
    expect(tempSiblings(ws.workDir)).toEqual([]);
    // 源目录未被写回（仅我们测试自己改的 manifest 生效，其余文件不变）。
    expect(snapshotDir(ws.root)).toEqual(rootWithBadSource);
    expect(rootBefore['assets/a.bin']).toBe(rootWithBadSource['assets/a.bin']);
  });

  test('成功替换旧 outDir：旧内容移除且无临时残留', async () => {
    const ws = createBaseWorkspace('atomic-replace');
    writeFileAt(ws.outDir, 'keep.txt', 'old-output');
    writeFileAt(ws.outDir, 'packs/old/data.bin', Buffer.from('old-pack'));

    const result = await compileAssets({ sourcePath: ws.sourcePath, outDir: ws.outDir });
    expect(existsSync(join(ws.outDir, 'keep.txt'))).toBe(false);
    expect(existsSync(join(ws.outDir, 'packs', 'old'))).toBe(false);
    expect(existsSync(join(result.outDir, 'manifest.json'))).toBe(true);
    expect(validateCompiledOutput(ws.outDir).ok).toBe(true);
    expect(tempSiblings(ws.workDir)).toEqual([]);
  });

  test('shader lint 失败在 staging 后发生：旧 outDir 保留、staging 清理', async () => {
    const ws = createBaseWorkspace('atomic-shader-fail');
    writeFileAt(ws.outDir, 'keep.txt', 'old-output');
    const outBefore = snapshotDir(ws.outDir);

    const shaderDir = join(ws.workDir, 'shaders-src');
    mkdirSync(shaderDir, { recursive: true });
    copyFileSync(join(INVALID_SHADER_DIR, 'compute.wgsl'), join(shaderDir, 'bad.wgsl'));
    const shaderBefore = snapshotDir(shaderDir);

    let caught: unknown;
    try {
      await compileAssets({
        sourcePath: ws.sourcePath,
        outDir: ws.outDir,
        shaderSrcDir: shaderDir,
        skipCargoBuild: true,
      });
    } catch (error) {
      caught = error;
    }
    expect((caught as AssetCompilerError).code).toBe('SHADER_BUILD_FAILED');
    expect(snapshotDir(ws.outDir)).toEqual(outBefore);
    expect(snapshotDir(shaderDir)).toEqual(shaderBefore);
    expect(tempSiblings(ws.workDir)).toEqual([]);
  });

  test('写入失败（outDir 父路径是普通文件）不会破坏已有输出', async () => {
    const ws = createBaseWorkspace('atomic-write-fail');
    const blocked = join(ws.workDir, 'blocked');
    writeFileSync(blocked, 'not a directory', 'utf8');

    let caught: unknown;
    try {
      await compileAssets({ sourcePath: ws.sourcePath, outDir: join(blocked, 'out') });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AssetCompilerError);
    const code = (caught as AssetCompilerError).code;
    expect(['OUTPUT_WRITE_FAILED', 'INVALID_OUTDIR']).toContain(code);
    expect(tempSiblings(ws.workDir)).toEqual([]);
    expect(existsSync(join(ws.workDir, 'out'))).toBe(false);
  });

  test('源目录在成功编译后保持不变（只读）', async () => {
    const ws = createBaseWorkspace('source-readonly');
    const before = snapshotDir(ws.root);
    await compileAssets({ sourcePath: ws.sourcePath, outDir: ws.outDir });
    expect(snapshotDir(ws.root)).toEqual(before);
  });
});

// ---------------------------------------------------------------------------
// WGSL 变体
// ---------------------------------------------------------------------------

describe('asset-compiler — WGSL 变体', () => {
  test('shaderSrcDir 生成 GLSL+meta 到 shaders/，记录哈希且通过校验', async () => {
    const ws = createBaseWorkspace('shader-valid');
    const rootBefore = snapshotDir(ws.root);
    const result = await compileAssets({
      sourcePath: ws.sourcePath,
      outDir: ws.outDir,
      shaderSrcDir: VALID_SHADER_DIR,
      skipCargoBuild: SKIP_CARGO,
    });

    const variants = result.shaderVariants;
    expect(variants).toBeDefined();
    expect(variants?.sourceDir).toBe('valid');
    expect(variants?.files.map((file) => file.path)).toEqual([
      'basic.fragment.webgl2.glsl',
      'basic.vertex.webgl2.glsl',
      'basic.webgl2.meta.json',
    ]);

    const manifest = readJson<CompiledManifest>(join(ws.outDir, 'manifest.json'));
    expect(manifest.build.shaderVariants).toEqual(variants);
    expect(manifest.build.shaderVariants?.files).toHaveLength(3);

    for (const file of variants?.files ?? []) {
      const absolute = join(ws.outDir, 'shaders', ...file.path.split('/'));
      expect(existsSync(absolute)).toBe(true);
      const data = readFileSync(absolute);
      expect(file.sizeBytes).toBe(data.length);
      expect(file.checksum).toBe(`sha256:${sha256Hex(data)}`);
    }

    const vertex = readFileSync(join(ws.outDir, 'shaders', 'basic.vertex.webgl2.glsl'), 'utf8');
    expect(vertex.split('\n')[0]).toBe('#version 300 es');
    const meta = JSON.parse(
      readFileSync(join(ws.outDir, 'shaders', 'basic.webgl2.meta.json'), 'utf8'),
    ) as { nagaVersion: string; stages: { stage: string }[] };
    expect(meta.nagaVersion).toBe('31.0.1');
    expect(meta.stages.map((stage) => stage.stage)).toEqual(['vertex', 'fragment']);

    const manifestText = readFileSync(join(ws.outDir, 'manifest.json'), 'utf8');
    expect(manifestText).not.toContain(ws.root);
    expect(manifestText).not.toContain(ws.workDir);
    expect(manifestText).not.toContain(REPO_ROOT);

    expect(validateCompiledOutput(ws.outDir)).toEqual({ ok: true, errors: [] });
    expect(snapshotDir(ws.root)).toEqual(rootBefore);

    // 相同输入重复编译输出逐字节相同。
    const out2 = join(ws.workDir, 'out2');
    await compileAssets({
      sourcePath: ws.sourcePath,
      outDir: out2,
      shaderSrcDir: VALID_SHADER_DIR,
      skipCargoBuild: SKIP_CARGO,
    });
    expect(snapshotDir(out2)).toEqual(snapshotDir(ws.outDir));
    expect(tempSiblings(ws.workDir)).toEqual([]);
  });

  test('shaderSrcDir 位于 root 内时 sourceDir 记录相对 POSIX 路径', async () => {
    const work = makeWorkDir('shader-inside');
    const root = join(work, 'project');
    writeFileAt(root, 'assets/a.bin', Buffer.from('aaa'));
    const shaderDir = join(root, 'shaders-src');
    mkdirSync(shaderDir, { recursive: true });
    copyFileSync(join(VALID_SHADER_DIR, 'basic.wgsl'), join(shaderDir, 'basic.wgsl'));

    const source: AssetCompilerSource = {
      version: 1,
      engineVersion: '0.1.0',
      assetVersion: '1.0.0',
      assets: [{ id: 'a', type: 'binary', source: 'assets/a.bin' }],
    };
    const outDir = join(work, 'out');
    const result = await compileAssets({
      source,
      rootDir: root,
      outDir,
      shaderSrcDir: shaderDir,
      skipCargoBuild: SKIP_CARGO,
    });
    expect(result.shaderVariants?.sourceDir).toBe('shaders-src');
    expect(validateCompiledOutput(outDir).ok).toBe(true);
    const manifestText = readFileSync(join(outDir, 'manifest.json'), 'utf8');
    expect(manifestText).not.toContain(root);
    expect(manifestText).not.toContain(work);
  });

  test('shaderSrcDir 含手写 GLSL/HLSL 或非 .wgsl 文件时拒绝', async () => {
    const cases: readonly { readonly fileName: string; readonly shouldFail: boolean }[] = [
      { fileName: 'legacy.glsl', shouldFail: true },
      { fileName: 'legacy.hlsl', shouldFail: true },
      { fileName: 'README.md', shouldFail: true },
      { fileName: 'shader.vert', shouldFail: true },
    ];
    for (const testCase of cases) {
      const ws = createBaseWorkspace('shader-reject');
      writeFileAt(ws.outDir, 'keep.txt', 'old-output');
      const outBefore = snapshotDir(ws.outDir);
      const shaderDir = join(ws.workDir, 'shader-src');
      mkdirSync(shaderDir, { recursive: true });
      copyFileSync(join(VALID_SHADER_DIR, 'basic.wgsl'), join(shaderDir, 'basic.wgsl'));
      writeFileSync(join(shaderDir, testCase.fileName), 'not-wgsl', 'utf8');

      let caught: unknown;
      try {
        await compileAssets({
          sourcePath: ws.sourcePath,
          outDir: ws.outDir,
          shaderSrcDir: shaderDir,
          skipCargoBuild: true,
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(AssetCompilerError);
      expect((caught as AssetCompilerError).code).toBe('SHADER_SOURCE_INVALID');
      expect(String((caught as AssetCompilerError).details?.path ?? '')).toContain(testCase.fileName);
      expect(snapshotDir(ws.outDir)).toEqual(outBefore);
      expect(tempSiblings(ws.workDir)).toEqual([]);
    }
  });

  test('shaderSrcDir 为空或含子目录时拒绝', async () => {
    // 空目录
    const ws1 = createBaseWorkspace('shader-empty');
    const emptyDir = join(ws1.workDir, 'empty-shaders');
    mkdirSync(emptyDir);
    let caught: unknown;
    try {
      await compileAssets({
        sourcePath: ws1.sourcePath,
        outDir: ws1.outDir,
        shaderSrcDir: emptyDir,
        skipCargoBuild: true,
      });
    } catch (error) {
      caught = error;
    }
    expect((caught as AssetCompilerError).code).toBe('SHADER_SOURCE_INVALID');

    // 子目录
    const ws2 = createBaseWorkspace('shader-subdir');
    const nestedDir = join(ws2.workDir, 'nested-shaders');
    mkdirSync(join(nestedDir, 'sub'), { recursive: true });
    copyFileSync(join(VALID_SHADER_DIR, 'basic.wgsl'), join(nestedDir, 'basic.wgsl'));
    caught = undefined;
    try {
      await compileAssets({
        sourcePath: ws2.sourcePath,
        outDir: ws2.outDir,
        shaderSrcDir: nestedDir,
        skipCargoBuild: true,
      });
    } catch (error) {
      caught = error;
    }
    expect((caught as AssetCompilerError).code).toBe('SHADER_SOURCE_INVALID');
    expect(existsSync(ws2.outDir)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// validateCompiledOutput 正反例（共享一个带 shader 的编译模板）
// ---------------------------------------------------------------------------

const templateWorkspace = createBaseWorkspace('validator-template');
await compileAssets({
  sourcePath: templateWorkspace.sourcePath,
  outDir: templateWorkspace.outDir,
  shaderSrcDir: VALID_SHADER_DIR,
  skipCargoBuild: SKIP_CARGO,
});

function freshTemplateOutput(label: string): string {
  const work = makeWorkDir(label);
  const dest = join(work, 'out');
  cpSync(templateWorkspace.outDir, dest, { recursive: true });
  return dest;
}

describe('asset-compiler — validateCompiledOutput', () => {
  test('正例：完整产物（含 shader 变体）校验通过', () => {
    expect(validateCompiledOutput(templateWorkspace.outDir)).toEqual({ ok: true, errors: [] });
  });

  test('篡改资源字节（同长度）→ CHECKSUM_MISMATCH；截断 → SIZE_MISMATCH + CHECKSUM_MISMATCH', () => {
    const out1 = freshTemplateOutput('validate-tamper-checksum');
    const player = join(out1, 'packs', 'base', 'player.png');
    const original = readFileSync(player);
    const mutated = Buffer.from(original);
    mutated[0] = (mutated[0] ?? 0) ^ 0xff;
    writeFileSync(player, mutated);
    expectInvalid(validateCompiledOutput(out1), ['CHECKSUM_MISMATCH']);

    const out2 = freshTemplateOutput('validate-tamper-size');
    const player2 = join(out2, 'packs', 'base', 'player.png');
    writeFileSync(player2, original.subarray(0, 3));
    expectInvalid(validateCompiledOutput(out2), ['SIZE_MISMATCH', 'CHECKSUM_MISMATCH']);
  });

  test('删除资源文件 / 删除 pack manifest → MISSING_FILE / MISSING_PACK_MANIFEST', () => {
    const out1 = freshTemplateOutput('validate-missing-file');
    rmSync(join(out1, 'packs', 'base', 'player.png'));
    const result1 = validateCompiledOutput(out1);
    expectInvalid(result1, ['MISSING_FILE']);
    expect(result1.errors.some((issue) => issue.path === 'packs/base/player.png')).toBe(true);

    const out2 = freshTemplateOutput('validate-missing-pack-manifest');
    rmSync(join(out2, 'packs', 'base', 'manifest.json'));
    expectInvalid(validateCompiledOutput(out2), ['MISSING_PACK_MANIFEST']);
  });

  test('版本不一致 / checksum 格式 / checksumAlgorithm 错误', () => {
    const out1 = freshTemplateOutput('validate-version');
    const packPath1 = join(out1, 'packs', 'base', 'manifest.json');
    const pack1 = readJson<CompiledPackManifest>(packPath1);
    writeJson(packPath1, { ...pack1, engineVersion: '9.9.9' });
    const result1 = validateCompiledOutput(out1);
    expectInvalid(result1, ['VERSION_MISMATCH']);
    expect(result1.errors.some((issue) => issue.message.includes('engineVersion'))).toBe(true);

    const out2 = freshTemplateOutput('validate-asset-version');
    const packPath2 = join(out2, 'packs', 'base', 'manifest.json');
    const pack2 = readJson<CompiledPackManifest>(packPath2);
    writeJson(packPath2, { ...pack2, assetVersion: '9.9.9' });
    const result2 = validateCompiledOutput(out2);
    expectInvalid(result2, ['VERSION_MISMATCH']);
    expect(result2.errors.some((issue) => issue.message.includes('assetVersion'))).toBe(true);

    const out3 = freshTemplateOutput('validate-checksum-format');
    const packPath3 = join(out3, 'packs', 'base', 'manifest.json');
    const pack3 = readJson<CompiledPackManifest>(packPath3);
    const firstFile = pack3.files[0];
    if (firstFile === undefined) throw new Error('missing file entry');
    writeJson(packPath3, {
      ...pack3,
      files: [{ ...firstFile, checksum: 'md5:deadbeef' }, ...pack3.files.slice(1)],
    });
    expectInvalid(validateCompiledOutput(out3), ['INVALID_CHECKSUM_FORMAT']);

    const out4 = freshTemplateOutput('validate-algo');
    const packPath4 = join(out4, 'packs', 'base', 'manifest.json');
    const pack4 = readJson<CompiledPackManifest>(packPath4);
    writeJson(packPath4, { ...pack4, checksumAlgorithm: 'md5' });
    expectInvalid(validateCompiledOutput(out4), ['UNSUPPORTED_CHECKSUM_ALGORITHM']);
  });

  test('文件列表未排序 / 多余文件 / 缺失文件', () => {
    const out1 = freshTemplateOutput('validate-unsorted-pack');
    const packPath = join(out1, 'packs', 'base', 'manifest.json');
    const pack = readJson<CompiledPackManifest>(packPath);
    writeJson(packPath, { ...pack, files: [...pack.files].reverse() });
    expectInvalid(validateCompiledOutput(out1), ['UNSORTED_PACK_FILES']);

    const out2 = freshTemplateOutput('validate-unsorted-packs');
    const manifestPath2 = join(out2, 'manifest.json');
    const manifest2 = readJson<CompiledManifest>(manifestPath2);
    writeJson(manifestPath2, {
      ...manifest2,
      build: { ...manifest2.build, packs: [...manifest2.build.packs].reverse() },
    });
    expectInvalid(validateCompiledOutput(out2), ['UNSORTED_PACKS']);

    const out3 = freshTemplateOutput('validate-extra-pack-file');
    writeFileAt(out3, 'packs/base/undeclared.bin', Buffer.from('extra'));
    const result3 = validateCompiledOutput(out3);
    expectInvalid(result3, ['UNEXPECTED_FILE']);
    expect(result3.errors.some((issue) => issue.path === 'packs/base/undeclared.bin')).toBe(true);

    const out4 = freshTemplateOutput('validate-extra-root-file');
    writeFileAt(out4, 'extra.txt', 'extra');
    expectInvalid(validateCompiledOutput(out4), ['UNEXPECTED_FILE']);
  });

  test('manifest 缺失 / 坏 JSON / assets 非法 / build.assets 元数据不一致 / 引用未知 asset', () => {
    const out1 = freshTemplateOutput('validate-missing-manifest');
    rmSync(join(out1, 'manifest.json'));
    expectInvalid(validateCompiledOutput(out1), ['MISSING_MANIFEST']);

    const out2 = freshTemplateOutput('validate-bad-json');
    writeFileSync(join(out2, 'manifest.json'), '{bad json', 'utf8');
    expectInvalid(validateCompiledOutput(out2), ['INVALID_JSON']);

    const out3 = freshTemplateOutput('validate-bad-assets');
    const manifestPath3 = join(out3, 'manifest.json');
    const manifest3 = readJson<CompiledManifest>(manifestPath3);
    const assets3 = { ...manifest3.assets };
    delete assets3['config/game'];
    writeJson(manifestPath3, { ...manifest3, assets: assets3 });
    const result3 = validateCompiledOutput(out3);
    expectInvalid(result3, ['INVALID_ASSET_MANIFEST', 'UNKNOWN_BUILD_ASSET']);

    const out4 = freshTemplateOutput('validate-build-asset-mismatch');
    const manifestPath4 = join(out4, 'manifest.json');
    const manifest4 = readJson<CompiledManifest>(manifestPath4);
    const playerBuild = manifest4.build.assets['textures/player'];
    if (playerBuild === undefined) throw new Error('missing build asset');
    writeJson(manifestPath4, {
      ...manifest4,
      build: {
        ...manifest4.build,
        assets: {
          ...manifest4.build.assets,
          'textures/player': { ...playerBuild, checksum: `sha256:${'0'.repeat(64)}` },
        },
      },
    });
    expectInvalid(validateCompiledOutput(out4), ['ASSET_METADATA_MISMATCH']);

    const out5 = freshTemplateOutput('validate-unknown-asset-ref');
    const packPath5 = join(out5, 'packs', 'base', 'manifest.json');
    const pack5 = readJson<CompiledPackManifest>(packPath5);
    writeJson(packPath5, {
      ...pack5,
      files: pack5.files.map((file) =>
        file.assetId === 'textures/player' ? { ...file, assetId: 'ghost' } : file,
      ),
    });
    const result5 = validateCompiledOutput(out5);
    expectInvalid(result5, ['UNKNOWN_ASSET_REFERENCE', 'ASSET_ID_MISMATCH']);

    const out6 = freshTemplateOutput('validate-pack-path-mismatch');
    const manifestPath6 = join(out6, 'manifest.json');
    const manifest6 = readJson<CompiledManifest>(manifestPath6);
    writeJson(manifestPath6, {
      ...manifest6,
      build: {
        ...manifest6.build,
        packs: manifest6.build.packs.map((pack) =>
          pack.packId === 'base' ? { ...pack, manifest: 'packs/base/other.json' } : pack,
        ),
      },
    });
    expectInvalid(validateCompiledOutput(out6), ['PACK_MANIFEST_PATH_MISMATCH']);
  });

  test('shader 变体被篡改 / 删除 / 新增多余文件', () => {
    const out1 = freshTemplateOutput('validate-shader-tamper');
    const shaderFile = join(out1, 'shaders', 'basic.vertex.webgl2.glsl');
    writeFileSync(shaderFile, `${readFileSync(shaderFile, 'utf8')}\n// tampered\n`, 'utf8');
    expectInvalid(validateCompiledOutput(out1), ['SIZE_MISMATCH', 'CHECKSUM_MISMATCH']);

    const out2 = freshTemplateOutput('validate-shader-delete');
    rmSync(join(out2, 'shaders', 'basic.webgl2.meta.json'));
    expectInvalid(validateCompiledOutput(out2), ['MISSING_FILE']);

    const out3 = freshTemplateOutput('validate-shader-extra');
    writeFileAt(out3, 'shaders/extra.glsl', 'extra');
    expectInvalid(validateCompiledOutput(out3), ['UNEXPECTED_FILE']);
  });

  test('不存在的输出目录', () => {
    const work = makeWorkDir('validate-not-found');
    expectInvalid(validateCompiledOutput(join(work, 'nope')), ['OUTPUT_NOT_FOUND']);
  });
});

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

describe('asset-compiler — CLI', () => {
  test('--help 退出 0 且不构建', () => {
    const result = runBunScript(MAIN_PATH, ['--help']);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('用法');
    expect(result.stdout).toContain('--input');
    expect(result.stdout).toContain('--out');
    expect(result.stdout).toContain('--check');
    expect(result.stderr).toBe('');
  });

  test('编译 --json：stdout 单个 JSON、退出 0、产物可校验', async () => {
    const ws = createBaseWorkspace('cli-compile-json');
    const result = runBunScript(MAIN_PATH, ['--input', ws.sourcePath, '--out', ws.outDir, '--json']);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe('');
    const payload = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(payload.ok).toBe(true);
    expect(payload.command).toBe('compile');
    expect(payload.exitCode).toBe(0);
    expect(payload.outDir).toBe(resolve(ws.outDir));
    expect(payload.manifestPath).toBe(join(resolve(ws.outDir), 'manifest.json'));
    expect(Array.isArray(payload.packs)).toBe(true);
    expect((payload.packs as unknown[]).length).toBe(2);
    expect(Array.isArray(payload.assets)).toBe(true);
    expect((payload.assets as unknown[]).length).toBe(3);
    expect(payload.files).toBe(3);
    expect(payload.shaderVariants).toBeNull();
    expect(existsSync(join(ws.outDir, 'manifest.json'))).toBe(true);
    expect(validateCompiledOutput(ws.outDir).ok).toBe(true);
  });

  test('--root 指定解析 assets[].source 的根目录（source manifest 可在 root 外）', () => {
    const work = makeWorkDir('cli-root');
    const projectRoot = join(work, 'project');
    writeFileAt(projectRoot, 'assets/hero.bin', Buffer.from('hero-bytes'));
    const sourcePath = join(work, 'external-source.json');
    writeJson(sourcePath, {
      version: 1,
      engineVersion: '0.1.0',
      assetVersion: '1.0.0',
      assets: [{ id: 'hero', type: 'binary', source: 'assets/hero.bin' }],
    });
    const outDir = join(work, 'out');
    const result = runBunScript(MAIN_PATH, [
      '--input',
      sourcePath,
      '--root',
      projectRoot,
      '--out',
      outDir,
      '--json',
    ]);
    expect(result.exitCode).toBe(0);
    const payload = JSON.parse(result.stdout) as { ok: boolean; manifestPath: string };
    expect(payload.ok).toBe(true);
    expect(existsSync(payload.manifestPath)).toBe(true);
    expect(validateCompiledOutput(outDir).ok).toBe(true);
  });

  test('人类可读输出与 --quiet', () => {
    const ws = createBaseWorkspace('cli-human');
    const human = runBunScript(MAIN_PATH, ['--input', ws.sourcePath, '--out', ws.outDir]);
    expect(human.exitCode).toBe(0);
    expect(human.stdout).toContain('compiled');
    expect(human.stderr).toBe('');

    const out2 = join(ws.workDir, 'out2');
    const quiet = runBunScript(MAIN_PATH, [
      '--input',
      ws.sourcePath,
      '--out',
      out2,
      '--quiet',
    ]);
    expect(quiet.exitCode).toBe(0);
    expect(quiet.stdout).toBe('');
    expect(quiet.stderr).toBe('');
    expect(existsSync(join(out2, 'manifest.json'))).toBe(true);
  });

  test('用法错误退出 2（含 --json 形态）', () => {
    const missing = runBunScript(MAIN_PATH, []);
    expect(missing.exitCode).toBe(2);
    expect(missing.stderr).toContain('--input');

    const missingOut = runBunScript(MAIN_PATH, ['--input', 'x.json']);
    expect(missingOut.exitCode).toBe(2);
    expect(missingOut.stderr).toContain('--out');

    const unknown = runBunScript(MAIN_PATH, ['--bogus']);
    expect(unknown.exitCode).toBe(2);

    const jsonUsage = runBunScript(MAIN_PATH, ['--json']);
    expect(jsonUsage.exitCode).toBe(2);
    const payload = JSON.parse(jsonUsage.stdout) as Record<string, unknown>;
    expect(payload.ok).toBe(false);
    expect(payload.exitCode).toBe(2);
    expect(payload.code).toBe('USAGE_ERROR');
    expect(payload.error).toBeDefined();
    expect(jsonUsage.stderr.length).toBeGreaterThan(0);

    const conflict = runBunScript(MAIN_PATH, ['--check', 'somewhere', '--input', 'x.json']);
    expect(conflict.exitCode).toBe(2);
  });

  test('编译失败：--json 失败结构 + stderr 诊断 + 退出 1', async () => {
    const ws = createBaseWorkspace('cli-fail');
    const badSource = join(ws.workDir, 'bad.json');
    writeFileSync(badSource, '{bad', 'utf8');
    const result = runBunScript(MAIN_PATH, ['--input', badSource, '--out', ws.outDir, '--json']);
    expect(result.exitCode).toBe(1);
    const payload = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(payload.ok).toBe(false);
    expect(payload.command).toBe('compile');
    expect(payload.exitCode).toBe(1);
    expect(payload.code).toBe('INVALID_SOURCE_JSON');
    expect(typeof payload.message).toBe('string');
    expect(payload.error).toBeDefined();
    expect(result.stderr).toContain('INVALID_SOURCE_JSON');
    expect(existsSync(ws.outDir)).toBe(false);

    // 输入校验失败（缺 source 文件）也携带 details.path。
    const ws2 = createBaseWorkspace('cli-fail-details');
    const source = readJson<Record<string, unknown>>(ws2.sourcePath);
    const assets = source.assets as Record<string, unknown>[];
    assets[0] = { ...assets[0], source: 'assets/missing.bin' };
    writeJson(ws2.sourcePath, source);
    const result2 = runBunScript(MAIN_PATH, [
      '--input',
      ws2.sourcePath,
      '--out',
      ws2.outDir,
      '--json',
    ]);
    expect(result2.exitCode).toBe(1);
    const payload2 = JSON.parse(result2.stdout) as {
      ok: boolean;
      code: string;
      details?: { path?: string };
      error?: { code: string; details?: { path?: string } };
    };
    expect(payload2.ok).toBe(false);
    expect(payload2.code).toBe('SOURCE_NOT_FOUND');
    expect(payload2.details?.path).toContain('assets[0].source');
    expect(payload2.error?.code).toBe('SOURCE_NOT_FOUND');
  });

  test('--check 校验成功/失败；独立 check-output.ts 入口', () => {
    const ws = createBaseWorkspace('cli-check');
    const compile = runBunScript(MAIN_PATH, ['--input', ws.sourcePath, '--out', ws.outDir]);
    expect(compile.exitCode).toBe(0);

    const checkOk = runBunScript(MAIN_PATH, ['--check', ws.outDir, '--json']);
    expect(checkOk.exitCode).toBe(0);
    expect(checkOk.stderr).toBe('');
    const okPayload = JSON.parse(checkOk.stdout) as Record<string, unknown>;
    expect(okPayload.ok).toBe(true);
    expect(okPayload.command).toBe('check');
    expect(okPayload.exitCode).toBe(0);
    expect(okPayload.errors).toEqual([]);

    const humanOk = runBunScript(MAIN_PATH, ['--check', ws.outDir]);
    expect(humanOk.exitCode).toBe(0);
    expect(humanOk.stdout).toContain('output valid');

    // 篡改资源文件后校验失败。
    const player = join(ws.outDir, 'packs', 'base', 'player.png');
    const mutated = Buffer.from(readFileSync(player));
    mutated[0] = (mutated[0] ?? 0) ^ 0xff;
    writeFileSync(player, mutated);

    const checkBad = runBunScript(MAIN_PATH, ['--check', ws.outDir, '--json']);
    expect(checkBad.exitCode).toBe(1);
    const badPayload = JSON.parse(checkBad.stdout) as {
      ok: boolean;
      command: string;
      exitCode: number;
      code: string;
      errors: { code: string }[];
      details?: { errors?: { code: string }[] };
      error?: { code: string };
    };
    expect(badPayload.ok).toBe(false);
    expect(badPayload.command).toBe('check');
    expect(badPayload.exitCode).toBe(1);
    expect(badPayload.code).toBe('OUTPUT_INVALID');
    expect(badPayload.errors.some((issue) => issue.code === 'CHECKSUM_MISMATCH')).toBe(true);
    expect(badPayload.details?.errors?.length).toBeGreaterThan(0);
    expect(badPayload.error?.code).toBe('OUTPUT_INVALID');
    expect(checkBad.stderr.length).toBeGreaterThan(0);

    const humanBad = runBunScript(MAIN_PATH, ['--check', ws.outDir]);
    expect(humanBad.exitCode).toBe(1);
    expect(humanBad.stderr).toContain('CHECKSUM_MISMATCH');

    // 独立入口 check-output.ts
    const standaloneOk = runBunScript(CHECK_OUTPUT_PATH, [ws.outDir, '--json']);
    expect(standaloneOk.exitCode).toBe(1); // 当前目录仍被篡改
    const standaloneBadPayload = JSON.parse(standaloneOk.stdout) as { ok: boolean };
    expect(standaloneBadPayload.ok).toBe(false);

    const standaloneMissing = runBunScript(CHECK_OUTPUT_PATH, []);
    expect(standaloneMissing.exitCode).toBe(2);
    const standaloneJsonUsage = runBunScript(CHECK_OUTPUT_PATH, ['--json']);
    expect(standaloneJsonUsage.exitCode).toBe(2);
    const usagePayload = JSON.parse(standaloneJsonUsage.stdout) as { ok: boolean; code: string };
    expect(usagePayload.ok).toBe(false);
    expect(usagePayload.code).toBe('USAGE_ERROR');

    const standaloneHelp = runBunScript(CHECK_OUTPUT_PATH, ['--help']);
    expect(standaloneHelp.exitCode).toBe(0);
    expect(standaloneHelp.stdout).toContain('用法');

    // 恢复后独立入口成功。
    writeFileSync(player, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x10, 0x20, 0x30]));
    const standaloneFixed = runBunScript(CHECK_OUTPUT_PATH, [ws.outDir, '--json']);
    expect(standaloneFixed.exitCode).toBe(0);
    expect((JSON.parse(standaloneFixed.stdout) as { ok: boolean }).ok).toBe(true);

    const quietCheck = runBunScript(MAIN_PATH, ['--check', ws.outDir, '--quiet']);
    expect(quietCheck.exitCode).toBe(0);
    expect(quietCheck.stdout).toBe('');
    expect(quietCheck.stderr).toBe('');
  });

  test('CLI --shader-src-dir 透传并产出 shaderVariants', async () => {
    const ws = createBaseWorkspace('cli-shader');
    const args = [
      '--input',
      ws.sourcePath,
      '--out',
      ws.outDir,
      '--shader-src-dir',
      VALID_SHADER_DIR,
      '--json',
      ...(HAS_SHADER_COMPILER ? ['--skip-cargo-build'] : []),
    ];
    const result = runBunScript(MAIN_PATH, args);
    expect(result.exitCode).toBe(0);
    const payload = JSON.parse(result.stdout) as {
      ok: boolean;
      shaderVariants: { sourceDir: string; files: { path: string }[] } | null;
    };
    expect(payload.ok).toBe(true);
    expect(payload.shaderVariants?.sourceDir).toBe('valid');
    expect(payload.shaderVariants?.files.length).toBe(3);
    expect(existsSync(join(ws.outDir, 'shaders', 'basic.webgl2.meta.json'))).toBe(true);
    expect(validateCompiledOutput(ws.outDir).ok).toBe(true);
  });

  test('runCli 可直接嵌入调用（不触发 process.exit）', async () => {
    const lines: string[] = [];
    const io = {
      stdout: (text: string) => lines.push(text),
      stderr: (text: string) => lines.push(text),
    };
    const exitCode = await runCli(['--help'], io);
    expect(exitCode).toBe(0);
    expect(lines.join('')).toContain('用法');

    const checkLines: string[] = [];
    const checkIo = {
      stdout: (text: string) => checkLines.push(text),
      stderr: (text: string) => checkLines.push(text),
    };
    const checkResult = await runCheckCli(['--help'], checkIo);
    expect(checkResult.exitCode).toBe(0);
    expect(checkLines.join('')).toContain('用法');
  });
});

// ---------------------------------------------------------------------------
// 静态约束
// ---------------------------------------------------------------------------

function collectToolTsFiles(): string[] {
  const dir = join(REPO_ROOT, 'tools', 'asset-compiler');
  const files: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    )) {
      const absolute = join(current, entry.name);
      if (entry.isDirectory()) walk(absolute);
      else if (entry.name.endsWith('.ts')) files.push(absolute);
    }
  };
  walk(dir);
  return files;
}

const FORBIDDEN_GLSL_SOURCE_LITERALS = [
  '#version',
  'layout(',
  'gl_Position',
  'gl_FragColor',
  'precision highp',
];
const FORBIDDEN_RUNTIME_TRANSLATION_TOKENS = [
  'child_process',
  'Bun.spawn',
  'spawnSync',
  'execSync',
  'execFileSync',
];

describe('asset-compiler — 静态约束', () => {
  test('零第三方依赖：只允许 node:* 与相对导入', () => {
    const violations: string[] = [];
    for (const file of collectToolTsFiles()) {
      const text = readFileSync(file, 'utf8');
      const importPattern = /(?:from\s+|import\s*\(\s*|import\s+)['"]([^'"]+)['"]/g;
      for (const match of text.matchAll(importPattern)) {
        const specifier = match[1];
        if (specifier === undefined) continue;
        const allowed = specifier.startsWith('node:') || specifier.startsWith('.');
        if (!allowed) violations.push(`${file}: ${specifier}`);
      }
      if (/\brequire\s*\(/.test(text)) violations.push(`${file}: require()`);
    }
    expect(violations).toEqual([]);
  });

  test('不硬编码 GLSL、不直接调用 cargo/naga/子进程（只经 buildShaders）', () => {
    const violations: string[] = [];
    for (const file of collectToolTsFiles()) {
      const text = readFileSync(file, 'utf8');
      for (const literal of FORBIDDEN_GLSL_SOURCE_LITERALS) {
        if (text.includes(literal)) violations.push(`${file}: contains ${literal}`);
      }
      for (const token of FORBIDDEN_RUNTIME_TRANSLATION_TOKENS) {
        if (text.includes(token)) violations.push(`${file}: contains ${token}`);
      }
    }
    expect(violations).toEqual([]);
    const libText = readFileSync(join(REPO_ROOT, 'tools', 'asset-compiler', 'lib.ts'), 'utf8');
    expect(libText).toContain("from '../build-shaders'");
    expect(libText).toContain('buildShaders(');
  });

  test('无 any / @ts-ignore；不按平台名分支；CLI 有 import.meta.main 守卫', () => {
    const violations: string[] = [];
    const anyPattern = /(?::\s*any\b|\bas\s+any\b|<any>|\bany\s*\[\])/;
    for (const file of collectToolTsFiles()) {
      const text = readFileSync(file, 'utf8');
      if (anyPattern.test(text)) violations.push(`${file}: any keyword`);
      if (text.includes('@ts-ignore') || text.includes('@ts-nocheck')) {
        violations.push(`${file}: ts suppression`);
      }
      for (const platformToken of ['process.platform', "'win32'", "'darwin'", "'linux'"]) {
        if (text.includes(platformToken)) violations.push(`${file}: ${platformToken}`);
      }
    }
    expect(violations).toEqual([]);

    const mainText = readFileSync(join(REPO_ROOT, 'tools', 'asset-compiler', 'main.ts'), 'utf8');
    expect(mainText).toContain('import.meta.main');
    const checkText = readFileSync(
      join(REPO_ROOT, 'tools', 'asset-compiler', 'check-output.ts'),
      'utf8',
    );
    expect(checkText).toContain('import.meta.main');
  });
});
