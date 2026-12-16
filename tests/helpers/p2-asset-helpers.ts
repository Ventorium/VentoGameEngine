/**
 * P2 验收集成测试共享辅助（仅测试）：临时项目编译、fake transport 注册编译产物、
 * pack 存储驱动的 AssetLoader/Decoder 与基于真实 `WebGL2GraphicsDevice` + fake GL 的
 * 纹理上传器、GL 句柄统计与等待工具。
 *
 * 证据等级：fake transport / MemoryPackStorage + fake WebGL2Context（等级 1）。
 * 不涉及真实网络、浏览器、定时器、真机或平台内存 API；内存数字来自注入适配器上报的
 * `measured` 字节与 manifest `estimatedBytes`（估算），不等同真机内存实测。
 */

import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { AssetManager } from '../../packages/assets/src/index';
import type {
  AssetDecodeContext,
  AssetDecoder,
  AssetLoader,
  AssetManagerOptions,
  AssetUploader,
  DecodedPayload,
  AssetId,
  MemoryBudgetInput,
  RetryOptions,
} from '../../packages/assets/src/index';
import {
  WebGL2GraphicsDevice,
} from '../../packages/graphics/src/index';
import type { TextureHandle } from '../../packages/graphics/src/index';
import type {
  PackManifest,
  PackResult,
  ServiceError,
  ServiceResult,
  ServiceProgress,
} from '../../packages/platform-services/src/index';
import {
  MemoryPackStorage,
  RemoteAssetClient,
  defaultPackFileUrl,
  defaultPackManifestUrl,
  packInstalledPrefix,
  utf8Decode,
  utf8Encode,
} from '../../packages/remote-assets/src/index';
import { compileAssets, validateCompiledOutput } from '../../tools/asset-compiler/lib';
import type {
  AssetCompilerSource,
  BuildMetadata,
  CompiledManifest,
  CompiledPackManifest,
  CompileAssetsResult,
} from '../../tools/asset-compiler/lib';
import { FakeWebGL2Context } from '../fixtures/webgl2-fake-context';
import { FakePackTransport } from '../remote-assets-helpers';

export const P2_ENGINE_VERSION = 'engine-test-1';
export const P2_ASSET_VERSION = 'assets-1';
export const P2_BASE_URL = 'https://cdn.example/game';
export const P2_PACK_BASE = 'base';
export const P2_PACK_EXTRA = 'extra';

export const P2_ASSET_IDS = {
  config: 'config/shared',
  hero: 'textures/hero',
  common: 'textures/common',
  theme: 'audio/theme',
} as const;

export const P2_SCENE_IDS = {
  'scene-0': [P2_ASSET_IDS.hero, P2_ASSET_IDS.common],
  'scene-1': [P2_ASSET_IDS.theme, P2_ASSET_IDS.common],
} as const;

/** 测试用显式小预算（字节）；默认 128 MiB 对 tiny fixture 无区分度。 */
export const P2_MEMORY_BUDGET: MemoryBudgetInput = {
  total: 1024,
  textures: 512,
  audio: 256,
  geometry: 128,
  wasm: 64,
  cache: 512,
};

export interface P2SourceFixture {
  readonly assetId: AssetId;
  readonly type: string;
  readonly sourcePath: string;
  readonly runtimePath: string;
  readonly packId: string;
  readonly dependencies?: readonly AssetId[];
  readonly estimatedBytes: Readonly<{ download?: number; decode?: number; gpu?: number }>;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly bytes: Uint8Array;
}

export const P2_SHARED_JSON_TEXT = '{"shared":true}\n';
export const P2_HERO_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66,
  0x77, 0x88,
]);
export const P2_COMMON_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff,
  0x01, 0x02,
]);
export const P2_AUDIO_TEXT = 'OggS-fake-audio-001';

export const P2_SOURCE_FIXTURES: readonly P2SourceFixture[] = [
  {
    assetId: P2_ASSET_IDS.config,
    type: 'json',
    sourcePath: 'assets/config/shared.json',
    runtimePath: 'config/shared.json',
    packId: P2_PACK_BASE,
    // 估算 deliberately 与实测不同：manifest 估算 decode=16，实际 decoder 上报 16。
    estimatedBytes: { decode: 16 },
    metadata: { role: 'shared-config' },
    bytes: utf8Encode(P2_SHARED_JSON_TEXT),
  },
  {
    assetId: P2_ASSET_IDS.hero,
    type: 'texture',
    sourcePath: 'assets/textures/hero.png',
    runtimePath: 'textures/hero.png',
    packId: P2_PACK_BASE,
    dependencies: [P2_ASSET_IDS.config],
    // manifest 估算 decode=32 / gpu=64；实际 decoder/uploader 上报 measured decode=16 / gpu=16。
    estimatedBytes: { decode: 32, gpu: 64 },
    metadata: { role: 'scene-0-exclusive' },
    bytes: P2_HERO_BYTES,
  },
  {
    assetId: P2_ASSET_IDS.theme,
    type: 'audio',
    sourcePath: 'assets/audio/theme.ogg',
    runtimePath: 'audio/theme.ogg',
    packId: P2_PACK_EXTRA,
    dependencies: [P2_ASSET_IDS.config],
    // 估算 decode=32；实际 decoder 上报 measured=19。
    estimatedBytes: { decode: 32 },
    metadata: { role: 'scene-1-exclusive' },
    bytes: utf8Encode(P2_AUDIO_TEXT),
  },
  {
    assetId: P2_ASSET_IDS.common,
    type: 'texture',
    sourcePath: 'assets/textures/common.png',
    runtimePath: 'textures/common.png',
    packId: P2_PACK_EXTRA,
    estimatedBytes: { decode: 16, gpu: 16 },
    metadata: { role: 'shared-texture' },
    bytes: P2_COMMON_BYTES,
  },
];

export interface CompiledAssetProject {
  readonly workDir: string;
  readonly rootDir: string;
  readonly sourcePath: string;
  readonly outDir: string;
  readonly sourceBytes: Readonly<Record<AssetId, Uint8Array>>;
  readonly compiled: CompileAssetsResult;
  readonly manifest: CompiledManifest;
  readonly manifestText: string;
  readonly build: BuildMetadata;
  readonly packManifests: Readonly<Record<string, CompiledPackManifest>>;
  readonly packManifestTexts: Readonly<Record<string, string>>;
  readonly packFiles: Readonly<Record<string, Readonly<Record<string, Uint8Array>>>>;
  readonly packTotals: Readonly<Record<string, number>>;
}

function writeProjectFile(rootDir: string, relativePath: string, data: Uint8Array | string): void {
  const absolute = join(rootDir, ...relativePath.split('/'));
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, data);
}

/**
 * 在临时目录创建源资源 + source manifest，调用真实 `compileAssets`，返回编译产物与
 * 从磁盘读回的文件/清单（调用方负责清理 `workDir`）。
 */
export async function createCompiledAssetProject(): Promise<CompiledAssetProject> {
  const workDir = mkdtempSync(join(tmpdir(), 'vento-p2-assets-'));
  const rootDir = join(workDir, 'project');
  mkdirSync(rootDir, { recursive: true });
  const sourceBytes: Record<AssetId, Uint8Array> = {};
  for (const fixture of P2_SOURCE_FIXTURES) {
    writeProjectFile(rootDir, fixture.sourcePath, fixture.bytes);
    sourceBytes[fixture.assetId] = fixture.bytes.slice();
  }
  const source: AssetCompilerSource = {
    version: 1,
    engineVersion: P2_ENGINE_VERSION,
    assetVersion: P2_ASSET_VERSION,
    assets: P2_SOURCE_FIXTURES.map((fixture) => ({
      id: fixture.assetId,
      type: fixture.type,
      source: fixture.sourcePath,
      pack: fixture.packId,
      runtimePath: fixture.runtimePath,
      ...(fixture.dependencies === undefined ? {} : { dependencies: fixture.dependencies }),
      estimatedBytes: fixture.estimatedBytes,
      ...(fixture.metadata === undefined ? {} : { metadata: fixture.metadata }),
    })),
    packs: [
      { id: P2_PACK_BASE, assets: [P2_ASSET_IDS.config, P2_ASSET_IDS.hero] },
      { id: P2_PACK_EXTRA, assets: [P2_ASSET_IDS.theme, P2_ASSET_IDS.common] },
    ],
  };
  const sourcePath = join(rootDir, 'assets.source.json');
  writeFileSync(sourcePath, `${JSON.stringify(source, null, 2)}\n`, 'utf8');
  const outDir = join(workDir, 'out');
  const compiled = await compileAssets({ sourcePath, outDir });
  const manifestText = readFileSync(compiled.manifestPath, 'utf8');
  const manifest = JSON.parse(manifestText) as CompiledManifest;
  const validation = validateCompiledOutput(outDir);
  if (!validation.ok) {
    throw new Error(
      `compiled output failed validation: ${validation.errors.map((e) => e.code).join(', ')}`,
    );
  }
  const packManifests: Record<string, CompiledPackManifest> = {};
  const packManifestTexts: Record<string, string> = {};
  const packFiles: Record<string, Record<string, Uint8Array>> = {};
  const packTotals: Record<string, number> = {};
  for (const pack of compiled.packs) {
    const manifestPath = join(outDir, 'packs', pack.packId, 'manifest.json');
    const text = readFileSync(manifestPath, 'utf8');
    const parsed = JSON.parse(text) as CompiledPackManifest;
    packManifests[pack.packId] = parsed;
    packManifestTexts[pack.packId] = text;
    const files: Record<string, Uint8Array> = {};
    let total = 0;
    for (const entry of parsed.files) {
      const bytes = new Uint8Array(
        readFileSync(join(outDir, 'packs', pack.packId, ...entry.path.split('/'))),
      );
      files[entry.path] = bytes;
      total += entry.sizeBytes;
    }
    packFiles[pack.packId] = files;
    packTotals[pack.packId] = total;
  }
  return {
    workDir,
    rootDir,
    sourcePath,
    outDir,
    sourceBytes,
    compiled,
    manifest,
    manifestText,
    build: compiled.manifest.build,
    packManifests,
    packManifestTexts,
    packFiles,
    packTotals,
  };
}

export function sha256Of(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

export function toPackManifest(compiled: CompiledPackManifest): PackManifest {
  return {
    packId: compiled.packId,
    engineVersion: compiled.engineVersion,
    assetVersion: compiled.assetVersion,
    files: compiled.files.map((file) => ({
      path: file.path,
      sizeBytes: file.sizeBytes,
      checksum: file.checksum,
    })),
  };
}

export interface RegisterCompiledPackOptions {
  readonly baseUrl?: string;
  readonly packIds?: readonly string[];
  readonly manifestTextOverrides?: Readonly<Record<string, string>>;
  readonly fileByteOverrides?: Readonly<Record<string, Readonly<Record<string, Uint8Array>>>>;
}

/** 把编译产物按默认 URL 约定（`packs/<packId>/manifest.json` + `packs/<packId>/<path>`）注册到 fake transport。 */
export function registerCompiledPacks(
  transport: FakePackTransport,
  project: CompiledAssetProject,
  options: RegisterCompiledPackOptions = {},
): void {
  const baseUrl = options.baseUrl ?? P2_BASE_URL;
  const packIds = options.packIds ?? [P2_PACK_BASE, P2_PACK_EXTRA];
  for (const packId of packIds) {
    const manifestText =
      options.manifestTextOverrides?.[packId] ?? project.packManifestTexts[packId];
    if (manifestText === undefined) throw new Error(`missing compiled manifest for pack ${packId}`);
    transport.setBody(defaultPackManifestUrl(baseUrl, packId), utf8Encode(manifestText));
    const files = project.packFiles[packId];
    if (files === undefined) throw new Error(`missing compiled files for pack ${packId}`);
    for (const [path, data] of Object.entries(files)) {
      const override = options.fileByteOverrides?.[packId]?.[path];
      transport.setBody(defaultPackFileUrl(baseUrl, packId, path), override ?? data);
    }
  }
}

export interface PackClientOptions {
  readonly storage?: MemoryPackStorage;
  readonly transport?: FakePackTransport;
  readonly baseUrl?: string;
  readonly storageBudgetBytes?: number;
  readonly rangeChunkBytes?: number;
  readonly packs?: readonly string[];
}

export interface PackClientBundle {
  readonly transport: FakePackTransport;
  readonly storage: MemoryPackStorage;
  readonly client: RemoteAssetClient;
  readonly baseUrl: string;
}

export function createCompiledPackClient(
  project: CompiledAssetProject,
  options: PackClientOptions = {},
): PackClientBundle {
  const transport = options.transport ?? new FakePackTransport({ supportsRange: true });
  const storage = options.storage ?? new MemoryPackStorage();
  const baseUrl = options.baseUrl ?? P2_BASE_URL;
  registerCompiledPacks(transport, project, {
    baseUrl,
    ...(options.packs === undefined ? {} : { packIds: options.packs }),
  });
  const client = new RemoteAssetClient({
    transport,
    storage,
    engineVersion: P2_ENGINE_VERSION,
    assetVersion: P2_ASSET_VERSION,
    baseUrl,
    ...(options.storageBudgetBytes === undefined
      ? {}
      : { storageBudgetBytes: options.storageBudgetBytes }),
    ...(options.rangeChunkBytes === undefined ? {} : { rangeChunkBytes: options.rangeChunkBytes }),
  });
  return { transport, storage, client, baseUrl };
}

export function expectOk<T>(result: ServiceResult<T>): T {
  if (!result.ok) {
    throw new Error(`Expected ok, got ${result.error.code}: ${result.error.message}`);
  }
  return result.value;
}

export function expectError<T>(result: ServiceResult<T>): ServiceError {
  if (result.ok) throw new Error('Expected error result, got ok');
  return result.error;
}

export function collectProgress(): {
  readonly events: ServiceProgress[];
  readonly onProgress: (progress: ServiceProgress) => void;
} {
  const events: ServiceProgress[] = [];
  return {
    events,
    onProgress: (progress) => {
      events.push({ loaded: progress.loaded, total: progress.total });
    },
  };
}

export interface InstalledPacksBundle extends PackClientBundle {
  readonly results: Readonly<Record<string, PackResult>>;
  readonly progress: Readonly<Record<string, ServiceProgress[]>>;
}

export async function installCompiledPacks(
  project: CompiledAssetProject,
  options: PackClientOptions = {},
): Promise<InstalledPacksBundle> {
  const bundle = createCompiledPackClient(project, options);
  const packIds = options.packs ?? [P2_PACK_BASE, P2_PACK_EXTRA];
  const results: Record<string, PackResult> = {};
  const progress: Record<string, ServiceProgress[]> = {};
  for (const packId of packIds) {
    const tracker = collectProgress();
    const result = await bundle.client.fetchPack(packId, { onProgress: tracker.onProgress });
    if (!result.ok) {
      throw new Error(`install pack ${packId} failed: ${result.error.code}: ${result.error.message}`);
    }
    results[packId] = result.value;
    progress[packId] = tracker.events;
  }
  return { ...bundle, results, progress };
}

// ---------------------------------------------------------------------------
// AssetManager 适配器（pack 存储 → 解码 → 真实 WebGL2GraphicsDevice(fake GL)）
// ---------------------------------------------------------------------------

export interface AssetIoRecorder {
  readonly loadCalls: string[];
  readonly loadedById: Map<string, Uint8Array[]>;
  readonly decodeCalls: string[];
  readonly uploadCalls: string[];
  readonly releaseCalls: string[];
  readonly textureHandles: Map<string, TextureHandle>;
  readonly destroyedHandles: Set<TextureHandle>;
}

export function createAssetIoRecorder(): AssetIoRecorder {
  return {
    loadCalls: [],
    loadedById: new Map<string, Uint8Array[]>(),
    decodeCalls: [],
    uploadCalls: [],
    releaseCalls: [],
    textureHandles: new Map<string, TextureHandle>(),
    destroyedHandles: new Set<TextureHandle>(),
  };
}

/** 基于已安装 `MemoryPackStorage` 与编译 `build.assets[id]` 定位 `packs/<pack>/<path>` 的加载器。 */
export function createPackLoader(
  project: CompiledAssetProject,
  storage: MemoryPackStorage,
  recorder: AssetIoRecorder,
): AssetLoader {
  return {
    async load(id: AssetId) {
      const buildEntry = project.build.assets[id];
      if (buildEntry === undefined) {
        throw new Error(`asset "${id}" has no build entry in compiled manifest`);
      }
      const storagePath = `${packInstalledPrefix(buildEntry.pack)}${buildEntry.path}`;
      const data = await storage.read(storagePath);
      if (data === null) {
        throw new Error(`installed pack file missing: ${storagePath}`);
      }
      recorder.loadCalls.push(id);
      const history = recorder.loadedById.get(id) ?? [];
      history.push(data.slice());
      recorder.loadedById.set(id, history);
      return { data, bytes: data.length };
    },
  };
}

export interface DecodedTextureValue {
  readonly kind: 'texture';
  readonly width: number;
  readonly height: number;
  readonly format: 'RGBA8';
  readonly pixels: Uint8Array;
}

export interface DecodedJsonValue {
  readonly kind: 'json';
  readonly text: string;
  readonly parsed: unknown;
}

export interface DecodedAudioValue {
  readonly kind: 'audio';
  readonly byteLength: number;
}

export type P2DecodedValue = DecodedTextureValue | DecodedJsonValue | DecodedAudioValue;

function isDecodedTexture(value: unknown): value is DecodedTextureValue {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as { readonly kind?: unknown; readonly pixels?: unknown };
  return candidate.kind === 'texture' && candidate.pixels instanceof Uint8Array;
}

export function createPackDecoder(recorder: AssetIoRecorder): AssetDecoder {
  return {
    async decode(id: AssetId, data: unknown, context: AssetDecodeContext): Promise<DecodedPayload> {
      if (!(data instanceof Uint8Array)) {
        throw new Error(`decoder expected Uint8Array for "${id}"`);
      }
      recorder.decodeCalls.push(id);
      const type = context.definition.type;
      if (type === 'texture') {
        const pixels = new Uint8Array(16);
        for (let i = 0; i < pixels.length; i += 1) {
          pixels[i] = data.length === 0 ? 0 : (data[i % data.length] ?? 0);
        }
        const value: DecodedTextureValue = {
          kind: 'texture',
          width: 2,
          height: 2,
          format: 'RGBA8',
          pixels,
        };
        return { value, bytes: pixels.length };
      }
      if (type === 'json') {
        const text = utf8Decode(data);
        const value: DecodedJsonValue = { kind: 'json', text, parsed: JSON.parse(text) as unknown };
        return { value, bytes: data.length };
      }
      if (type === 'audio') {
        const value: DecodedAudioValue = { kind: 'audio', byteLength: data.length };
        return { value, bytes: data.length };
      }
      return { value: { kind: 'binary', byteLength: data.length }, bytes: data.length };
    },
  };
}

export interface GlTextureResource {
  readonly kind: 'gl-texture';
  readonly assetId: string;
  readonly handle: TextureHandle;
}

export function isGlTextureResource(value: unknown): value is GlTextureResource {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as { readonly kind?: unknown; readonly handle?: unknown };
  return candidate.kind === 'gl-texture' && typeof candidate.handle === 'number';
}

/** 从解码 payload 用真实 `WebGL2GraphicsDevice` 创建并写入纹理；失败时自行销毁半成品。 */
export function uploadTextureToDevice(
  device: WebGL2GraphicsDevice,
  assetId: string,
  decoded: DecodedPayload,
): { readonly handle: TextureHandle; readonly measuredBytes: number } {
  if (!isDecodedTexture(decoded.value)) {
    throw new Error(`decoded payload for "${assetId}" is not a texture`);
  }
  const { width, height, pixels } = decoded.value;
  if (pixels.length < width * height * 4) {
    throw new Error(`texture payload for "${assetId}" is too small`);
  }
  const handle = device.createTexture({ label: assetId, width, height, format: 'RGBA8' });
  try {
    device.writeTexture(handle, pixels);
  } catch (error) {
    device.destroy(handle);
    throw error;
  }
  return { handle, measuredBytes: width * height * 4 };
}

export function createDeviceUploader(
  device: WebGL2GraphicsDevice,
  recorder: AssetIoRecorder,
): AssetUploader {
  return {
    async upload(id, decoded, context) {
      recorder.uploadCalls.push(id);
      if (context.definition.type !== 'texture') return {};
      const { handle, measuredBytes } = uploadTextureToDevice(device, id, decoded);
      recorder.textureHandles.set(id, handle);
      const resource: GlTextureResource = { kind: 'gl-texture', assetId: id, handle };
      return {
        resource,
        measuredBytes,
        gpuResourceType: 'texture',
        label: id,
      };
    },
    release(id, resource) {
      recorder.releaseCalls.push(id);
      if (!isGlTextureResource(resource)) return;
      if (recorder.destroyedHandles.has(resource.handle)) return;
      recorder.destroyedHandles.add(resource.handle);
      device.destroy(resource.handle);
    },
  };
}

export interface AssetTestEnvOptions {
  readonly gl?: FakeWebGL2Context;
  readonly budget?: MemoryBudgetInput;
  readonly lru?: { readonly maxEntries?: number; readonly maxIdleBytes?: number };
  readonly retry?: RetryOptions;
  readonly maxConcurrentLoads?: number;
  readonly clock?: () => number;
}

export interface AssetTestEnv {
  readonly gl: FakeWebGL2Context;
  readonly device: WebGL2GraphicsDevice;
  readonly recorder: AssetIoRecorder;
  readonly manager: AssetManager;
}

export function createAssetTestEnv(
  project: CompiledAssetProject,
  storage: MemoryPackStorage,
  options: AssetTestEnvOptions = {},
): AssetTestEnv {
  const gl = options.gl ?? new FakeWebGL2Context();
  const device = new WebGL2GraphicsDevice(gl);
  const recorder = createAssetIoRecorder();
  let tick = 0;
  const managerOptions: AssetManagerOptions = {
    manifest: project.manifest,
    loader: createPackLoader(project, storage, recorder),
    decoder: createPackDecoder(recorder),
    uploader: createDeviceUploader(device, recorder),
    clock: options.clock ?? (() => {
      tick += 1;
      return tick;
    }),
    ...(options.budget === undefined ? {} : { budget: options.budget }),
    ...(options.lru === undefined ? {} : { lru: options.lru }),
    ...(options.retry === undefined ? {} : { retry: options.retry }),
    ...(options.maxConcurrentLoads === undefined
      ? {}
      : { maxConcurrentLoads: options.maxConcurrentLoads }),
  };
  const manager = new AssetManager(managerOptions);
  return { gl, device, recorder, manager };
}

export function liveGlCount(gl: FakeWebGL2Context, kind: 'texture' | 'buffer'): number {
  let live = 0;
  for (const record of gl.createdHandles) {
    if (record.kind !== kind) continue;
    if (!gl.isHandleDeleted(record.handle)) live += 1;
  }
  return live;
}

export function createdGlCount(gl: FakeWebGL2Context, kind: 'texture' | 'buffer'): number {
  return gl.createdHandles.filter((record) => record.kind === kind).length;
}

export function deletedGlCount(gl: FakeWebGL2Context, kind: 'texture' | 'buffer'): number {
  return gl.deletedHandles.filter((record) => record.kind === kind).length;
}

export async function waitFor(predicate: () => boolean, maxTicks = 500): Promise<void> {
  for (let i = 0; i < maxTicks; i += 1) {
    if (predicate()) return;
    await Promise.resolve();
  }
  throw new Error('waitFor: condition was not met');
}

export async function settle(times = 12): Promise<void> {
  for (let i = 0; i < times; i += 1) await Promise.resolve();
}
