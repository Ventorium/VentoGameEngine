/**
 * P2 验收集成测试切片：asset-compiler → remote-assets（安装/回滚/版本回退/预算/续传）→
 * `@ventogame/assets` AssetManager（加载/Scope 切换/GPU 上传/释放/泄漏检测）端到端验收。
 *
 * 证据等级：**等级 1**（fake pack transport + `MemoryPackStorage` + fake WebGL2Context /
 * 真实 `WebGL2GraphicsDevice` 资源生命周期代码路径）。不涉及真实网络、浏览器、定时器、
 * 真机或平台内存 API；所有内存/字节数字来自注入适配器上报的 `measured` 字节与 manifest
 * `estimatedBytes`（估算），不当作真机/平台实测。
 *
 * 覆盖场景：
 * A. 编译产物 → 远程取包 → AssetManager 加载/预加载/Scope 切换/显式释放/泄漏清单；
 *    30 轮反复场景切换的稳定基线（共享不重载/不提前释放、无持续增长）与取消/上传失败清理。
 * B. 校验失败回滚、版本不匹配回退本地、Storage Budget 拒绝/驱逐、断点续传与校验失败清理、
 *    不支持 resume 的整文件重下、同包并发去重与不同包并发排队。
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { rmSync } from 'node:fs';

import { EngineError } from '../packages/core/src/index';
import {
  AssetManager,
  createCancellationController,
  isAssetCancelledError,
  normalizeAssetManifest,
} from '../packages/assets/src/index';
import type { AssetGroup, AssetUploader } from '../packages/assets/src/index';
import { WebGL2GraphicsDevice } from '../packages/graphics/src/index';
import {
  MemoryPackStorage,
  RemoteAssetClient,
  defaultPackFileUrl,
  defaultPackManifestUrl,
  formatSha256Checksum,
  packIncomingPrefix,
  packInstalledPrefix,
  serializePackManifest,
  utf8Decode,
  utf8Encode,
} from '../packages/remote-assets/src/index';
import {
  createPackFixture,
  registerPack,
} from './remote-assets-helpers';
import { FakePackTransport } from './remote-assets-helpers';
import { FakeWebGL2Context } from './fixtures/webgl2-fake-context';
import {
  P2_ASSET_IDS,
  P2_ASSET_VERSION,
  P2_AUDIO_TEXT,
  P2_BASE_URL,
  P2_COMMON_BYTES,
  P2_ENGINE_VERSION,
  P2_HERO_BYTES,
  P2_MEMORY_BUDGET,
  P2_PACK_BASE,
  P2_PACK_EXTRA,
  P2_SCENE_IDS,
  P2_SHARED_JSON_TEXT,
  P2_SOURCE_FIXTURES,
  collectProgress,
  createAssetIoRecorder,
  createAssetTestEnv,
  createCompiledAssetProject,
  createCompiledPackClient,
  createDeviceUploader,
  createPackDecoder,
  createPackLoader,
  createdGlCount,
  deletedGlCount,
  expectError,
  expectOk,
  installCompiledPacks,
  liveGlCount,
  registerCompiledPacks,
  settle,
  sha256Of,
  toPackManifest,
  uploadTextureToDevice,
  waitFor,
} from './helpers/p2-asset-helpers';
import type {
  CompiledAssetProject,
  GlTextureResource,
} from './helpers/p2-asset-helpers';

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

let project: CompiledAssetProject;

beforeAll(async () => {
  project = await createCompiledAssetProject();
  tempDirs.push(project.workDir);
});

function countBy(items: readonly string[]): Record<string, number> {
  const result: Record<string, number> = {};
  for (const item of items) result[item] = (result[item] ?? 0) + 1;
  return result;
}

function mutationOperations(storage: MemoryPackStorage) {
  return storage.operations.filter(
    (op) =>
      op.operation === 'write' ||
      op.operation === 'append' ||
      op.operation === 'removePrefix' ||
      op.operation === 'renamePrefix',
  );
}

async function expectV1PackLoadable(
  storage: MemoryPackStorage,
  expectedHeroBytes: Uint8Array,
): Promise<void> {
  const env = createAssetTestEnv(project, storage, { budget: P2_MEMORY_BUDGET });
  await env.manager.load(P2_ASSET_IDS.hero, { scope: 'verify-v1' });
  expect(env.recorder.loadedById.get(P2_ASSET_IDS.hero)?.[0]).toEqual(expectedHeroBytes);
  expect(env.recorder.loadedById.get(P2_ASSET_IDS.config)?.[0]).toEqual(
    utf8Encode(P2_SHARED_JSON_TEXT),
  );
  env.manager.releaseScope('verify-v1');
  env.manager.setPressure('critical');
  expect(env.manager.getUnreleasedHandles()).toEqual([]);
  expect(env.manager.getGpuLeaks()).toEqual([]);
  expect(liveGlCount(env.gl, 'texture')).toBe(0);
}

describe('A. asset-compiler → remote-assets → AssetManager 端到端', () => {
  test('A1 编译产物：manifest / 2 packs / checksums / DAG 共享依赖 / estimatedBytes 可被规范化', () => {
    expect(project.compiled.fileCount).toBe(4);
    expect(project.compiled.packs).toEqual([
      { packId: P2_PACK_BASE, manifest: 'packs/base/manifest.json', files: 2, totalBytes: 32 },
      { packId: P2_PACK_EXTRA, manifest: 'packs/extra/manifest.json', files: 2, totalBytes: 35 },
    ]);
    expect(project.compiled.shaderVariants).toBeUndefined();

    // 磁盘 manifest.json 与编译返回值一致，且包含 build 元数据。
    expect(project.manifest).toEqual(project.compiled.manifest);
    expect(project.manifest.version).toBe(1);
    expect(project.manifest.build.engineVersion).toBe(P2_ENGINE_VERSION);
    expect(project.manifest.build.assetVersion).toBe(P2_ASSET_VERSION);
    expect(project.manifest.build.checksumAlgorithm).toBe('sha256');
    expect(project.manifest.build.packs).toEqual(project.compiled.packs);

    // 完整 compiled manifest（含额外 build 顶层字段）可直接被 normalizeAssetManifest 接受。
    const normalized = normalizeAssetManifest(project.manifest);
    expect(normalized.version).toBe(1);
    expect(Object.keys(normalized.assets).sort()).toEqual([
      P2_ASSET_IDS.config,
      P2_ASSET_IDS.hero,
      P2_ASSET_IDS.theme,
      P2_ASSET_IDS.common,
    ].sort());
    expect(normalized.assets[P2_ASSET_IDS.hero]?.dependencies).toEqual([P2_ASSET_IDS.config]);
    expect(normalized.assets[P2_ASSET_IDS.theme]?.dependencies).toEqual([P2_ASSET_IDS.config]);
    expect(normalized.assets[P2_ASSET_IDS.common]?.dependencies).toEqual([]);
    expect(normalized.assets[P2_ASSET_IDS.hero]?.category).toBe('textures');
    expect(normalized.assets[P2_ASSET_IDS.common]?.category).toBe('textures');
    expect(normalized.assets[P2_ASSET_IDS.theme]?.category).toBe('audio');
    expect(normalized.assets[P2_ASSET_IDS.config]?.category).toBe('cache');
    expect(normalized.assets[P2_ASSET_IDS.hero]?.estimatedBytes).toEqual({
      download: 16,
      decode: 32,
      gpu: 64,
    });
    expect(normalized.assets[P2_ASSET_IDS.config]?.estimatedBytes).toEqual({
      download: 16,
      decode: 16,
    });
    expect(normalized.assets[P2_ASSET_IDS.theme]?.estimatedBytes).toEqual({
      download: P2_AUDIO_TEXT.length,
      decode: 32,
    });

    // 已知源字节 + 每包 manifest 文件条目排序/大小/checksum 与真实文件逐字节一致。
    const expectedPaths: Record<string, readonly string[]> = {
      [P2_PACK_BASE]: ['config/shared.json', 'textures/hero.png'],
      [P2_PACK_EXTRA]: ['audio/theme.ogg', 'textures/common.png'],
    };
    const expectedTotals: Record<string, number> = {
      [P2_PACK_BASE]: P2_SHARED_JSON_TEXT.length + P2_HERO_BYTES.length,
      [P2_PACK_EXTRA]: P2_AUDIO_TEXT.length + P2_COMMON_BYTES.length,
    };
    for (const fixture of P2_SOURCE_FIXTURES) {
      expect(project.sourceBytes[fixture.assetId]).toEqual(fixture.bytes);
      const buildEntry = project.build.assets[fixture.assetId];
      expect(buildEntry).toBeDefined();
      if (buildEntry === undefined) throw new Error('missing build asset');
      expect(buildEntry.pack).toBe(fixture.packId);
      expect(buildEntry.path).toBe(fixture.runtimePath);
      expect(buildEntry.sizeBytes).toBe(fixture.bytes.length);
      expect(buildEntry.checksum).toBe(`sha256:${sha256Of(fixture.bytes)}`);
      expect(buildEntry.sourcePath).toBe(fixture.sourcePath);
    }
    for (const [packId, paths] of Object.entries(expectedPaths)) {
      const packManifest = project.packManifests[packId];
      expect(packManifest).toBeDefined();
      if (packManifest === undefined) throw new Error('missing pack manifest');
      expect(packManifest.packId).toBe(packId);
      expect(packManifest.engineVersion).toBe(P2_ENGINE_VERSION);
      expect(packManifest.assetVersion).toBe(P2_ASSET_VERSION);
      expect(packManifest.checksumAlgorithm).toBe('sha256');
      expect(packManifest.files.map((file) => file.path)).toEqual([...paths]);
      expect(project.packTotals[packId]).toBe(expectedTotals[packId]);
      for (const entry of packManifest.files) {
        const fileBytes = project.packFiles[packId]?.[entry.path];
        expect(fileBytes).toBeDefined();
        if (fileBytes === undefined) throw new Error('missing pack file');
        expect(fileBytes.length).toBe(entry.sizeBytes);
        expect(entry.checksum).toBe(`sha256:${sha256Of(fileBytes)}`);
        expect(entry.checksum).toBe(project.build.assets[entry.assetId]!.checksum);
        const fixture = P2_SOURCE_FIXTURES.find((item) => item.assetId === entry.assetId);
        expect(fixture).toBeDefined();
        if (fixture === undefined) throw new Error('missing source fixture');
        expect(fileBytes).toEqual(fixture.bytes);
      }
    }
  });

  test('A2 远程取包：Range 分块/进度/校验和/逐字节落盘/预算/已存在不重复请求', async () => {
    const bundle = createCompiledPackClient(project, {
      rangeChunkBytes: 8,
      storageBudgetBytes: 1024,
    });
    const { transport, storage, client } = bundle;
    const baseManifest = toPackManifest(project.packManifests[P2_PACK_BASE]!);
    const extraManifest = toPackManifest(project.packManifests[P2_PACK_EXTRA]!);

    const baseTracker = collectProgress();
    const baseResult = expectOk(
      await client.fetchPack(P2_PACK_BASE, { onProgress: baseTracker.onProgress }),
    );
    expect(baseResult.status).toBe('ready');
    expect(baseResult.source).toBe('downloaded');
    expect(baseResult.manifest).toEqual(baseManifest);
    expect(baseResult.manifest.files.map((file) => file.checksum)).toEqual(
      project.packManifests[P2_PACK_BASE]!.files.map((file) => file.checksum),
    );
    expect(baseTracker.events).toEqual([
      { loaded: 8, total: 32 },
      { loaded: 16, total: 32 },
      { loaded: 24, total: 32 },
      { loaded: 32, total: 32 },
    ]);

    const extraTracker = collectProgress();
    const extraResult = expectOk(
      await client.fetchPack(P2_PACK_EXTRA, { onProgress: extraTracker.onProgress }),
    );
    expect(extraResult.source).toBe('downloaded');
    expect(extraResult.manifest).toEqual(extraManifest);
    expect(extraTracker.events).toEqual([
      { loaded: 8, total: 35 },
      { loaded: 16, total: 35 },
      { loaded: 19, total: 35 },
      { loaded: 27, total: 35 },
      { loaded: 35, total: 35 },
    ]);

    // Range 请求区间与 Range 头。
    const baseConfigUrl = defaultPackFileUrl(P2_BASE_URL, P2_PACK_BASE, 'config/shared.json');
    const baseHeroUrl = defaultPackFileUrl(P2_BASE_URL, P2_PACK_BASE, 'textures/hero.png');
    const extraThemeUrl = defaultPackFileUrl(P2_BASE_URL, P2_PACK_EXTRA, 'audio/theme.ogg');
    const extraCommonUrl = defaultPackFileUrl(P2_BASE_URL, P2_PACK_EXTRA, 'textures/common.png');
    expect(transport.requests.filter((r) => r.url === baseConfigUrl).map((r) => r.range)).toEqual([
      { start: 0, end: 7 },
      { start: 8, end: 15 },
    ]);
    expect(transport.requests.filter((r) => r.url === baseHeroUrl).map((r) => r.range)).toEqual([
      { start: 0, end: 7 },
      { start: 8, end: 15 },
    ]);
    expect(transport.requests.filter((r) => r.url === baseHeroUrl).map((r) => r.rangeHeader)).toEqual([
      'bytes=0-7',
      'bytes=8-15',
    ]);
    expect(transport.requests.filter((r) => r.url === extraThemeUrl).map((r) => r.range)).toEqual([
      { start: 0, end: 7 },
      { start: 8, end: 15 },
      { start: 16, end: 18 },
    ]);
    expect(transport.requests.filter((r) => r.url === extraCommonUrl).map((r) => r.range)).toEqual([
      { start: 0, end: 7 },
      { start: 8, end: 15 },
    ]);
    expect(transport.countRequests(defaultPackManifestUrl(P2_BASE_URL, P2_PACK_BASE))).toBe(1);
    expect(transport.countRequests(defaultPackManifestUrl(P2_BASE_URL, P2_PACK_EXTRA))).toBe(1);

    // 落盘逐字节相等 + manifest 持久化 + 无 .incoming / 无额外文件。
    expect(await storage.list(packIncomingPrefix(P2_PACK_BASE))).toEqual([]);
    expect(await storage.list(packIncomingPrefix(P2_PACK_EXTRA))).toEqual([]);
    expect(await storage.list(packInstalledPrefix(P2_PACK_BASE))).toEqual([
      'packs/base/config/shared.json',
      'packs/base/manifest.json',
      'packs/base/textures/hero.png',
    ]);
    expect(await storage.list(packInstalledPrefix(P2_PACK_EXTRA))).toEqual([
      'packs/extra/audio/theme.ogg',
      'packs/extra/manifest.json',
      'packs/extra/textures/common.png',
    ]);
    for (const [packId, files] of Object.entries(project.packFiles)) {
      for (const [path, bytes] of Object.entries(files)) {
        expect(await storage.read(`packs/${packId}/${path}`)).toEqual(bytes);
      }
    }
    const storedBaseManifest = await storage.read('packs/base/manifest.json');
    expect(storedBaseManifest).not.toBeNull();
    expect(JSON.parse(utf8Decode(storedBaseManifest ?? new Uint8Array()))).toEqual(baseManifest);

    // hasPack 完整校验 + budget.usedBytes 仅含包载荷（不含 manifest.json）。
    expect(expectOk(await client.hasPack(P2_PACK_BASE))).toEqual({
      present: true,
      manifest: baseManifest,
    });
    expect(expectOk(await client.hasPack(P2_PACK_EXTRA))).toEqual({
      present: true,
      manifest: extraManifest,
    });
    const manifestBytesOnDisk =
      utf8Encode(serializePackManifest(baseManifest)).length +
      utf8Encode(serializePackManifest(extraManifest)).length;
    expect(client.budget).toEqual({
      totalBytes: 1024,
      usedBytes: project.packTotals[P2_PACK_BASE]! + project.packTotals[P2_PACK_EXTRA]!,
    });
    expect(client.budget.usedBytes).toBe(67);
    expect(storage.usedBytes).toBe(67 + manifestBytesOnDisk);

    // 再次 fetchPack：already-present，仅拉取 manifest 做比较，不下载/不触发进度/不改存储。
    transport.clearRequests();
    const snapshotBefore = storage.snapshot();
    const secondTracker = collectProgress();
    const second = expectOk(
      await client.fetchPack(P2_PACK_BASE, { onProgress: secondTracker.onProgress }),
    );
    expect(second).toEqual({
      status: 'ready',
      manifest: baseManifest,
      source: 'already-present',
    });
    expect(transport.requests.map((request) => request.url)).toEqual([
      defaultPackManifestUrl(P2_BASE_URL, P2_PACK_BASE),
    ]);
    expect(secondTracker.events).toEqual([]);
    expect(storage.snapshot()).toEqual(snapshotBefore);
    expect(client.budget.usedBytes).toBe(67);
  });

  test('A3 AssetManager + WebGL2GraphicsDevice(fake GL)：加载/依赖/Scope/显式释放/泄漏清零', async () => {
    const installed = await installCompiledPacks(project, { storageBudgetBytes: 1024 });
    const env = createAssetTestEnv(project, installed.storage, { budget: P2_MEMORY_BUDGET });
    const { manager, recorder, gl } = env;

    const group = await manager.loadGroup('scene-a', P2_SCENE_IDS['scene-0']);
    expect(group.scope).toBe('scene-a');
    expect(group.ids).toEqual([P2_ASSET_IDS.hero, P2_ASSET_IDS.common]);
    expect(group.handles.map((handle) => handle.id)).toEqual([
      P2_ASSET_IDS.hero,
      P2_ASSET_IDS.common,
    ]);
    expect(group.handles.map((handle) => handle.state)).toEqual(['InUse', 'InUse']);
    expect(group.handles.map((handle) => handle.refCount)).toEqual([1, 1]);

    // 每个资源只加载/解码/上传一次（含共享依赖 config/shared）。
    expect(countBy(recorder.loadCalls)).toEqual({
      [P2_ASSET_IDS.hero]: 1,
      [P2_ASSET_IDS.config]: 1,
      [P2_ASSET_IDS.common]: 1,
    });
    expect(countBy(recorder.decodeCalls)).toEqual({
      [P2_ASSET_IDS.hero]: 1,
      [P2_ASSET_IDS.config]: 1,
      [P2_ASSET_IDS.common]: 1,
    });
    expect(countBy(recorder.uploadCalls)).toEqual({
      [P2_ASSET_IDS.hero]: 1,
      [P2_ASSET_IDS.config]: 1,
      [P2_ASSET_IDS.common]: 1,
    });
    expect([...recorder.textureHandles.keys()].sort()).toEqual([
      P2_ASSET_IDS.common,
      P2_ASSET_IDS.hero,
    ]);
    expect(recorder.loadedById.get(P2_ASSET_IDS.hero)?.[0]).toEqual(P2_HERO_BYTES);
    expect(recorder.loadedById.get(P2_ASSET_IDS.common)?.[0]).toEqual(P2_COMMON_BYTES);
    expect(recorder.loadedById.get(P2_ASSET_IDS.config)?.[0]).toEqual(
      utf8Encode(P2_SHARED_JSON_TEXT),
    );

    // 状态与引用计数：依赖 config/shared 由 hero 持有引用（InUse），无外部句柄。
    expect(manager.getState(P2_ASSET_IDS.hero)).toBe('InUse');
    expect(manager.getState(P2_ASSET_IDS.common)).toBe('InUse');
    expect(manager.getState(P2_ASSET_IDS.config)).toBe('InUse');
    expect(manager.getState(P2_ASSET_IDS.theme)).toBe('Unloaded');
    expect(manager.getRefCount(P2_ASSET_IDS.hero)).toBe(1);
    expect(manager.getRefCount(P2_ASSET_IDS.common)).toBe(1);
    expect(manager.getRefCount(P2_ASSET_IDS.config)).toBe(1);
    expect(manager.getUnreleasedHandles().map((info) => info.assetId).sort()).toEqual([
      P2_ASSET_IDS.common,
      P2_ASSET_IDS.hero,
    ]);

    // 真实 WebGL2GraphicsDevice(fake GL) 创建 2 个纹理，GPU 表自动登记。
    expect(createdGlCount(gl, 'texture')).toBe(2);
    expect(deletedGlCount(gl, 'texture')).toBe(0);
    expect(liveGlCount(gl, 'texture')).toBe(2);
    expect(liveGlCount(gl, 'buffer')).toBe(0);
    const gpuStats = manager.getGpuStats();
    expect(gpuStats.liveCount).toBe(2);
    expect(gpuStats.releasedCount).toBe(0);
    expect(gpuStats.total.count).toBe(2);
    expect(gpuStats.byType['texture']?.count).toBe(2);
    expect(gpuStats.byType['texture']?.bytes.total).toEqual({
      value: 32,
      source: 'measured',
      confidence: 'high',
    });
    expect(manager.getGpuLeaks()).toHaveLength(2);

    // 内存统计按实测（measured）上报：hero 16+16, common 16+16, config 16。
    const mem = manager.getMemoryStats();
    expect(mem.residentAssets).toBe(3);
    expect(mem.idleEntries).toBe(0);
    expect(mem.total.total).toEqual({ value: 80, source: 'measured', confidence: 'high' });
    expect(mem.categories.textures.total).toEqual({
      value: 64,
      source: 'measured',
      confidence: 'high',
    });
    expect(mem.categories.cache.total).toEqual({
      value: 16,
      source: 'measured',
      confidence: 'high',
    });
    expect(mem.categories.audio.total).toBeUndefined();
    expect(mem.stages.download.total).toEqual({ value: 48, source: 'measured', confidence: 'high' });
    expect(mem.stages.decode.total).toEqual({ value: 48, source: 'measured', confidence: 'high' });
    expect(mem.stages.gpu.total).toEqual({ value: 32, source: 'measured', confidence: 'high' });
    const heroInfo = manager.getAssetInfo(P2_ASSET_IDS.hero);
    expect(heroInfo.memory.download).toEqual({ value: 16, source: 'measured', confidence: 'high' });
    expect(heroInfo.memory.decode).toEqual({ value: 16, source: 'measured', confidence: 'high' });
    expect(heroInfo.memory.gpu).toEqual({ value: 16, source: 'measured', confidence: 'high' });
    expect(heroInfo.dependencies).toEqual([P2_ASSET_IDS.config]);

    // 第二次引用（load 同一资源）增加引用计数，不重复加载。
    const secondCommon = await manager.load(P2_ASSET_IDS.common, { scope: 'probe' });
    expect(secondCommon.refCount).toBe(2);
    expect(manager.getRefCount(P2_ASSET_IDS.common)).toBe(2);
    expect(countBy(recorder.loadCalls)[P2_ASSET_IDS.common] ?? 0).toBe(1);
    expect(manager.getUnreleasedHandles()).toHaveLength(3);
    secondCommon.release();
    expect(manager.getState(P2_ASSET_IDS.common)).toBe('InUse');
    expect(manager.getRefCount(P2_ASSET_IDS.common)).toBe(1);
    expect(manager.getUnreleasedHandles()).toHaveLength(2);

    // releaseScope：独占/共享句柄归零进入 Idle（不立即释放），依赖引用让 config 保持 InUse。
    expect(manager.releaseScope('scene-a')).toBe(2);
    expect(manager.releaseScope('scene-a')).toBe(0);
    expect(manager.getUnreleasedHandles()).toEqual([]);
    expect(manager.getState(P2_ASSET_IDS.hero)).toBe('Idle');
    expect(manager.getState(P2_ASSET_IDS.common)).toBe('Idle');
    expect(manager.getState(P2_ASSET_IDS.config)).toBe('InUse');
    expect(manager.getRefCount(P2_ASSET_IDS.hero)).toBe(0);
    expect(manager.getRefCount(P2_ASSET_IDS.common)).toBe(0);
    expect(manager.getRefCount(P2_ASSET_IDS.config)).toBe(1);
    expect(liveGlCount(gl, 'texture')).toBe(2);
    expect(recorder.releaseCalls).toEqual([]);
    const memIdle = manager.getMemoryStats();
    expect(memIdle.residentAssets).toBe(3);
    expect(memIdle.idleEntries).toBe(2);
    expect(memIdle.total.total?.value).toBe(80);
    expect(memIdle.categories.cache.total?.value).toBe(80);
    expect(memIdle.categories.textures.total).toBeUndefined();

    // 显式 evict(hero)：销毁其 GL 纹理、释放依赖引用（config -> Idle）。
    manager.evict(P2_ASSET_IDS.hero);
    expect(manager.getState(P2_ASSET_IDS.hero)).toBe('Released');
    expect(manager.getState(P2_ASSET_IDS.config)).toBe('Idle');
    expect(manager.getRefCount(P2_ASSET_IDS.config)).toBe(0);
    expect(manager.getState(P2_ASSET_IDS.common)).toBe('Idle');
    expect(liveGlCount(gl, 'texture')).toBe(1);
    expect(deletedGlCount(gl, 'texture')).toBe(1);
    expect(recorder.releaseCalls).toEqual([P2_ASSET_IDS.hero]);
    expect(manager.getGpuStats().liveCount).toBe(1);
    expect(manager.getGpuStats().releasedCount).toBe(1);
    expect(manager.getGpuLeaks()).toHaveLength(1);
    expect(manager.getMemoryStats().residentAssets).toBe(2);
    expect(manager.getMemoryStats().idleEntries).toBe(2);
    expect(manager.getMemoryStats().total.total?.value).toBe(48);

    // 压力 critical：清空全部 Idle（含级联依赖），显式销毁剩余 GL 纹理。
    manager.setPressure('critical');
    expect(manager.getPressure()).toBe('critical');
    for (const id of [P2_ASSET_IDS.config, P2_ASSET_IDS.hero, P2_ASSET_IDS.common]) {
      expect(manager.getState(id)).toBe('Released');
    }
    expect(manager.getState(P2_ASSET_IDS.theme)).toBe('Unloaded');
    expect(manager.getUnreleasedHandles()).toEqual([]);
    expect(manager.getGpuLeaks()).toEqual([]);
    expect(manager.getGpuStats().liveCount).toBe(0);
    expect(manager.getGpuStats().releasedCount).toBe(2);
    expect(manager.getGpuStats().total.count).toBe(0);
    expect(manager.getGpuStats().total.bytes.total).toBeUndefined();
    expect(liveGlCount(gl, 'texture')).toBe(0);
    expect(liveGlCount(gl, 'buffer')).toBe(0);
    expect(createdGlCount(gl, 'texture')).toBe(2);
    expect(deletedGlCount(gl, 'texture')).toBe(2);
    expect(countBy(recorder.releaseCalls)).toEqual({
      [P2_ASSET_IDS.hero]: 1,
      [P2_ASSET_IDS.common]: 1,
    });
    const finalMem = manager.getMemoryStats();
    expect(finalMem.residentAssets).toBe(0);
    expect(finalMem.idleEntries).toBe(0);
    expect(finalMem.total.total).toBeUndefined();
    expect(finalMem.total.unknown).toBe(0);
    expect(manager.getLoadStats()).toMatchObject({
      loadsStarted: 3,
      loadsSucceeded: 3,
      loadsFailed: 0,
      uploaderErrors: 0,
      evictions: 3,
    });
  });

  test('A4 反复切换场景 30 轮：共享不重载/不提前释放，基线稳定，无持续增长', async () => {
    const installed = await installCompiledPacks(project, { storageBudgetBytes: 1024 });
    const env = createAssetTestEnv(project, installed.storage, { budget: P2_MEMORY_BUDGET });
    const { manager, recorder, gl } = env;

    interface RoundStats {
      readonly round: number;
      readonly scene: 'scene-0' | 'scene-1';
      readonly residentAssets: number;
      readonly idleEntries: number;
      readonly totalBytes: number;
      readonly totalSource: 'measured' | 'estimated' | undefined;
      readonly gpuLive: number;
      readonly gpuLeaks: number;
      readonly liveTextures: number;
      readonly liveBuffers: number;
      readonly createdTextures: number;
      readonly deletedTextures: number;
      readonly unreleasedHandles: number;
      readonly loaderCalls: number;
      readonly uploaderReleases: number;
    }

    const rounds: RoundStats[] = [];
    let activeScope: string | undefined;
    let activeScene: 'scene-0' | 'scene-1' | undefined;
    const expectedExclusiveLoads: Record<string, number> = {
      [P2_ASSET_IDS.hero]: 0,
      [P2_ASSET_IDS.theme]: 0,
    };
    let maxLiveTextures = 0;
    let maxGpuLive = 0;
    let maxMemoryTotal = 0;

    for (let i = 0; i < 30; i += 1) {
      const sceneKey: 'scene-0' | 'scene-1' = i % 2 === 0 ? 'scene-0' : 'scene-1';
      const scopeName = `scene-${i % 2}`;
      const ids = P2_SCENE_IDS[sceneKey];
      const exclusive = sceneKey === 'scene-0' ? P2_ASSET_IDS.hero : P2_ASSET_IDS.theme;
      const previousExclusive = sceneKey === 'scene-0' ? P2_ASSET_IDS.theme : P2_ASSET_IDS.hero;

      const group: AssetGroup = await manager.loadGroup(scopeName, ids);
      expect(group.handles.map((handle) => handle.id)).toEqual([...ids]);
      expectedExclusiveLoads[exclusive] = (expectedExclusiveLoads[exclusive] ?? 0) + 1;

      // 共享资源 common/config 全程只加载一次；进入场景的独占资源每次重新加载。
      expect(countBy(recorder.loadCalls)[P2_ASSET_IDS.common] ?? 0).toBe(1);
      expect(countBy(recorder.loadCalls)[P2_ASSET_IDS.config] ?? 0).toBe(1);
      expect(countBy(recorder.loadCalls)[exclusive] ?? 0).toBe(
        expectedExclusiveLoads[exclusive],
      );

      if (activeScope !== undefined && activeScene !== undefined) {
        // 切换期间两场景同时持有：共享资源 InUse 且引用计数为 2，不提前释放/不重复加载。
        expect(manager.getState(P2_ASSET_IDS.common)).toBe('InUse');
        expect(manager.getRefCount(P2_ASSET_IDS.common)).toBe(2);
        expect(manager.getState(P2_ASSET_IDS.config)).toBe('InUse');
        expect(manager.getRefCount(P2_ASSET_IDS.config)).toBe(2);
        expect(countBy(recorder.loadCalls)[P2_ASSET_IDS.common] ?? 0).toBe(1);

        expect(manager.releaseScope(activeScope)).toBe(P2_SCENE_IDS[activeScene].length);
        expect(manager.getState(previousExclusive)).toBe('Idle');
        expect(manager.getState(P2_ASSET_IDS.common)).toBe('InUse');
        expect(manager.getRefCount(P2_ASSET_IDS.common)).toBe(1);
        expect(manager.getState(P2_ASSET_IDS.config)).toBe('InUse');
        expect(manager.getRefCount(P2_ASSET_IDS.config)).toBe(2);

        // 每 10 轮用 critical 压力回收上一场景独占资源，其余轮显式 evict；两者都只清 Idle。
        if (i % 10 === 0) {
          manager.setPressure('critical');
          manager.setPressure('normal');
        } else {
          manager.evict(previousExclusive);
        }
        expect(manager.getState(previousExclusive)).toBe('Released');
        expect(manager.getState(P2_ASSET_IDS.common)).toBe('InUse');
        expect(manager.getRefCount(P2_ASSET_IDS.common)).toBe(1);
        expect(manager.getState(P2_ASSET_IDS.config)).toBe('InUse');
        expect(manager.getRefCount(P2_ASSET_IDS.config)).toBe(1);
      }

      const mem = manager.getMemoryStats();
      const stats: RoundStats = {
        round: i,
        scene: sceneKey,
        residentAssets: mem.residentAssets,
        idleEntries: mem.idleEntries,
        totalBytes: mem.total.total?.value ?? 0,
        totalSource: mem.total.total?.source,
        gpuLive: manager.getGpuStats().liveCount,
        gpuLeaks: manager.getGpuLeaks().length,
        liveTextures: liveGlCount(gl, 'texture'),
        liveBuffers: liveGlCount(gl, 'buffer'),
        createdTextures: createdGlCount(gl, 'texture'),
        deletedTextures: deletedGlCount(gl, 'texture'),
        unreleasedHandles: manager.getUnreleasedHandles().length,
        loaderCalls: recorder.loadCalls.length,
        uploaderReleases: recorder.releaseCalls.length,
      };
      rounds.push(stats);

      const expectedGpu = sceneKey === 'scene-0' ? 2 : 1;
      expect(stats.residentAssets).toBe(3);
      expect(stats.idleEntries).toBe(0);
      expect(stats.totalBytes).toBe(sceneKey === 'scene-0' ? 80 : 67);
      expect(stats.totalSource).toBe('measured');
      expect(stats.gpuLive).toBe(expectedGpu);
      expect(stats.gpuLeaks).toBe(expectedGpu);
      expect(stats.liveTextures).toBe(expectedGpu);
      expect(stats.liveBuffers).toBe(0);
      expect(stats.createdTextures).toBe(2 + Math.floor(i / 2));
      expect(stats.deletedTextures).toBe(Math.floor((i + 1) / 2));
      expect(stats.createdTextures - stats.deletedTextures).toBe(expectedGpu);
      expect(stats.unreleasedHandles).toBe(2);
      expect(stats.loaderCalls).toBe(3 + i);
      expect(stats.uploaderReleases).toBe(Math.floor((i + 1) / 2));

      maxLiveTextures = Math.max(maxLiveTextures, stats.liveTextures);
      maxGpuLive = Math.max(maxGpuLive, stats.gpuLive);
      maxMemoryTotal = Math.max(maxMemoryTotal, stats.totalBytes);

      activeScope = scopeName;
      activeScene = sceneKey;
    }

    expect(rounds).toHaveLength(30);
    expect(rounds[0]).toEqual({
      round: 0,
      scene: 'scene-0',
      residentAssets: 3,
      idleEntries: 0,
      totalBytes: 80,
      totalSource: 'measured',
      gpuLive: 2,
      gpuLeaks: 2,
      liveTextures: 2,
      liveBuffers: 0,
      createdTextures: 2,
      deletedTextures: 0,
      unreleasedHandles: 2,
      loaderCalls: 3,
      uploaderReleases: 0,
    });
    expect(rounds[28]).toEqual({
      round: 28,
      scene: 'scene-0',
      residentAssets: 3,
      idleEntries: 0,
      totalBytes: 80,
      totalSource: 'measured',
      gpuLive: 2,
      gpuLeaks: 2,
      liveTextures: 2,
      liveBuffers: 0,
      createdTextures: 16,
      deletedTextures: 14,
      unreleasedHandles: 2,
      loaderCalls: 31,
      uploaderReleases: 14,
    });
    expect(rounds[29]).toEqual({
      round: 29,
      scene: 'scene-1',
      residentAssets: 3,
      idleEntries: 0,
      totalBytes: 67,
      totalSource: 'measured',
      gpuLive: 1,
      gpuLeaks: 1,
      liveTextures: 1,
      liveBuffers: 0,
      createdTextures: 16,
      deletedTextures: 15,
      unreleasedHandles: 2,
      loaderCalls: 32,
      uploaderReleases: 15,
    });
    expect(maxLiveTextures).toBe(2);
    expect(maxGpuLive).toBe(2);
    expect(maxMemoryTotal).toBe(80);

    // 最后一轮释放当前 scope 并用 critical 清空 Idle/依赖：回到全 0 基线。
    expect(activeScope).toBeDefined();
    expect(activeScene).toBe('scene-1');
    expect(manager.releaseScope(activeScope!)).toBe(2);
    expect(manager.getState(P2_ASSET_IDS.theme)).toBe('Idle');
    expect(manager.getState(P2_ASSET_IDS.common)).toBe('Idle');
    expect(manager.getState(P2_ASSET_IDS.config)).toBe('InUse');
    manager.setPressure('critical');
    manager.setPressure('normal');

    for (const id of [
      P2_ASSET_IDS.config,
      P2_ASSET_IDS.hero,
      P2_ASSET_IDS.common,
      P2_ASSET_IDS.theme,
    ]) {
      expect(manager.getState(id)).toBe('Released');
    }
    expect(manager.getUnreleasedHandles()).toEqual([]);
    expect(manager.getGpuLeaks()).toEqual([]);
    expect(manager.getGpuStats().liveCount).toBe(0);
    expect(manager.getGpuStats().total.count).toBe(0);
    expect(manager.getGpuStats().total.bytes.total).toBeUndefined();
    expect(liveGlCount(gl, 'texture')).toBe(0);
    expect(liveGlCount(gl, 'buffer')).toBe(0);
    expect(createdGlCount(gl, 'texture')).toBe(16);
    expect(deletedGlCount(gl, 'texture')).toBe(16);
    expect(createdGlCount(gl, 'texture') - deletedGlCount(gl, 'texture')).toBe(0);
    const finalMem = manager.getMemoryStats();
    expect(finalMem.residentAssets).toBe(0);
    expect(finalMem.idleEntries).toBe(0);
    expect(finalMem.total.total).toBeUndefined();
    expect(finalMem.total.unknown).toBe(0);

    expect(countBy(recorder.loadCalls)).toEqual({
      [P2_ASSET_IDS.hero]: 15,
      [P2_ASSET_IDS.theme]: 15,
      [P2_ASSET_IDS.common]: 1,
      [P2_ASSET_IDS.config]: 1,
    });
    expect(recorder.loadCalls).toHaveLength(32);
    expect(recorder.decodeCalls).toHaveLength(32);
    expect(recorder.uploadCalls).toHaveLength(32);
    expect(recorder.loadedById.get(P2_ASSET_IDS.common)).toHaveLength(1);
    expect(recorder.loadedById.get(P2_ASSET_IDS.hero)).toHaveLength(15);
    expect(recorder.loadedById.get(P2_ASSET_IDS.theme)).toHaveLength(15);
    expect(countBy(recorder.releaseCalls)).toEqual({
      [P2_ASSET_IDS.hero]: 15,
      [P2_ASSET_IDS.common]: 1,
    });
    expect(manager.getLoadStats()).toMatchObject({
      loadsStarted: 32,
      loadsSucceeded: 32,
      loadsFailed: 0,
      loadsCancelled: 0,
      uploaderErrors: 0,
      evictions: 32,
    });
  });

  test('A5a 并发 load 去重、addRef/第二次引用与释放无泄漏', async () => {
    const installed = await installCompiledPacks(project, { storageBudgetBytes: 1024 });
    const env = createAssetTestEnv(project, installed.storage, { budget: P2_MEMORY_BUDGET });
    const { manager, recorder, gl } = env;

    const [handle1, handle2] = await Promise.all([
      manager.load(P2_ASSET_IDS.hero, { scope: 'probe' }),
      manager.load(P2_ASSET_IDS.hero, { scope: 'probe' }),
    ]);
    expect(handle1.handleId).not.toBe(handle2.handleId);
    expect(handle1.id).toBe(P2_ASSET_IDS.hero);
    expect(handle2.id).toBe(P2_ASSET_IDS.hero);
    expect(handle1.state).toBe('InUse');
    expect(handle1.refCount).toBe(2);
    expect(handle2.refCount).toBe(2);
    expect(manager.getRefCount(P2_ASSET_IDS.hero)).toBe(2);
    expect(countBy(recorder.loadCalls)).toEqual({
      [P2_ASSET_IDS.hero]: 1,
      [P2_ASSET_IDS.config]: 1,
    });
    expect(countBy(recorder.decodeCalls)).toEqual({
      [P2_ASSET_IDS.hero]: 1,
      [P2_ASSET_IDS.config]: 1,
    });
    expect(countBy(recorder.uploadCalls)).toEqual({
      [P2_ASSET_IDS.hero]: 1,
      [P2_ASSET_IDS.config]: 1,
    });
    expect(createdGlCount(gl, 'texture')).toBe(1);
    expect(liveGlCount(gl, 'texture')).toBe(1);
    expect(manager.getGpuStats().liveCount).toBe(1);
    expect(manager.getUnreleasedHandles()).toHaveLength(2);

    handle1.addRef();
    expect(handle1.refCount).toBe(3);
    handle1.release();
    expect(handle1.released).toBe(true);
    expect(manager.getRefCount(P2_ASSET_IDS.hero)).toBe(1);
    expect(manager.getUnreleasedHandles()).toHaveLength(1);
    handle1.release();
    expect(manager.getRefCount(P2_ASSET_IDS.hero)).toBe(1);

    handle2.release();
    expect(manager.getState(P2_ASSET_IDS.hero)).toBe('Idle');
    expect(manager.getRefCount(P2_ASSET_IDS.hero)).toBe(0);
    expect(manager.getUnreleasedHandles()).toEqual([]);
    expect(liveGlCount(gl, 'texture')).toBe(1);
    expect(manager.getState(P2_ASSET_IDS.config)).toBe('InUse');

    manager.evict(P2_ASSET_IDS.hero);
    expect(manager.getState(P2_ASSET_IDS.hero)).toBe('Released');
    expect(liveGlCount(gl, 'texture')).toBe(0);
    expect(deletedGlCount(gl, 'texture')).toBe(1);
    expect(manager.getState(P2_ASSET_IDS.config)).toBe('Idle');
    manager.evict(P2_ASSET_IDS.config);
    expect(manager.getState(P2_ASSET_IDS.config)).toBe('Released');
    expect(manager.getMemoryStats().residentAssets).toBe(0);
    expect(manager.getMemoryStats().total.total).toBeUndefined();
    expect(manager.getGpuLeaks()).toEqual([]);
    expect(manager.getUnreleasedHandles()).toEqual([]);
  });

  test('A5b 预加载（cache 预算/Scope 标签）与 Idle 缓存命中不重复加载', async () => {
    const installed = await installCompiledPacks(project, { storageBudgetBytes: 1024 });
    const env = createAssetTestEnv(project, installed.storage, { budget: P2_MEMORY_BUDGET });
    const { manager, recorder, gl } = env;

    const check = manager.canPreload([P2_ASSET_IDS.theme]);
    expect(check.allowed).toBe(true);
    expect(check.required).toBe(48); // 估算：config 16 + theme 32（manifest estimatedBytes）
    expect(check.available).toBe(512);
    expect(check.reason).toBe('allowed');
    expect(manager.getState(P2_ASSET_IDS.theme)).toBe('Unloaded');

    await manager.preload([P2_ASSET_IDS.theme], { scope: 'battle', priority: 5 });
    expect(manager.getState(P2_ASSET_IDS.theme)).toBe('Idle');
    expect(manager.getRefCount(P2_ASSET_IDS.theme)).toBe(0);
    expect(manager.getState(P2_ASSET_IDS.config)).toBe('InUse');
    expect(manager.getRefCount(P2_ASSET_IDS.config)).toBe(1);
    expect(manager.getAssetInfo(P2_ASSET_IDS.theme).ownerScopes).toEqual(['battle']);
    expect(manager.getAssetInfo(P2_ASSET_IDS.config).ownerScopes).toEqual(['battle']);
    expect(manager.getUnreleasedHandles()).toEqual([]);
    expect(countBy(recorder.loadCalls)).toEqual({
      [P2_ASSET_IDS.theme]: 1,
      [P2_ASSET_IDS.config]: 1,
    });
    const afterPreload = manager.getMemoryStats();
    expect(afterPreload.residentAssets).toBe(2);
    expect(afterPreload.idleEntries).toBe(1);
    expect(afterPreload.total.total).toEqual({
      value: 35,
      source: 'measured',
      confidence: 'high',
    });
    expect(manager.getGpuLeaks()).toEqual([]);
    expect(createdGlCount(gl, 'texture')).toBe(0);

    const group = await manager.loadGroup('scene-1', P2_SCENE_IDS['scene-1']);
    expect(group.handles.map((handle) => handle.id)).toEqual([
      P2_ASSET_IDS.theme,
      P2_ASSET_IDS.common,
    ]);
    expect(manager.getState(P2_ASSET_IDS.theme)).toBe('InUse');
    expect(manager.getRefCount(P2_ASSET_IDS.theme)).toBe(1);
    expect(countBy(recorder.loadCalls)).toEqual({
      [P2_ASSET_IDS.theme]: 1, // 命中 Idle 缓存，未重新加载
      [P2_ASSET_IDS.config]: 1,
      [P2_ASSET_IDS.common]: 1,
    });
    const afterLoad = manager.getMemoryStats();
    expect(afterLoad.idleEntries).toBe(0);
    expect(afterLoad.residentAssets).toBe(3);
    expect(afterLoad.total.total?.value).toBe(67);
    expect(createdGlCount(gl, 'texture')).toBe(1);
    expect(liveGlCount(gl, 'texture')).toBe(1);

    expect(manager.releaseScope('scene-1')).toBe(2);
    expect(manager.getState(P2_ASSET_IDS.theme)).toBe('Idle');
    expect(manager.getState(P2_ASSET_IDS.common)).toBe('Idle');
    expect(manager.getState(P2_ASSET_IDS.config)).toBe('InUse');
    expect(recorder.releaseCalls).toEqual([]);
    manager.evict(P2_ASSET_IDS.theme);
    expect(manager.getState(P2_ASSET_IDS.theme)).toBe('Released');
    expect(manager.getState(P2_ASSET_IDS.config)).toBe('Idle');
    manager.evict(P2_ASSET_IDS.common);
    manager.evict(P2_ASSET_IDS.config);
    expect(manager.getMemoryStats().residentAssets).toBe(0);
    expect(manager.getMemoryStats().total.total).toBeUndefined();
    expect(liveGlCount(gl, 'texture')).toBe(0);
    expect(deletedGlCount(gl, 'texture')).toBe(1);
    expect(manager.getUnreleasedHandles()).toEqual([]);
    expect(manager.getGpuLeaks()).toEqual([]);
  });

  test('A5c 上传阶段取消：迟到纹理结果立即释放，无泄漏', async () => {
    const installed = await installCompiledPacks(project, { storageBudgetBytes: 1024 });
    const gl = new FakeWebGL2Context();
    const device = new WebGL2GraphicsDevice(gl);
    const recorder = createAssetIoRecorder();
    const baseUploader = createDeviceUploader(device, recorder);
    let notifyUploadStarted: () => void = () => {};
    const uploadStarted = new Promise<void>((resolve) => {
      notifyUploadStarted = resolve;
    });
    let releaseGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const uploader: AssetUploader = {
      async upload(id, decoded, context) {
        if (id !== P2_ASSET_IDS.hero) return baseUploader.upload(id, decoded, context);
        recorder.uploadCalls.push(id);
        notifyUploadStarted();
        await gate;
        const { handle, measuredBytes } = uploadTextureToDevice(device, id, decoded);
        recorder.textureHandles.set(id, handle);
        const resource: GlTextureResource = { kind: 'gl-texture', assetId: id, handle };
        return { resource, measuredBytes, gpuResourceType: 'texture', label: id };
      },
      release(id, resource) {
        baseUploader.release(id, resource);
      },
    };
    const manager = new AssetManager({
      manifest: project.manifest,
      loader: createPackLoader(project, installed.storage, recorder),
      decoder: createPackDecoder(recorder),
      uploader,
      budget: P2_MEMORY_BUDGET,
      retry: { maxAttempts: 1, sleep: async () => {} },
    });
    const controller = createCancellationController();
    const loadPromise = manager.load(P2_ASSET_IDS.hero, { signal: controller.signal });
    await uploadStarted;
    expect(manager.getState(P2_ASSET_IDS.hero)).toBe('Decoded');
    expect(manager.getState(P2_ASSET_IDS.config)).toBe('InUse');

    controller.abort(new Error('cancel-during-upload'));
    let caught: unknown;
    try {
      await loadPromise;
      throw new Error('expected cancellation rejection');
    } catch (error) {
      caught = error;
    }
    expect(isAssetCancelledError(caught)).toBe(true);
    if (!isAssetCancelledError(caught)) throw new Error('not cancelled');
    expect(caught.code).toBe('INVALID_STATE');
    expect(caught.details?.reason).toBe('cancelled');
    expect(manager.getState(P2_ASSET_IDS.hero)).toBe('Released');
    expect(manager.getState(P2_ASSET_IDS.config)).toBe('Idle');
    expect(manager.getGpuStats().liveCount).toBe(0);
    expect(manager.getGpuLeaks()).toEqual([]);
    expect(createdGlCount(gl, 'texture')).toBe(0);

    releaseGate();
    await waitFor(() => recorder.releaseCalls.includes(P2_ASSET_IDS.hero));
    await settle();
    expect(recorder.releaseCalls).toEqual([P2_ASSET_IDS.hero]);
    expect(createdGlCount(gl, 'texture')).toBe(1);
    expect(deletedGlCount(gl, 'texture')).toBe(1);
    expect(liveGlCount(gl, 'texture')).toBe(0);
    expect(manager.getGpuStats().liveCount).toBe(0);
    expect(manager.getGpuLeaks()).toEqual([]);
    expect(manager.getUnreleasedHandles()).toEqual([]);
    expect(manager.getLoadStats().loadsCancelled).toBe(1);
    expect(manager.getLoadStats().uploaderErrors).toBe(0);
    manager.evict(P2_ASSET_IDS.config);
    expect(manager.getState(P2_ASSET_IDS.config)).toBe('Released');
    expect(manager.getMemoryStats().residentAssets).toBe(0);
    expect(manager.getMemoryStats().total.total).toBeUndefined();
  });

  test('A5d 纹理上传失败：半成品显式销毁，无泄漏', async () => {
    const installed = await installCompiledPacks(project, { storageBudgetBytes: 1024 });
    const gl = new FakeWebGL2Context();
    const device = new WebGL2GraphicsDevice(gl);
    const recorder = createAssetIoRecorder();
    const baseUploader = createDeviceUploader(device, recorder);
    let attempts = 0;
    const uploader: AssetUploader = {
      async upload(id, decoded, context) {
        if (id !== P2_ASSET_IDS.hero) return baseUploader.upload(id, decoded, context);
        attempts += 1;
        recorder.uploadCalls.push(id);
        const { handle } = uploadTextureToDevice(device, id, decoded);
        device.destroy(handle); // 上传失败前由适配器释放半成品
        throw new Error('injected texture upload failure');
      },
      release(id, resource) {
        baseUploader.release(id, resource);
      },
    };
    const manager = new AssetManager({
      manifest: project.manifest,
      loader: createPackLoader(project, installed.storage, recorder),
      decoder: createPackDecoder(recorder),
      uploader,
      budget: P2_MEMORY_BUDGET,
      retry: { maxAttempts: 1, sleep: async () => {} },
    });
    let caught: unknown;
    try {
      await manager.load(P2_ASSET_IDS.hero);
      throw new Error('expected upload failure');
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(EngineError);
    if (!(caught instanceof EngineError)) throw new Error('not EngineError');
    expect(caught.code).toBe('INTERNAL');
    expect(caught.details).toMatchObject({
      assetId: P2_ASSET_IDS.hero,
      stage: 'upload',
      attempts: 1,
    });
    expect(manager.getState(P2_ASSET_IDS.hero)).toBe('Released');
    expect(manager.getAssetInfo(P2_ASSET_IDS.hero).failedStage).toBe('upload');
    expect(attempts).toBe(1);
    expect(createdGlCount(gl, 'texture')).toBe(1);
    expect(deletedGlCount(gl, 'texture')).toBe(1);
    expect(liveGlCount(gl, 'texture')).toBe(0);
    expect(recorder.releaseCalls).toEqual([]);
    expect(manager.getGpuStats().liveCount).toBe(0);
    expect(manager.getGpuLeaks()).toEqual([]);
    expect(manager.getUnreleasedHandles()).toEqual([]);
    expect(manager.getState(P2_ASSET_IDS.config)).toBe('Idle');
    manager.evict(P2_ASSET_IDS.config);
    expect(manager.getState(P2_ASSET_IDS.config)).toBe('Released');
    expect(manager.getMemoryStats().residentAssets).toBe(0);
    expect(manager.getMemoryStats().total.total).toBeUndefined();
    expect(manager.getLoadStats().loadsFailed).toBe(1);
  });
});

describe('B. 远程包回滚 / 版本 / 预算 / 续传 / 并发', () => {
  test('B4 校验失败回滚：旧包原样保留且可加载，修复后原子替换并可加载新内容', async () => {
    const installed = await installCompiledPacks(project, {
      storageBudgetBytes: 1024,
      packs: [P2_PACK_BASE],
    });
    const { transport, storage, client } = installed;
    const v1Files = project.packFiles[P2_PACK_BASE]!;
    const v1Hero = v1Files['textures/hero.png']!;
    const v1Shared = v1Files['config/shared.json']!;
    const v1Manifest = toPackManifest(project.packManifests[P2_PACK_BASE]!);
    expect(installed.results[P2_PACK_BASE]?.source).toBe('downloaded');
    expect(expectOk(await client.hasPack(P2_PACK_BASE))).toEqual({
      present: true,
      manifest: v1Manifest,
    });
    const snapshotBefore = storage.snapshot();
    const budgetBefore = client.budget.usedBytes;
    expect(budgetBefore).toBe(project.packTotals[P2_PACK_BASE]!);

    // 远端 v2：同路径、不同内容与不同 manifest/checksum；文件先注入损坏（同长度）。
    const v2Shared = utf8Encode('{"shared":true,"revision":2}\n');
    const v2Hero = Uint8Array.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xde, 0xad, 0xbe, 0xef, 0xca, 0xfe,
      0xba, 0xbe,
    ]);
    const v2Fixture = createPackFixture(
      P2_PACK_BASE,
      [
        { path: 'config/shared.json', data: v2Shared },
        { path: 'textures/hero.png', data: v2Hero },
      ],
      { engineVersion: P2_ENGINE_VERSION, assetVersion: P2_ASSET_VERSION },
    );
    registerPack(transport, v2Fixture, { baseUrl: P2_BASE_URL });
    const heroUrl = defaultPackFileUrl(P2_BASE_URL, P2_PACK_BASE, 'textures/hero.png');
    const corruptedHero = v2Hero.slice();
    corruptedHero[0] = 0x00;
    transport.setBody(heroUrl, corruptedHero);
    transport.clearRequests();

    const failed = expectError(await client.fetchPack(P2_PACK_BASE));
    expect(failed.code).toBe('PACK_CHECKSUM_MISMATCH');
    expect(failed.details).toMatchObject({
      packId: P2_PACK_BASE,
      path: 'textures/hero.png',
      expected: v2Fixture.manifest.files.find((file) => file.path === 'textures/hero.png')?.checksum,
      actual: formatSha256Checksum(corruptedHero),
      sizeBytes: v2Hero.length,
      actualSize: corruptedHero.length,
    });

    // 已安装 v1 保持逐字节原样，无 .incoming 残留，预算不变。
    expect(expectOk(await client.hasPack(P2_PACK_BASE))).toEqual({
      present: true,
      manifest: v1Manifest,
    });
    expect(await storage.read('packs/base/config/shared.json')).toEqual(v1Shared);
    expect(await storage.read('packs/base/textures/hero.png')).toEqual(v1Hero);
    expect(await storage.list(packIncomingPrefix(P2_PACK_BASE))).toEqual([]);
    expect(storage.snapshot()).toEqual(snapshotBefore);
    expect(client.budget.usedBytes).toBe(budgetBefore);
    await expectV1PackLoadable(storage, v1Hero);

    // 修复远端文件后重试：下载→校验→原子替换为新版本。
    transport.setBody(heroUrl, v2Hero);
    transport.clearRequests();
    const fixedTracker = collectProgress();
    const fixed = expectOk(
      await client.fetchPack(P2_PACK_BASE, { onProgress: fixedTracker.onProgress }),
    );
    expect(fixed.source).toBe('downloaded');
    expect(fixed.manifest).toEqual(v2Fixture.manifest);
    expect(fixed.manifest.files.find((file) => file.path === 'textures/hero.png')?.checksum).toBe(
      formatSha256Checksum(v2Hero),
    );
    const v2Total = v2Shared.length + v2Hero.length;
    expect(fixedTracker.events[fixedTracker.events.length - 1]).toEqual({
      loaded: v2Total,
      total: v2Total,
    });
    expect(await storage.read('packs/base/config/shared.json')).toEqual(v2Shared);
    expect(await storage.read('packs/base/textures/hero.png')).toEqual(v2Hero);
    expect(await storage.list(packIncomingPrefix(P2_PACK_BASE))).toEqual([]);
    expect(expectOk(await client.hasPack(P2_PACK_BASE))).toEqual({
      present: true,
      manifest: v2Fixture.manifest,
    });
    expect(client.budget.usedBytes).toBe(v2Total);

    // 新 AssetManager 读取同一路径时拿到新内容。
    const env = createAssetTestEnv(project, storage, { budget: P2_MEMORY_BUDGET });
    await env.manager.load(P2_ASSET_IDS.hero, { scope: 'v2' });
    expect(env.recorder.loadedById.get(P2_ASSET_IDS.hero)?.[0]).toEqual(v2Hero);
    expect(env.recorder.loadedById.get(P2_ASSET_IDS.config)?.[0]).toEqual(v2Shared);
    env.manager.releaseScope('v2');
    env.manager.setPressure('critical');
    expect(env.manager.getUnreleasedHandles()).toEqual([]);
    expect(liveGlCount(env.gl, 'texture')).toBe(0);
  });

  test('B5 版本不匹配回退本地：不下载文件/不动存储/旧包可加载；本地无包同样拒绝', async () => {
    const installed = await installCompiledPacks(project, {
      storageBudgetBytes: 1024,
      packs: [P2_PACK_BASE],
    });
    const { transport, storage, client } = installed;
    const v1Base = project.packFiles[P2_PACK_BASE]!;
    const v1Manifest = toPackManifest(project.packManifests[P2_PACK_BASE]!);
    const snapshotBefore = storage.snapshot();
    const budgetBefore = client.budget.usedBytes;
    const manifestUrl = defaultPackManifestUrl(P2_BASE_URL, P2_PACK_BASE);

    for (const [engineVersion, assetVersion] of [
      ['engine-test-2', P2_ASSET_VERSION],
      [P2_ENGINE_VERSION, 'assets-2'],
    ] as const) {
      const remote = createPackFixture(
        P2_PACK_BASE,
        [
          { path: 'config/shared.json', data: v1Base['config/shared.json']! },
          { path: 'textures/hero.png', data: v1Base['textures/hero.png']! },
        ],
        { engineVersion, assetVersion },
      );
      transport.setBody(manifestUrl, utf8Encode(remote.manifestJson));
      transport.clearRequests();
      storage.clearOperations();
      const error = expectError(await client.fetchPack(P2_PACK_BASE));
      expect(error.code).toBe('PACK_VERSION_MISMATCH');
      expect(error.details).toEqual({
        packId: P2_PACK_BASE,
        expected: { engineVersion: P2_ENGINE_VERSION, assetVersion: P2_ASSET_VERSION },
        actual: { engineVersion, assetVersion },
      });
      expect(transport.requests.map((request) => request.url)).toEqual([manifestUrl]);
      expect(transport.requests.every((request) => request.range === undefined)).toBe(true);
      expect(storage.operations).toEqual([]);
      expect(await storage.list(packIncomingPrefix(P2_PACK_BASE))).toEqual([]);
      expect(storage.snapshot()).toEqual(snapshotBefore);
      expect((expectOk(await client.hasPack(P2_PACK_BASE))).present).toBe(true);
      expect(expectOk(await client.hasPack(P2_PACK_BASE))).toEqual({
        present: true,
        manifest: v1Manifest,
      });
      expect(client.budget.usedBytes).toBe(budgetBefore);
    }
    await expectV1PackLoadable(storage, v1Base['textures/hero.png']!);

    // 本地没有该 pack：仍返回版本不匹配，不创建存储/半成品。
    const emptyStorage = new MemoryPackStorage();
    const emptyBundle = createCompiledPackClient(project, {
      storage: emptyStorage,
      storageBudgetBytes: 1024,
      packs: [P2_PACK_BASE],
    });
    const mismatch = createPackFixture(
      P2_PACK_BASE,
      [{ path: 'config/shared.json', data: v1Base['config/shared.json']! }],
      { engineVersion: 'engine-test-9', assetVersion: P2_ASSET_VERSION },
    );
    emptyBundle.transport.setBody(manifestUrl, utf8Encode(mismatch.manifestJson));
    emptyBundle.transport.clearRequests();
    emptyStorage.clearOperations();
    const noLocal = expectError(await emptyBundle.client.fetchPack(P2_PACK_BASE));
    expect(noLocal.code).toBe('PACK_VERSION_MISMATCH');
    expect(emptyBundle.transport.requests.map((request) => request.url)).toEqual([manifestUrl]);
    expect(emptyStorage.operations).toEqual([]);
    expect(await emptyStorage.list('')).toEqual([]);
    expect((expectOk(await emptyBundle.client.hasPack(P2_PACK_BASE))).present).toBe(false);
    expect(emptyBundle.client.budget.usedBytes).toBe(0);
  });

  test('B6 预算拒绝：不请求文件/不写存储/旧包保留；evict 幂等后/提高预算后可成功', async () => {
    const baseBytes = project.packTotals[P2_PACK_BASE]!;
    const extraBytes = project.packTotals[P2_PACK_EXTRA]!;

    // 预算小于单包载荷：下载前拒绝。
    const tooSmall = createCompiledPackClient(project, {
      storageBudgetBytes: baseBytes - 1,
      rangeChunkBytes: 8,
    });
    tooSmall.transport.clearRequests();
    tooSmall.storage.clearOperations();
    const deny = expectError(await tooSmall.client.fetchPack(P2_PACK_BASE));
    expect(deny.code).toBe('PACK_STORAGE_BUDGET_EXCEEDED');
    expect(deny.details).toMatchObject({
      packId: P2_PACK_BASE,
      requiredBytes: baseBytes,
      availableBytes: baseBytes - 1,
      totalBytes: baseBytes - 1,
      usedBytes: 0,
      oldPackBytes: 0,
      projectedUsed: baseBytes,
    });
    expect(tooSmall.transport.requests.map((request) => request.url)).toEqual([
      defaultPackManifestUrl(P2_BASE_URL, P2_PACK_BASE),
    ]);
    expect(tooSmall.transport.requests.every((request) => request.range === undefined)).toBe(true);
    expect(mutationOperations(tooSmall.storage)).toEqual([]);
    expect(await tooSmall.storage.list('')).toEqual([]);
    expect(await tooSmall.storage.list(packIncomingPrefix(P2_PACK_BASE))).toEqual([]);
    expect(tooSmall.client.budget.usedBytes).toBe(0);

    // 累计超限：已安装 base 保留，extra 拒绝且无文件请求/无 .incoming。
    const totalBudget = baseBytes + extraBytes - 1;
    const cumulative = createCompiledPackClient(project, {
      storageBudgetBytes: totalBudget,
      rangeChunkBytes: 8,
    });
    const first = expectOk(await cumulative.client.fetchPack(P2_PACK_BASE));
    expect(first.source).toBe('downloaded');
    expect(cumulative.client.budget.usedBytes).toBe(baseBytes);
    const baseSnapshot = cumulative.storage.snapshot();
    cumulative.transport.clearRequests();
    cumulative.storage.clearOperations();
    const denyExtra = expectError(await cumulative.client.fetchPack(P2_PACK_EXTRA));
    expect(denyExtra.code).toBe('PACK_STORAGE_BUDGET_EXCEEDED');
    expect(denyExtra.details).toMatchObject({
      packId: P2_PACK_EXTRA,
      requiredBytes: extraBytes,
      availableBytes: totalBudget - baseBytes,
      totalBytes: totalBudget,
      usedBytes: baseBytes,
      oldPackBytes: 0,
      projectedUsed: baseBytes + extraBytes,
    });
    expect(cumulative.transport.requests.map((request) => request.url)).toEqual([
      defaultPackManifestUrl(P2_BASE_URL, P2_PACK_EXTRA),
    ]);
    expect(mutationOperations(cumulative.storage)).toEqual([]);
    expect(cumulative.storage.snapshot()).toEqual(baseSnapshot);
    expect(await cumulative.storage.list(packIncomingPrefix(P2_PACK_EXTRA))).toEqual([]);
    expect((expectOk(await cumulative.client.hasPack(P2_PACK_BASE))).present).toBe(true);
    expect((expectOk(await cumulative.client.hasPack(P2_PACK_EXTRA))).present).toBe(false);
    expect(cumulative.client.budget.usedBytes).toBe(baseBytes);

    // evictPack 释放配额（幂等），之后 extra 成功安装。
    expect(expectOk(await cumulative.client.evictPack(P2_PACK_BASE))).toBeUndefined();
    expect(cumulative.client.budget.usedBytes).toBe(0);
    expect((expectOk(await cumulative.client.hasPack(P2_PACK_BASE))).present).toBe(false);
    expect(expectOk(await cumulative.client.evictPack(P2_PACK_BASE))).toBeUndefined();
    cumulative.transport.clearRequests();
    const extraResult = expectOk(await cumulative.client.fetchPack(P2_PACK_EXTRA));
    expect(extraResult.source).toBe('downloaded');
    expect(cumulative.client.budget.usedBytes).toBe(extraBytes);
    expect((expectOk(await cumulative.client.hasPack(P2_PACK_EXTRA))).present).toBe(true);
    expect(await cumulative.storage.list(packIncomingPrefix(P2_PACK_EXTRA))).toEqual([]);

    // 复用同一存储、提高预算的新 client：refreshBudget 恢复用量后可安装 base。
    const raised = createCompiledPackClient(project, {
      storage: cumulative.storage,
      storageBudgetBytes: baseBytes + extraBytes,
      rangeChunkBytes: 8,
    });
    const refreshed = expectOk(await raised.client.refreshBudget());
    expect(refreshed).toEqual({ totalBytes: baseBytes + extraBytes, usedBytes: extraBytes });
    const baseAgain = expectOk(await raised.client.fetchPack(P2_PACK_BASE));
    expect(baseAgain.source).toBe('downloaded');
    expect(raised.client.budget.usedBytes).toBe(baseBytes + extraBytes);
    expect(expectOk(await raised.client.evictPack(P2_PACK_BASE))).toBeUndefined();
    expect(expectOk(await raised.client.evictPack(P2_PACK_EXTRA))).toBeUndefined();
    expect(expectOk(await raised.client.evictPack(P2_PACK_EXTRA))).toBeUndefined();
    expect(raised.client.budget.usedBytes).toBe(0);
    expect(await raised.storage.list('packs/')).toEqual([]);
  });

  test('B7a 断点续传：网络中断保留 .incoming，第二次从偏移续传并安装', async () => {
    const bundle = createCompiledPackClient(project, {
      rangeChunkBytes: 4,
      storageBudgetBytes: 1024,
    });
    const { transport, storage, client } = bundle;
    const baseBytes = project.packTotals[P2_PACK_BASE]!;
    const heroUrl = defaultPackFileUrl(P2_BASE_URL, P2_PACK_BASE, 'textures/hero.png');
    const configUrl = defaultPackFileUrl(P2_BASE_URL, P2_PACK_BASE, 'config/shared.json');

    transport.injectFailure({
      url: heroUrl,
      call: 2,
      error: Object.assign(new Error('connection reset'), { code: 'ECONNRESET' }),
    });
    const firstTracker = collectProgress();
    const firstError = expectError(
      await client.fetchPack(P2_PACK_BASE, { onProgress: firstTracker.onProgress }),
    );
    expect(firstError.code).toBe('NETWORK_FAILED');
    expect(firstError.platformCode).toBe('ECONNRESET');
    expect(firstError.details).toMatchObject({
      packId: P2_PACK_BASE,
      path: 'textures/hero.png',
      url: heroUrl,
      offset: 4,
      stage: 'download',
    });
    expect(firstTracker.events).toEqual([
      { loaded: 4, total: baseBytes },
      { loaded: 8, total: baseBytes },
      { loaded: 12, total: baseBytes },
      { loaded: 16, total: baseBytes },
      { loaded: 20, total: baseBytes },
    ]);
    expect(
      transport.requests.filter((request) => request.url === configUrl).map((r) => r.range),
    ).toEqual([
      { start: 0, end: 3 },
      { start: 4, end: 7 },
      { start: 8, end: 11 },
      { start: 12, end: 15 },
    ]);
    expect(
      transport.requests.filter((request) => request.url === heroUrl).map((r) => r.range),
    ).toEqual([
      { start: 0, end: 3 },
      { start: 4, end: 7 },
    ]);

    // partial 保留、未安装、预算不计入、hasPack=false。
    expect(await storage.read('packs/base/.incoming/textures/hero.png')).toEqual(
      P2_HERO_BYTES.slice(0, 4),
    );
    expect(await storage.read('packs/base/.incoming/config/shared.json')).toEqual(
      project.packFiles[P2_PACK_BASE]!['config/shared.json']!,
    );
    expect(await storage.stat('packs/base/manifest.json')).toBeNull();
    expect(
      (await storage.list(packInstalledPrefix(P2_PACK_BASE))).filter(
        (key) => !key.startsWith(packIncomingPrefix(P2_PACK_BASE)),
      ),
    ).toEqual([]);
    expect(await storage.list(packIncomingPrefix(P2_PACK_BASE))).toEqual([
      'packs/base/.incoming/config/shared.json',
      'packs/base/.incoming/manifest.json',
      'packs/base/.incoming/textures/hero.png',
    ]);
    expect((expectOk(await client.hasPack(P2_PACK_BASE))).present).toBe(false);
    expect(client.budget.usedBytes).toBe(0);

    // 第二次 fetchPack：config 已完整不请求；hero 从 offset 4 续传。
    transport.clearFailures();
    transport.clearRequests();
    const secondTracker = collectProgress();
    const second = expectOk(
      await client.fetchPack(P2_PACK_BASE, { onProgress: secondTracker.onProgress }),
    );
    expect(second.source).toBe('downloaded');
    expect(second.manifest).toEqual(toPackManifest(project.packManifests[P2_PACK_BASE]!));
    expect(transport.requests.filter((request) => request.url === configUrl)).toEqual([]);
    expect(
      transport.requests.filter((request) => request.url === heroUrl).map((r) => r.range),
    ).toEqual([
      { start: 4, end: 7 },
      { start: 8, end: 11 },
      { start: 12, end: 15 },
    ]);
    expect(
      transport.requests.filter((request) => request.url === heroUrl).map((r) => r.rangeHeader),
    ).toEqual(['bytes=4-7', 'bytes=8-11', 'bytes=12-15']);
    expect(secondTracker.events).toEqual([
      { loaded: 16, total: baseBytes },
      { loaded: 24, total: baseBytes },
      { loaded: 28, total: baseBytes },
      { loaded: 32, total: baseBytes },
    ]);
    expect(await storage.list(packIncomingPrefix(P2_PACK_BASE))).toEqual([]);
    expect(await storage.read('packs/base/textures/hero.png')).toEqual(P2_HERO_BYTES);
    expect(await storage.read('packs/base/config/shared.json')).toEqual(
      project.packFiles[P2_PACK_BASE]!['config/shared.json']!,
    );
    expect((expectOk(await client.hasPack(P2_PACK_BASE))).present).toBe(true);
    expect(client.budget.usedBytes).toBe(baseBytes);
  });

  test('B7b 续传后校验失败：清理整个 .incoming，不安装半成品', async () => {
    const bundle = createCompiledPackClient(project, {
      rangeChunkBytes: 4,
      storageBudgetBytes: 1024,
    });
    const { transport, storage, client } = bundle;
    const heroUrl = defaultPackFileUrl(P2_BASE_URL, P2_PACK_BASE, 'textures/hero.png');
    transport.injectFailure({ url: heroUrl, call: 2, error: new Error('net drop') });
    const first = expectError(await client.fetchPack(P2_PACK_BASE));
    expect(first.code).toBe('NETWORK_FAILED');
    expect(await storage.read('packs/base/.incoming/textures/hero.png')).toEqual(
      P2_HERO_BYTES.slice(0, 4),
    );

    // 远端剩余响应内容损坏（同长度，仅末字节不同；续传前 4 字节仍来自旧响应）。
    const corruptedHero = P2_HERO_BYTES.slice();
    corruptedHero[15] = 0x00;
    transport.setBody(heroUrl, corruptedHero);
    transport.clearFailures();
    transport.clearRequests();
    const error = expectError(await client.fetchPack(P2_PACK_BASE));
    expect(error.code).toBe('PACK_CHECKSUM_MISMATCH');
    expect(error.details).toMatchObject({
      packId: P2_PACK_BASE,
      path: 'textures/hero.png',
      sizeBytes: P2_HERO_BYTES.length,
      actualSize: P2_HERO_BYTES.length,
    });
    expect(
      transport.requests.filter((request) => request.url === heroUrl).map((r) => r.range),
    ).toEqual([
      { start: 4, end: 7 },
      { start: 8, end: 11 },
      { start: 12, end: 15 },
    ]);
    expect(await storage.list(packIncomingPrefix(P2_PACK_BASE))).toEqual([]);
    expect(await storage.list(packInstalledPrefix(P2_PACK_BASE))).toEqual([]);
    expect((expectOk(await client.hasPack(P2_PACK_BASE))).present).toBe(false);
    expect(client.budget.usedBytes).toBe(0);
  });

  test('B7c 不支持 resume：清理 .incoming 并整文件重新下载（无 Range）', async () => {
    const baseBytes = project.packTotals[P2_PACK_BASE]!;
    const transport = new FakePackTransport({ supportsRange: false });
    const storage = new MemoryPackStorage();
    registerCompiledPacks(transport, project, {
      baseUrl: P2_BASE_URL,
      packIds: [P2_PACK_BASE],
    });
    const client = new RemoteAssetClient({
      transport,
      storage,
      engineVersion: P2_ENGINE_VERSION,
      assetVersion: P2_ASSET_VERSION,
      baseUrl: P2_BASE_URL,
      storageBudgetBytes: 1024,
      rangeChunkBytes: 4,
    });
    expect(client.caps.resume.status).toBe('unavailable');
    expect(client.caps.resume).toMatchObject({ status: 'unavailable', reason: 'NOT_SUPPORTED' });

    const configUrl = defaultPackFileUrl(P2_BASE_URL, P2_PACK_BASE, 'config/shared.json');
    const heroUrl = defaultPackFileUrl(P2_BASE_URL, P2_PACK_BASE, 'textures/hero.png');
    const seedStalePartial = async (): Promise<void> => {
      await storage.write(
        'packs/base/.incoming/manifest.json',
        utf8Encode(project.packManifestTexts[P2_PACK_BASE]!),
      );
      await storage.write('packs/base/.incoming/textures/hero.png', P2_HERO_BYTES.slice(0, 4));
    };
    await seedStalePartial();
    transport.injectFailure({ url: heroUrl, call: 1, error: new Error('offline') });
    const failed = expectError(await client.fetchPack(P2_PACK_BASE));
    expect(failed.code).toBe('NETWORK_FAILED');
    expect(await storage.list(packIncomingPrefix(P2_PACK_BASE))).toEqual([]);
    expect((expectOk(await client.hasPack(P2_PACK_BASE))).present).toBe(false);
    expect(client.budget.usedBytes).toBe(0);
    expect(
      transport.requests.filter((request) => request.url === configUrl).map((r) => r.range),
    ).toEqual([undefined]);
    expect(
      transport.requests.filter((request) => request.url === heroUrl).map((r) => r.range),
    ).toEqual([undefined]);

    // 再次预置残留 partial 后重试：不支持 resume 时清理并整文件重下。
    transport.clearFailures();
    transport.clearRequests();
    await seedStalePartial();
    const ok = expectOk(await client.fetchPack(P2_PACK_BASE));
    expect(ok.source).toBe('downloaded');
    expect(transport.requests.every((request) => request.rangeHeader === undefined)).toBe(true);
    expect(
      transport.requests.filter((request) => request.url === configUrl).map((r) => r.range),
    ).toEqual([undefined]);
    expect(
      transport.requests.filter((request) => request.url === heroUrl).map((r) => r.range),
    ).toEqual([undefined]);
    expect(await storage.list(packIncomingPrefix(P2_PACK_BASE))).toEqual([]);
    expect(await storage.read('packs/base/textures/hero.png')).toEqual(P2_HERO_BYTES);
    expect(await storage.read('packs/base/config/shared.json')).toEqual(
      project.packFiles[P2_PACK_BASE]!['config/shared.json']!,
    );
    expect((expectOk(await client.hasPack(P2_PACK_BASE))).present).toBe(true);
    expect(client.budget.usedBytes).toBe(baseBytes);
  });

  test('B8 并发 fetchPack：同包去重共享一次下载；不同包并发排队各自正确落盘', async () => {
    const baseBytes = project.packTotals[P2_PACK_BASE]!;
    const extraBytes = project.packTotals[P2_PACK_EXTRA]!;
    const bundle = createCompiledPackClient(project, {
      rangeChunkBytes: 8,
      storageBudgetBytes: 1024,
    });
    const { transport, storage, client } = bundle;
    const tracker1 = collectProgress();
    const tracker2 = collectProgress();
    const [r1, r2] = await Promise.all([
      client.fetchPack(P2_PACK_BASE, { onProgress: tracker1.onProgress }),
      client.fetchPack(P2_PACK_BASE, { onProgress: tracker2.onProgress }),
    ]);
    expect(expectOk(r1).source).toBe('downloaded');
    expect(expectOk(r2)).toEqual(expectOk(r1));
    expect(tracker1.events).toEqual(tracker2.events);
    expect(tracker1.events).toEqual([
      { loaded: 8, total: baseBytes },
      { loaded: 16, total: baseBytes },
      { loaded: 24, total: baseBytes },
      { loaded: baseBytes, total: baseBytes },
    ]);
    expect(transport.countRequests(defaultPackManifestUrl(P2_BASE_URL, P2_PACK_BASE))).toBe(1);
    const baseManifestUrl = defaultPackManifestUrl(P2_BASE_URL, P2_PACK_BASE);
    expect(transport.requests.filter((request) => request.url !== baseManifestUrl)).toHaveLength(4);
    expect(client.budget.usedBytes).toBe(baseBytes);
    expect((expectOk(await client.hasPack(P2_PACK_BASE))).present).toBe(true);
    expect(await storage.list(packIncomingPrefix(P2_PACK_BASE))).toEqual([]);

    // 不同 pack 并发：内部队列串行化，各自落盘/预算正确、无 .incoming 残留。
    const fresh = createCompiledPackClient(project, {
      rangeChunkBytes: 8,
      storageBudgetBytes: 1024,
    });
    const [resBase, resExtra] = await Promise.all([
      fresh.client.fetchPack(P2_PACK_BASE),
      fresh.client.fetchPack(P2_PACK_EXTRA),
    ]);
    expect(expectOk(resBase).source).toBe('downloaded');
    expect(expectOk(resExtra).source).toBe('downloaded');
    expect(fresh.client.budget.usedBytes).toBe(baseBytes + extraBytes);
    expect((expectOk(await fresh.client.hasPack(P2_PACK_BASE))).present).toBe(true);
    expect((expectOk(await fresh.client.hasPack(P2_PACK_EXTRA))).present).toBe(true);
    expect(await fresh.storage.list(packIncomingPrefix(P2_PACK_BASE))).toEqual([]);
    expect(await fresh.storage.list(packIncomingPrefix(P2_PACK_EXTRA))).toEqual([]);
    expect(await fresh.storage.read('packs/base/textures/hero.png')).toEqual(P2_HERO_BYTES);
    expect(await fresh.storage.read('packs/extra/textures/common.png')).toEqual(P2_COMMON_BYTES);
    expect(await fresh.storage.read('packs/extra/audio/theme.ogg')).toEqual(
      utf8Encode(P2_AUDIO_TEXT),
    );
    expect(fresh.transport.countRequests(defaultPackManifestUrl(P2_BASE_URL, P2_PACK_BASE))).toBe(1);
    expect(fresh.transport.countRequests(defaultPackManifestUrl(P2_BASE_URL, P2_PACK_EXTRA))).toBe(1);
  });
});
