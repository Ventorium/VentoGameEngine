/**
 * `RemoteAssetClient` 核心流程测试（fake transport + MemoryPackStorage，等级 1 证据）。
 *
 * 覆盖：构造校验、caps 真实性、URL 约定、成功/已存在流程、hasPack 完整校验、Storage Budget、
 * 版本不匹配回退、校验和失败回滚、原子替换失败回滚、错误映射、并发去重与 HttpPackTransport。
 */

import { describe, expect, test } from 'bun:test';

import type {
  ServiceError,
  ServiceProgress,
  ServiceResult,
} from '../packages/platform-services/src/index';
import {
  DEFAULT_STORAGE_BUDGET_BYTES,
  HttpPackTransport,
  MemoryPackStorage,
  RemoteAssetClient,
  defaultPackFileUrl,
  defaultPackManifestUrl,
  formatSha256Checksum,
  parsePackManifest,
  serializePackManifest,
  utf8Decode,
} from '../packages/remote-assets/src/index';
import type {
  FetchInitLike,
  FetchLike,
  FetchResponseLike,
  HttpPackTransportOptions,
  RemoteAssetClientOptions,
} from '../packages/remote-assets/src/index';
import {
  FakePackTransport,
  TEST_ASSET_VERSION,
  TEST_BASE_URL,
  TEST_ENGINE_VERSION,
  bytesOf,
  createPackFixture,
  registerPack,
} from './remote-assets-helpers';
import type { PackFixture } from './remote-assets-helpers';

function expectOk<T>(result: ServiceResult<T>): T {
  if (!result.ok) {
    throw new Error(`Expected ok, got ${result.error.code}: ${result.error.message}`);
  }
  return result.value;
}

function expectError<T>(result: ServiceResult<T>): ServiceError {
  if (result.ok) throw new Error('Expected error result, got ok');
  return result.error;
}

function makeClient(
  transport: FakePackTransport,
  storage: MemoryPackStorage,
  options: Partial<RemoteAssetClientOptions> = {},
): RemoteAssetClient {
  return new RemoteAssetClient({
    transport,
    storage,
    engineVersion: TEST_ENGINE_VERSION,
    assetVersion: TEST_ASSET_VERSION,
    baseUrl: TEST_BASE_URL,
    ...options,
  });
}

function basicFixture(packId = 'pack-1'): PackFixture {
  return createPackFixture(packId, [
    { path: 'files/player.png', data: bytesOf('PNGDATA-1234') },
    { path: 'files/level.json', data: bytesOf('{"level":1}') },
  ]);
}

function collectProgress(): { readonly events: ServiceProgress[]; readonly onProgress: (p: ServiceProgress) => void } {
  const events: ServiceProgress[] = [];
  return {
    events,
    onProgress: (progress: ServiceProgress) => {
      events.push(progress);
    },
  };
}

function manifestUrl(packId = 'pack-1'): string {
  return defaultPackManifestUrl(TEST_BASE_URL, packId);
}

function fileUrl(packId: string, path: string): string {
  return defaultPackFileUrl(TEST_BASE_URL, packId, path);
}

describe('RemoteAssetClient 构造校验与能力声明', () => {
  test('构造参数校验：版本非空、预算、分块、URL 配置、回调函数', () => {
    const transport = new FakePackTransport();
    const storage = new MemoryPackStorage();
    const base = {
      transport,
      storage,
      engineVersion: TEST_ENGINE_VERSION,
      assetVersion: TEST_ASSET_VERSION,
      baseUrl: TEST_BASE_URL,
    };

    expect(() => new RemoteAssetClient({ ...base, engineVersion: '' })).toThrow(TypeError);
    expect(() => new RemoteAssetClient({ ...base, engineVersion: '   ' })).toThrow(TypeError);
    expect(() => new RemoteAssetClient({ ...base, assetVersion: '' })).toThrow(TypeError);
    expect(() => new RemoteAssetClient({ ...base, storageBudgetBytes: -1 })).toThrow(RangeError);
    expect(() => new RemoteAssetClient({ ...base, storageBudgetBytes: 1.5 })).toThrow(RangeError);
    expect(() => new RemoteAssetClient({ ...base, rangeChunkBytes: 0 })).toThrow(RangeError);
    expect(() => new RemoteAssetClient({ ...base, rangeChunkBytes: Number.NaN })).toThrow(RangeError);
    expect(() => new RemoteAssetClient({ ...base, baseUrl: '  ' })).toThrow(TypeError);
    expect(
      () =>
        new RemoteAssetClient({
          transport,
          storage,
          engineVersion: TEST_ENGINE_VERSION,
          assetVersion: TEST_ASSET_VERSION,
        }),
    ).toThrow(TypeError);
    expect(
      () =>
        new RemoteAssetClient({
          ...base,
          onProgress: 'nope' as unknown as (p: ServiceProgress) => void,
        }),
    ).toThrow(TypeError);
    expect(
      () =>
        new RemoteAssetClient({
          ...base,
          fileUrl: 'nope' as unknown as () => string,
        }),
    ).toThrow(TypeError);

    const custom = new RemoteAssetClient({
      transport,
      storage,
      engineVersion: TEST_ENGINE_VERSION,
      assetVersion: TEST_ASSET_VERSION,
      manifestUrl: (packId) => `https://m/${packId}`,
      fileUrl: (packId, path) => `https://f/${packId}/${path}`,
    });
    expect(custom.budget).toEqual({
      totalBytes: DEFAULT_STORAGE_BUDGET_BYTES,
      usedBytes: 0,
    });
    const customBudget = new RemoteAssetClient({ ...base, storageBudgetBytes: 123 });
    expect(customBudget.budget).toEqual({ totalBytes: 123, usedBytes: 0 });
  });

  test('caps 如实反映 transport/storage 能力组合', () => {
    const all = makeClient(new FakePackTransport({ supportsRange: true }), new MemoryPackStorage());
    expect(all.caps.remotePack).toEqual({ status: 'available' });
    expect(all.caps.resume).toEqual({ status: 'available' });
    expect(all.caps.atomicReplace).toEqual({ status: 'available' });

    const noRangeTransport = makeClient(
      new FakePackTransport({ supportsRange: false }),
      new MemoryPackStorage(),
    );
    expect(noRangeTransport.caps.resume).toEqual({
      status: 'unavailable',
      reason: 'NOT_SUPPORTED',
      detail: 'resume requires transport.supportsRange and storage.supportsAppend',
    });
    expect(noRangeTransport.caps.atomicReplace).toEqual({ status: 'available' });

    const noAppendStorage = makeClient(
      new FakePackTransport({ supportsRange: true }),
      new MemoryPackStorage({ supportsAppend: false }),
    );
    expect(noAppendStorage.caps.resume.status).toBe('unavailable');

    const noAtomicStorage = makeClient(
      new FakePackTransport({ supportsRange: true }),
      new MemoryPackStorage({ supportsAtomicReplace: false }),
    );
    expect(noAtomicStorage.caps.atomicReplace).toEqual({
      status: 'unavailable',
      reason: 'NOT_SUPPORTED',
      detail: 'storage.supportsAtomicReplace is false',
    });

    const bothFalse = makeClient(
      new FakePackTransport({ supportsRange: false }),
      new MemoryPackStorage({ supportsAppend: false, supportsAtomicReplace: false }),
    );
    expect(bothFalse.caps.resume.status).toBe('unavailable');
    expect(bothFalse.caps.atomicReplace.status).toBe('unavailable');
  });

  test('atomicReplace 不支持时 fetchPack 返回 CAPABILITY_UNAVAILABLE 且不请求/不写存储', async () => {
    const fixture = basicFixture();
    const transport = new FakePackTransport();
    registerPack(transport, fixture);
    const storage = new MemoryPackStorage({ supportsAtomicReplace: false });
    const client = makeClient(transport, storage);
    const error = expectError(await client.fetchPack('pack-1'));
    expect(error.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(error.details).toEqual({
      packId: 'pack-1',
      capability: 'atomicReplace',
      reason: 'atomic-replace-unsupported',
    });
    expect(transport.requests).toHaveLength(0);
    expect(storage.operations).toHaveLength(0);
  });
});

describe('URL 约定', () => {
  test('默认 manifest/file URL 逐段编码并处理后缀斜杠', () => {
    expect(defaultPackManifestUrl('https://cdn.example/game/', 'pack-1')).toBe(
      'https://cdn.example/game/packs/pack-1/manifest.json',
    );
    expect(defaultPackFileUrl('https://cdn.example/game///', 'pack-1', 'files/角色 1.png')).toBe(
      'https://cdn.example/game/packs/pack-1/files/%E8%A7%92%E8%89%B2%201.png',
    );
    expect(defaultPackManifestUrl('', 'pack-1')).toBe('/packs/pack-1/manifest.json');
    expect(defaultPackFileUrl('https://cdn', 'p1', 'files/a.png')).toBe(
      'https://cdn/packs/p1/files/a.png',
    );
  });

  test('默认 URL 与自定义 builder 均可驱动 fetchPack', async () => {
    const fixture = basicFixture();
    const transport = new FakePackTransport();
    registerPack(transport, fixture);
    const storage = new MemoryPackStorage();
    const client = makeClient(transport, storage);
    expectOk(await client.fetchPack('pack-1'));
    expect(transport.requests[0]?.url).toBe(manifestUrl());
    expect(transport.requests[1]?.url).toBe(fileUrl('pack-1', 'files/player.png'));

    // 自定义 URL builder（不提供 baseUrl）
    const customTransport = new FakePackTransport();
    const customStorage = new MemoryPackStorage();
    const mUrl = 'https://custom.example/manifest/pack-1';
    const fPrefix = 'https://custom.example/files/pack-1/';
    customTransport.setBody(mUrl, bytesOf(fixture.manifestJson));
    for (const [path, data] of fixture.files) {
      customTransport.setBody(`${fPrefix}${path}`, data);
    }
    const custom = new RemoteAssetClient({
      transport: customTransport,
      storage: customStorage,
      engineVersion: TEST_ENGINE_VERSION,
      assetVersion: TEST_ASSET_VERSION,
      manifestUrl: (packId) => `https://custom.example/manifest/${packId}`,
      fileUrl: (packId, path) => `https://custom.example/files/${packId}/${path}`,
    });
    const result = expectOk(await custom.fetchPack('pack-1'));
    expect(result.source).toBe('downloaded');
    expect(customTransport.requests.every((request) => request.url.startsWith('https://custom.example/'))).toBe(true);
  });
});

describe('成功流程 / hasPack / already-present', () => {
  test('下载 → 校验 → 原子替换 → ready/downloaded，进度真实且最终 loaded=total', async () => {
    const fixture = basicFixture();
    const transport = new FakePackTransport();
    registerPack(transport, fixture);
    const storage = new MemoryPackStorage();
    const client = makeClient(transport, storage, { onProgress: undefined });
    const progress = collectProgress();

    const result = expectOk(await client.fetchPack('pack-1', { onProgress: progress.onProgress }));
    expect(result.status).toBe('ready');
    expect(result.source).toBe('downloaded');
    expect(result.manifest).toEqual(fixture.manifest);

    // 默认 Range 分块（chunk 64KiB > 文件大小），每个文件一次 Range 请求。
    expect(transport.requests.map((request) => request.url)).toEqual([
      manifestUrl(),
      fileUrl('pack-1', 'files/player.png'),
      fileUrl('pack-1', 'files/level.json'),
    ]);
    expect(transport.requests[1]?.range).toEqual({ start: 0, end: 11 });
    expect(transport.requests[1]?.rangeHeader).toBe('bytes=0-11');
    expect(transport.requests[2]?.range).toEqual({ start: 0, end: 10 });

    // 存储布局：packs/<packId>/manifest.json + 文件；无 .incoming 残留。
    expect(await storage.list('')).toEqual([
      'packs/pack-1/files/level.json',
      'packs/pack-1/files/player.png',
      'packs/pack-1/manifest.json',
    ]);
    expect(await storage.read('packs/pack-1/files/player.png')).toEqual(bytesOf('PNGDATA-1234'));
    const storedManifestRaw = await storage.read('packs/pack-1/manifest.json');
    const storedManifest = parsePackManifest(utf8Decode(storedManifestRaw ?? new Uint8Array(0)), 'pack-1');
    expect(storedManifest.ok).toBe(true);
    if (storedManifest.ok) expect(storedManifest.manifest).toEqual(fixture.manifest);
    expect(await storage.list('packs/pack-1/.incoming/')).toEqual([]);

    // 进度：单调、total 真实、最后一个事件 loaded=total 且只出现一次。
    expect(progress.events).toEqual([
      { loaded: 12, total: 23 },
      { loaded: 23, total: 23 },
    ]);
    for (let i = 1; i < progress.events.length; i += 1) {
      expect(progress.events[i]!.loaded).toBeGreaterThanOrEqual(progress.events[i - 1]!.loaded);
    }
    expect(progress.events.filter((event) => event.loaded === 23)).toHaveLength(1);

    expect(client.budget).toEqual({ totalBytes: DEFAULT_STORAGE_BUDGET_BYTES, usedBytes: 23 });

    // hasPack 完整校验。
    const presence = expectOk(await client.hasPack('pack-1'));
    expect(presence).toEqual({ present: true, manifest: fixture.manifest });

    // 再次 fetchPack：already-present，不下载、无进度。
    transport.clearRequests();
    const secondProgress = collectProgress();
    const second = expectOk(await client.fetchPack('pack-1', { onProgress: secondProgress.onProgress }));
    expect(second).toEqual({
      status: 'ready',
      manifest: fixture.manifest,
      source: 'already-present',
    });
    // 仅重新拉取 manifest 做一致性比较；不下载任何文件、不修改存储、不触发进度。
    expect(transport.requests.map((request) => request.url)).toEqual([manifestUrl()]);
    expect(secondProgress.events).toEqual([]);
    expect(client.budget.usedBytes).toBe(23);
  });

  test('空包（files: []）成功：只有 manifest.json，零字节预算与 {0,0} 最终进度', async () => {
    const fixture = createPackFixture('empty-pack', []);
    const transport = new FakePackTransport();
    registerPack(transport, fixture);
    const storage = new MemoryPackStorage();
    const client = makeClient(transport, storage);
    const progress = collectProgress();
    const result = expectOk(await client.fetchPack('empty-pack', { onProgress: progress.onProgress }));
    expect(result.source).toBe('downloaded');
    expect(transport.requests.map((request) => request.url)).toEqual([manifestUrl('empty-pack')]);
    expect(await storage.list('packs/empty-pack/')).toEqual(['packs/empty-pack/manifest.json']);
    expect(client.budget.usedBytes).toBe(0);
    expect(progress.events).toEqual([{ loaded: 0, total: 0 }]);
    expect(expectOk(await client.hasPack('empty-pack'))).toEqual({
      present: true,
      manifest: fixture.manifest,
    });
  });

  test('hasPack：不存在返回 present:false；损坏/缺文件/校验和错/manifest 损坏/不同 packId 视为 false 且不删除文件', async () => {
    const fixture = basicFixture();
    const transport = new FakePackTransport();
    registerPack(transport, fixture);
    const storage = new MemoryPackStorage();
    const client = makeClient(transport, storage);
    expect(expectOk(await client.hasPack('pack-1'))).toEqual({ present: false });
    expect(expectError(await client.hasPack('')).code).toBe('INVALID_ARGUMENT');
    expect(expectError(await client.hasPack('../x')).code).toBe('INVALID_ARGUMENT');

    expectOk(await client.fetchPack('pack-1'));
    expect((expectOk(await client.hasPack('pack-1'))).present).toBe(true);

    // 内容损坏（同大小）
    const original = bytesOf('PNGDATA-1234');
    await storage.write('packs/pack-1/files/player.png', bytesOf('XXXXXXXXXXXX'));
    expect(expectOk(await client.hasPack('pack-1'))).toEqual({ present: false });
    // 不删除损坏文件
    expect(await storage.read('packs/pack-1/files/player.png')).not.toBeNull();

    // 修复内容但改变大小
    await storage.write('packs/pack-1/files/player.png', bytesOf('short'));
    expect((expectOk(await client.hasPack('pack-1'))).present).toBe(false);
    await storage.write('packs/pack-1/files/player.png', original);
    expect((expectOk(await client.hasPack('pack-1'))).present).toBe(true);

    // 缺文件
    await storage.remove('packs/pack-1/files/level.json');
    expect((expectOk(await client.hasPack('pack-1'))).present).toBe(false);
    await storage.write('packs/pack-1/files/level.json', bytesOf('{"level":1}'));
    expect((expectOk(await client.hasPack('pack-1'))).present).toBe(true);

    // manifest 损坏 / packId 不匹配
    await storage.write('packs/pack-1/manifest.json', bytesOf('{oops'));
    expect((expectOk(await client.hasPack('pack-1'))).present).toBe(false);
    const otherManifest = { ...fixture.manifest, packId: 'other-pack' };
    await storage.write('packs/pack-1/manifest.json', bytesOf(serializePackManifest(otherManifest)));
    expect((expectOk(await client.hasPack('pack-1'))).present).toBe(false);
  });

  test('本地 corrupt 包（同 manifest 但文件损坏）fetchPack 重新下载替换并修复 hasPack', async () => {
    const fixture = basicFixture();
    const transport = new FakePackTransport();
    registerPack(transport, fixture);
    const storage = new MemoryPackStorage();
    const client = makeClient(transport, storage, { storageBudgetBytes: 23 });
    expectOk(await client.fetchPack('pack-1'));
    await storage.write('packs/pack-1/files/player.png', bytesOf('CORRUPTED!!!'));
    expect((expectOk(await client.hasPack('pack-1'))).present).toBe(false);

    transport.clearRequests();
    const result = expectOk(await client.fetchPack('pack-1'));
    expect(result.source).toBe('downloaded');
    expect(await storage.read('packs/pack-1/files/player.png')).toEqual(bytesOf('PNGDATA-1234'));
    expect((expectOk(await client.hasPack('pack-1'))).present).toBe(true);
    expect(client.budget.usedBytes).toBe(23);
    expect(await storage.list('packs/pack-1/.incoming/')).toEqual([]);
  });

  test('hasPack 只报告本地持有，不按当前客户端版本拒绝；存储读失败返回 INTERNAL', async () => {
    const fixture = basicFixture();
    const transport = new FakePackTransport();
    registerPack(transport, fixture);
    const storage = new MemoryPackStorage();
    const client = makeClient(transport, storage);
    expectOk(await client.fetchPack('pack-1'));

    const newer = makeClient(new FakePackTransport(), storage, {
      engineVersion: 'engine-2.0.0',
      assetVersion: 'asset-2.0.0',
    });
    const presence = expectOk(await newer.hasPack('pack-1'));
    expect(presence).toEqual({ present: true, manifest: fixture.manifest });
    if (presence.present) {
      expect(presence.manifest.engineVersion).toBe(TEST_ENGINE_VERSION);
    }

    storage.injectFailure({ operation: 'read', pathPrefix: 'packs/pack-1/manifest.json' });
    const error = expectError(await newer.hasPack('pack-1'));
    expect(error.code).toBe('INTERNAL');
    expect(error.details?.storageCode).toBe('INJECTED_FAILURE');
    expect(error.platformCode).toBe('INJECTED_FAILURE');
  });
});

describe('Storage Budget / refreshBudget / evictPack', () => {
  test('超预算在下载前拒绝：不下载文件、不写存储、旧包保留', async () => {
    const fixture = basicFixture();
    const transport = new FakePackTransport();
    registerPack(transport, fixture);
    const storage = new MemoryPackStorage();
    const client = makeClient(transport, storage, { storageBudgetBytes: 20 });

    const error = expectError(await client.fetchPack('pack-1'));
    expect(error.code).toBe('PACK_STORAGE_BUDGET_EXCEEDED');
    expect(error.details).toMatchObject({
      packId: 'pack-1',
      requiredBytes: 23,
      availableBytes: 20,
      totalBytes: 20,
      usedBytes: 0,
    });
    // 仅读取 manifest；文件未请求。
    expect(transport.requests.map((request) => request.url)).toEqual([manifestUrl()]);
    expect(await storage.list('')).toEqual([]);
    expect(client.budget.usedBytes).toBe(0);

    // 多个包累计超限；evict 释放后可以下载
    const transport2 = new FakePackTransport();
    const storage2 = new MemoryPackStorage();
    const client2 = makeClient(transport2, storage2, { storageBudgetBytes: 28 });
    const packA = basicFixture('pack-a'); // 23 bytes
    const packB = createPackFixture('pack-b', [{ path: 'files/b.bin', data: bytesOf('B-PACK') }]); // 6 bytes
    registerPack(transport2, packA);
    registerPack(transport2, packB);
    expectOk(await client2.fetchPack('pack-a'));
    expect(client2.budget.usedBytes).toBe(23);
    transport2.clearRequests();

    const budgetError = expectError(await client2.fetchPack('pack-b'));
    expect(budgetError.code).toBe('PACK_STORAGE_BUDGET_EXCEEDED');
    expect(budgetError.details).toMatchObject({
      packId: 'pack-b',
      requiredBytes: 6,
      availableBytes: 5,
      totalBytes: 28,
      usedBytes: 23,
    });
    expect(transport2.requests.map((request) => request.url)).toEqual([manifestUrl('pack-b')]);
    expect((expectOk(await client2.hasPack('pack-a'))).present).toBe(true);
    expect((expectOk(await client2.hasPack('pack-b'))).present).toBe(false);

    expect(expectOk(await client2.evictPack('pack-a'))).toBeUndefined();
    expect(client2.budget.usedBytes).toBe(0);
    expect((expectOk(await client2.hasPack('pack-a'))).present).toBe(false);
    expect(transport2.countRequests(fileUrl('pack-a', 'files/player.png'))).toBe(0);
    expectOk(await client2.fetchPack('pack-b'));
    expect(client2.budget.usedBytes).toBe(6);
    expect((expectOk(await client2.hasPack('pack-b'))).present).toBe(true);
  });

  test('替换同 packId 时预算扣除旧包字节；超限则保留旧包', async () => {
    const oldFixture = createPackFixture('pack-1', [
      { path: 'files/player.png', data: bytesOf('OLD-PLAYER-DATA-1234') }, // 20
      { path: 'files/level.json', data: bytesOf('{"l":0}') }, // 7 => 27
    ]);
    const newFixture = createPackFixture('pack-1', [
      { path: 'files/player.png', data: bytesOf('NEW-PLAYER') }, // 10
      { path: 'files/level.json', data: bytesOf('{"l":1}') }, // 7 => 17
    ]);
    const transport = new FakePackTransport();
    registerPack(transport, oldFixture);
    const storage = new MemoryPackStorage();
    const client = makeClient(transport, storage, { storageBudgetBytes: 27 });
    expectOk(await client.fetchPack('pack-1'));
    expect(client.budget.usedBytes).toBe(27);
    expect((expectOk(await client.hasPack('pack-1'))).present).toBe(true);

    registerPack(transport, newFixture);
    const result = expectOk(await client.fetchPack('pack-1'));
    expect(result.source).toBe('downloaded');
    expect(result.manifest).toEqual(newFixture.manifest);
    expect(client.budget.usedBytes).toBe(17);
    expect(await storage.read('packs/pack-1/files/player.png')).toEqual(bytesOf('NEW-PLAYER'));

    // 新包超出预算（即使扣除旧包 17）：拒绝且旧包（newFixture）保留。
    const hugeFixture = createPackFixture('pack-1', [
      { path: 'files/player.png', data: new Uint8Array(40).fill(1) },
    ]);
    registerPack(transport, hugeFixture);
    const error = expectError(await client.fetchPack('pack-1'));
    expect(error.code).toBe('PACK_STORAGE_BUDGET_EXCEEDED');
    expect(error.details).toMatchObject({ requiredBytes: 40, oldPackBytes: 17 });
    expect((expectOk(await client.hasPack('pack-1'))).present).toBe(true);
    expect(await storage.read('packs/pack-1/files/player.png')).toEqual(bytesOf('NEW-PLAYER'));
    expect(client.budget.usedBytes).toBe(17);
    expect(await storage.list('packs/pack-1/.incoming/')).toEqual([]);
  });

  test('refreshBudget 扫描已有存储恢复用量（忽略 .incoming 与 manifest.json）', async () => {
    const fixture = basicFixture();
    const transport = new FakePackTransport();
    registerPack(transport, fixture);
    const storage = new MemoryPackStorage();
    const client1 = makeClient(transport, storage);
    expectOk(await client1.fetchPack('pack-1'));
    await storage.write('packs/pack-1/.incoming/files/partial.bin', new Uint8Array(100));

    const client2 = makeClient(new FakePackTransport(), storage);
    expect(client2.budget.usedBytes).toBe(0);
    const refreshed = expectOk(await client2.refreshBudget());
    expect(refreshed).toEqual({ totalBytes: DEFAULT_STORAGE_BUDGET_BYTES, usedBytes: 23 });
    expect(client2.budget.usedBytes).toBe(23);

    // 刷新后替换/驱逐的预算口径正确。
    expectOk(await client2.evictPack('pack-1'));
    expect(client2.budget.usedBytes).toBe(0);
    expect(await storage.list('packs/')).toEqual([]);

    // 存储失败映射为 INTERNAL
    storage.injectFailure({ operation: 'list', pathPrefix: 'packs/' });
    const error = expectError(await client2.refreshBudget());
    expect(error.code).toBe('INTERNAL');
  });

  test('evictPack 幂等、校验参数、删除 .incoming、不影响其他包', async () => {
    const transport = new FakePackTransport();
    const storage = new MemoryPackStorage();
    const client = makeClient(transport, storage);
    const a = basicFixture('pack-a');
    const b = createPackFixture('pack-b', [{ path: 'files/b.bin', data: bytesOf('B') }]);
    registerPack(transport, a);
    registerPack(transport, b);
    expectOk(await client.fetchPack('pack-a'));
    expectOk(await client.fetchPack('pack-b'));
    expect(client.budget.usedBytes).toBe(24);

    await storage.write('packs/pack-a/.incoming/files/partial.bin', bytesOf('partial'));
    expect(expectOk(await client.evictPack('pack-a'))).toBeUndefined();
    expect(await storage.list('packs/pack-a/')).toEqual([]);
    expect((expectOk(await client.hasPack('pack-a'))).present).toBe(false);
    expect((expectOk(await client.hasPack('pack-b'))).present).toBe(true);
    expect(client.budget.usedBytes).toBe(1);

    // 幂等
    expect(expectOk(await client.evictPack('pack-a'))).toBeUndefined();
    expect(expectError(await client.evictPack('')).code).toBe('INVALID_ARGUMENT');
    expect(expectError(await client.evictPack('a/b')).code).toBe('INVALID_ARGUMENT');
  });
});

describe('版本不匹配回退', () => {
  test('engineVersion / assetVersion 不匹配返回 PACK_VERSION_MISMATCH，不下载且保留旧本地包', async () => {
    const oldFixture = basicFixture();
    const transport = new FakePackTransport();
    registerPack(transport, oldFixture);
    const storage = new MemoryPackStorage();
    const client = makeClient(transport, storage);
    expectOk(await client.fetchPack('pack-1'));
    const before = storage.snapshot();

    for (const [engineVersion, assetVersion, key] of [
      ['engine-2.0.0', TEST_ASSET_VERSION, 'engineVersion'],
      [TEST_ENGINE_VERSION, 'asset-2.0.0', 'assetVersion'],
    ] as const) {
      const remote = createPackFixture(
        'pack-1',
        [{ path: 'files/player.png', data: bytesOf('NEW') }],
        { engineVersion, assetVersion },
      );
      transport.setBody(manifestUrl(), bytesOf(remote.manifestJson));
      transport.clearRequests();
      const error = expectError(await client.fetchPack('pack-1'));
      expect(error.code).toBe('PACK_VERSION_MISMATCH');
      expect(error.details).toEqual({
        packId: 'pack-1',
        expected: { engineVersion: TEST_ENGINE_VERSION, assetVersion: TEST_ASSET_VERSION },
        actual: { engineVersion, assetVersion },
      });
      expect(transport.requests.map((request) => request.url)).toEqual([manifestUrl()]);
      expect(storage.snapshot()).toEqual(before);
      expect(client.budget.usedBytes).toBe(23);
      // hasPack 仍报告旧本地包（不修改）
      const presence = expectOk(await client.hasPack('pack-1'));
      expect(presence.present).toBe(true);
      if (presence.present) {
        expect(presence.manifest[key]).toBe(
          key === 'engineVersion' ? TEST_ENGINE_VERSION : TEST_ASSET_VERSION,
        );
      }
    }
  });

  test('无本地包时版本不匹配：不创建 .incoming、不写存储', async () => {
    const remote = createPackFixture(
      'pack-1',
      [{ path: 'files/a.bin', data: bytesOf('A') }],
      { engineVersion: 'other-engine' },
    );
    const transport = new FakePackTransport();
    registerPack(transport, remote);
    const storage = new MemoryPackStorage();
    const client = makeClient(transport, storage);
    const error = expectError(await client.fetchPack('pack-1'));
    expect(error.code).toBe('PACK_VERSION_MISMATCH');
    expect(storage.operations).toHaveLength(0);
    expect(await storage.list('')).toEqual([]);
  });
});

describe('校验和失败回滚与原子替换失败', () => {
  test('校验和不匹配：清理 .incoming、后续文件不下载、无半成品、修复后重试成功', async () => {
    const fixture = createPackFixture('pack-1', [
      { path: 'files/a.bin', data: bytesOf('AAAA') },
      { path: 'files/b.bin', data: bytesOf('BBBB') },
      { path: 'files/c.bin', data: bytesOf('CCCC') },
    ]);
    const transport = new FakePackTransport();
    registerPack(transport, fixture);
    transport.setBody(fileUrl('pack-1', 'files/b.bin'), bytesOf('XXXX'));
    const storage = new MemoryPackStorage();
    const client = makeClient(transport, storage);
    const progress = collectProgress();

    const error = expectError(
      await client.fetchPack('pack-1', { onProgress: progress.onProgress }),
    );
    expect(error.code).toBe('PACK_CHECKSUM_MISMATCH');
    expect(error.details).toMatchObject({
      packId: 'pack-1',
      path: 'files/b.bin',
      expected: formatSha256Checksum(bytesOf('BBBB')),
      actual: formatSha256Checksum(bytesOf('XXXX')),
      sizeBytes: 4,
    });
    expect(transport.countRequests(fileUrl('pack-1', 'files/c.bin'))).toBe(0);
    expect(await storage.list('')).toEqual([]);
    expect(await storage.list('packs/pack-1/.incoming/')).toEqual([]);
    expect(client.budget.usedBytes).toBe(0);
    expect((expectOk(await client.hasPack('pack-1'))).present).toBe(false);
    expect(progress.events.some((event) => event.loaded === 12)).toBe(false);

    // 修复后重试成功
    transport.setBody(fileUrl('pack-1', 'files/b.bin'), bytesOf('BBBB'));
    const result = expectOk(await client.fetchPack('pack-1'));
    expect(result.source).toBe('downloaded');
    expect((expectOk(await client.hasPack('pack-1'))).present).toBe(true);
    expect(client.budget.usedBytes).toBe(12);
    expect(await storage.list('packs/pack-1/.incoming/')).toEqual([]);
  });

  test('已有旧包时校验失败：旧已安装包与预算保持不变，.incoming 清理', async () => {
    const oldFixture = createPackFixture('pack-1', [
      { path: 'files/a.bin', data: bytesOf('OLD') },
    ]);
    const transport = new FakePackTransport();
    registerPack(transport, oldFixture);
    const storage = new MemoryPackStorage();
    const client = makeClient(transport, storage);
    expectOk(await client.fetchPack('pack-1'));
    const oldSnapshot = await storage.read('packs/pack-1/files/a.bin');

    const newFixture = createPackFixture('pack-1', [
      { path: 'files/a.bin', data: bytesOf('NEW-12345') }, // 9
    ]);
    registerPack(transport, newFixture);
    transport.setBody(fileUrl('pack-1', 'files/a.bin'), bytesOf('CORRUPT-1')); // 9 same size
    const error = expectError(await client.fetchPack('pack-1'));
    expect(error.code).toBe('PACK_CHECKSUM_MISMATCH');
    expect(await storage.read('packs/pack-1/files/a.bin')).toEqual(oldSnapshot);
    expect(await storage.list('packs/pack-1/.incoming/')).toEqual([]);
    const presence = expectOk(await client.hasPack('pack-1'));
    expect(presence).toEqual({ present: true, manifest: oldFixture.manifest });
    expect(client.budget.usedBytes).toBe(3);

    transport.setBody(fileUrl('pack-1', 'files/a.bin'), bytesOf('NEW-12345'));
    const result = expectOk(await client.fetchPack('pack-1'));
    expect(result.manifest).toEqual(newFixture.manifest);
    expect(client.budget.usedBytes).toBe(9);
  });

  test('文件大小不符（短 body）→ PACK_CHECKSUM_MISMATCH 并清理', async () => {
    const fixture = createPackFixture('pack-1', [
      { path: 'files/a.bin', data: bytesOf('1234567890') },
    ]);
    const transport = new FakePackTransport({ supportsRange: false });
    registerPack(transport, fixture);
    transport.setBody(fileUrl('pack-1', 'files/a.bin'), bytesOf('12345'));
    const storage = new MemoryPackStorage();
    const client = makeClient(transport, storage);
    const error = expectError(await client.fetchPack('pack-1'));
    expect(error.code).toBe('PACK_CHECKSUM_MISMATCH');
    expect(error.details).toMatchObject({
      path: 'files/a.bin',
      sizeBytes: 10,
      actualSize: 5,
    });
    expect(await storage.list('')).toEqual([]);
  });

  test('原子 renamePrefix 失败：返回 INTERNAL、清理 staging、旧包保留；重试成功', async () => {
    const oldFixture = createPackFixture('pack-1', [
      { path: 'files/a.bin', data: bytesOf('OLD') },
    ]);
    const transport = new FakePackTransport();
    registerPack(transport, oldFixture);
    const storage = new MemoryPackStorage();
    const client = makeClient(transport, storage);
    expectOk(await client.fetchPack('pack-1'));

    const newFixture = createPackFixture('pack-1', [
      { path: 'files/a.bin', data: bytesOf('NEW-DATA') },
    ]);
    registerPack(transport, newFixture);
    storage.injectFailure({
      operation: 'renamePrefix',
      pathPrefix: 'packs/pack-1/.incoming/',
      message: 'rename exploded',
    });
    const error = expectError(await client.fetchPack('pack-1'));
    expect(error.code).toBe('INTERNAL');
    expect(error.details).toMatchObject({
      packId: 'pack-1',
      stage: 'atomic-replace',
      storageCode: 'INJECTED_FAILURE',
    });
    expect(error.platformMessage).toContain('rename exploded');
    expect(await storage.read('packs/pack-1/files/a.bin')).toEqual(bytesOf('OLD'));
    expect(await storage.list('packs/pack-1/')).toEqual([
      'packs/pack-1/files/a.bin',
      'packs/pack-1/manifest.json',
    ]);
    expect(client.budget.usedBytes).toBe(3);
    expect((expectOk(await client.hasPack('pack-1'))).present).toBe(true);

    const retry = expectOk(await client.fetchPack('pack-1'));
    expect(retry.source).toBe('downloaded');
    expect(await storage.read('packs/pack-1/files/a.bin')).toEqual(bytesOf('NEW-DATA'));
    expect(client.budget.usedBytes).toBe(8);
  });

  test('staging 写入失败：清理 .incoming 并返回 INTERNAL', async () => {
    const fixture = basicFixture();
    const transport = new FakePackTransport({ supportsRange: false });
    registerPack(transport, fixture);
    const storage = new MemoryPackStorage();
    storage.injectFailure({
      operation: 'write',
      pathPrefix: 'packs/pack-1/.incoming/files/',
      message: 'disk full',
    });
    const client = makeClient(transport, storage);
    const error = expectError(await client.fetchPack('pack-1'));
    expect(error.code).toBe('INTERNAL');
    expect(error.details).toMatchObject({ storageCode: 'INJECTED_FAILURE' });
    expect(await storage.list('')).toEqual([]);
    expect((expectOk(await client.hasPack('pack-1'))).present).toBe(false);
  });
});

describe('错误映射与参数校验', () => {
  test('manifest 404/410 → PACK_NOT_FOUND；500/网络异常 → NETWORK_FAILED 保留原始信息', async () => {
    const transport = new FakePackTransport();
    const storage = new MemoryPackStorage();
    const client = makeClient(transport, storage);

    const notFound = expectError(await client.fetchPack('pack-1'));
    expect(notFound.code).toBe('PACK_NOT_FOUND');
    expect(notFound.details).toMatchObject({ packId: 'pack-1', url: manifestUrl(), status: 404 });

    transport.setBody(manifestUrl(), new Uint8Array(0), { status: 410 });
    expect(expectError(await client.fetchPack('pack-1')).code).toBe('PACK_NOT_FOUND');

    transport.setBody(manifestUrl(), new Uint8Array(0), { status: 500 });
    const serverError = expectError(await client.fetchPack('pack-1'));
    expect(serverError.code).toBe('NETWORK_FAILED');
    expect(serverError.platformCode).toBe(500);
    expect(serverError.platformMessage).toBe('HTTP 500');
    expect(serverError.details).toMatchObject({ url: manifestUrl(), stage: 'manifest', status: 500 });

    const networkError = Object.assign(new Error('socket reset'), { code: 'ECONNRESET' });
    transport.clearRequests();
    transport.clearFailures();
    transport.injectFailure({ urlPrefix: manifestUrl(), error: networkError });
    const failed = expectError(await client.fetchPack('pack-1'));
    expect(failed.code).toBe('NETWORK_FAILED');
    expect(failed.platformCode).toBe('ECONNRESET');
    expect(failed.platformMessage).toBe('socket reset');
    expect(failed.details).toMatchObject({ url: manifestUrl(), stage: 'manifest' });

    transport.clearFailures();
    transport.injectFailure({ urlPrefix: manifestUrl(), error: 'plain failure' });
    const plain = expectError(await client.fetchPack('pack-1'));
    expect(plain.code).toBe('NETWORK_FAILED');
    expect(plain.platformCode).toBe('UNKNOWN');
    expect(plain.platformMessage).toBe('plain failure');
    expect(storage.operations).toHaveLength(0);
  });

  test('文件 404 / 500 错误映射；HTTP 状态保留在 platformCode', async () => {
    const fixture = basicFixture();
    for (const [status, expectedCode] of [
      [404, 'PACK_NOT_FOUND'],
      [500, 'NETWORK_FAILED'],
    ] as const) {
      const transport = new FakePackTransport();
      registerPack(transport, fixture);
      transport.setBody(fileUrl('pack-1', 'files/player.png'), new Uint8Array(0), { status });
      const storage = new MemoryPackStorage();
      const client = makeClient(transport, storage);
      const error = expectError(await client.fetchPack('pack-1'));
      expect(error.code).toBe(expectedCode);
      if (status === 500) {
        expect(error.platformCode).toBe(500);
        expect(error.platformMessage).toBe('HTTP 500');
      }
      expect(error.details).toMatchObject({ path: 'files/player.png', status });
    }
  });

  test('非法 manifest（JSON / 路径越界 / 重复 / 坏 checksum 算法 / 坏 size / packId 不匹配）→ INVALID_ARGUMENT 且不触碰存储', async () => {
    const fixture = basicFixture();
    const badManifests: readonly [string, string][] = [
      ['{not json', 'invalid-json'],
      [JSON.stringify({ ...fixture.manifest, files: [{ path: '../evil', sizeBytes: 1, checksum: fixture.manifest.files[0]?.checksum }] }), 'file-path-invalid'],
      [JSON.stringify({ ...fixture.manifest, files: [fixture.manifest.files[0], fixture.manifest.files[0]] }), 'file-path-duplicate'],
      [JSON.stringify({ ...fixture.manifest, files: [{ path: 'a', sizeBytes: 1, checksum: `md5:${'a'.repeat(32)}` }] }), 'file-checksum-invalid'],
      [JSON.stringify({ ...fixture.manifest, files: [{ path: 'a', sizeBytes: -5, checksum: fixture.manifest.files[0]?.checksum }] }), 'file-size-invalid'],
      [JSON.stringify({ ...fixture.manifest, packId: 'other' }), 'pack-id-mismatch'],
    ];
    for (const [json, reason] of badManifests) {
      const transport = new FakePackTransport();
      registerPack(transport, fixture, { manifestJson: json });
      const storage = new MemoryPackStorage();
      const client = makeClient(transport, storage);
      const error = expectError(await client.fetchPack('pack-1'));
      expect(error.code).toBe('INVALID_ARGUMENT');
      expect(error.details).toMatchObject({ packId: 'pack-1', reason });
      expect(transport.requests).toHaveLength(1);
      expect(storage.operations).toHaveLength(0);
      expect(await storage.list('')).toEqual([]);
    }
  });

  test('非法 packId / options 校验：INVALID_ARGUMENT，不请求', async () => {
    const transport = new FakePackTransport();
    const storage = new MemoryPackStorage();
    const client = makeClient(transport, storage);

    expect(expectError(await client.fetchPack('')).code).toBe('INVALID_ARGUMENT');
    expect(expectError(await client.fetchPack('a/b')).code).toBe('INVALID_ARGUMENT');
    expect(expectError(await client.fetchPack('..')).code).toBe('INVALID_ARGUMENT');
    const badCallback = expectError(
      await client.fetchPack('pack-1', {
        onProgress: 'nope' as unknown as (progress: ServiceProgress) => void,
      }),
    );
    expect(badCallback.code).toBe('INVALID_ARGUMENT');
    expect(badCallback.details).toMatchObject({ option: 'onProgress' });
    const badOptions = expectError(
      await client.fetchPack('pack-1', null as unknown as { onProgress?: () => void }),
    );
    expect(badOptions.code).toBe('INVALID_ARGUMENT');
    expect(transport.requests).toHaveLength(0);
    expect(storage.operations).toHaveLength(0);
  });

  test('进度回调抛错不破坏下载；最终进度仍会送达其他回调（单回调抛错直接忽略）', async () => {
    const fixture = basicFixture();
    const transport = new FakePackTransport();
    registerPack(transport, fixture);
    const storage = new MemoryPackStorage();
    let calls = 0;
    const client = makeClient(transport, storage, {
      onProgress: () => {
        calls += 1;
        throw new Error('callback exploded');
      },
    });
    const result = expectOk(await client.fetchPack('pack-1'));
    expect(result.source).toBe('downloaded');
    expect(calls).toBe(2);
    expect((expectOk(await client.hasPack('pack-1'))).present).toBe(true);
  });

  test('非续传路径下 transport 返回 206 视为非法响应（NETWORK_FAILED）', async () => {
    const fixture = createPackFixture('pack-1', [
      { path: 'files/a.bin', data: bytesOf('12345') },
    ]);
    const transport = new FakePackTransport({ supportsRange: false });
    registerPack(transport, fixture);
    transport.setBody(fileUrl('pack-1', 'files/a.bin'), bytesOf('12345'), { status: 206 });
    const storage = new MemoryPackStorage();
    const client = makeClient(transport, storage);
    const error = expectError(await client.fetchPack('pack-1'));
    expect(error.code).toBe('NETWORK_FAILED');
    expect(error.platformCode).toBe(206);
    expect(error.details).toMatchObject({ reason: 'unexpected-partial-response' });
    expect(await storage.list('')).toEqual([]);
  });
});

describe('并发与去重', () => {
  test('同一 packId 并发 fetchPack 共享一次下载，两个回调都收到最终进度', async () => {
    const fixture = createPackFixture('pack-1', [
      { path: 'files/a.bin', data: bytesOf('12345678') }, // 8 bytes, chunk 4 -> 2 chunks
    ]);
    const transport = new FakePackTransport();
    registerPack(transport, fixture);
    const storage = new MemoryPackStorage();
    const client = makeClient(transport, storage, { rangeChunkBytes: 4 });
    const first = collectProgress();
    const second = collectProgress();

    const p1 = client.fetchPack('pack-1', { onProgress: first.onProgress });
    const p2 = client.fetchPack('pack-1', { onProgress: second.onProgress });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(expectOk(r1).source).toBe('downloaded');
    expect(expectOk(r2).source).toBe('downloaded');
    expect(transport.requests.filter((request) => request.url === fileUrl('pack-1', 'files/a.bin'))).toHaveLength(2);
    expect(first.events.at(-1)).toEqual({ loaded: 8, total: 8 });
    expect(second.events.at(-1)).toEqual({ loaded: 8, total: 8 });
    expect(client.budget.usedBytes).toBe(8);
    expect((expectOk(await client.hasPack('pack-1'))).present).toBe(true);
  });

  test('不同 packId 并发请求串行化且互不破坏', async () => {
    const fixtureA = createPackFixture('pack-a', [{ path: 'files/a.bin', data: bytesOf('AAA') }]);
    const fixtureB = createPackFixture('pack-b', [{ path: 'files/b.bin', data: bytesOf('BBBBB') }]);
    const transport = new FakePackTransport();
    registerPack(transport, fixtureA);
    registerPack(transport, fixtureB);
    const storage = new MemoryPackStorage();
    const client = makeClient(transport, storage);
    const [ra, rb] = await Promise.all([client.fetchPack('pack-a'), client.fetchPack('pack-b')]);
    expect(expectOk(ra).source).toBe('downloaded');
    expect(expectOk(rb).source).toBe('downloaded');
    expect(client.budget.usedBytes).toBe(8);
    expect((expectOk(await client.hasPack('pack-a'))).present).toBe(true);
    expect((expectOk(await client.hasPack('pack-b'))).present).toBe(true);
  });
});

describe('HttpPackTransport（fake fetch，结构类型访问）', () => {
  interface FetchCall {
    readonly input: string;
    readonly init: FetchInitLike | undefined;
  }

  function makeResponse(options: {
    readonly status?: number;
    readonly body?: Uint8Array;
    readonly headers?: Readonly<Record<string, string>>;
  }): FetchResponseLike {
    const body = options.body ?? new Uint8Array(0);
    const headerMap = options.headers ?? {};
    return {
      status: options.status ?? 200,
      headers: {
        get: (name: string) => {
          const lower = name.toLowerCase();
          for (const [key, value] of Object.entries(headerMap)) {
            if (key.toLowerCase() === lower) return value;
          }
          return null;
        },
      },
      arrayBuffer: async () => body.slice().buffer,
    };
  }

  test('发送 Range 头、转换 body 与 content-range/content-length', async () => {
    const calls: FetchCall[] = [];
    const fetchImpl: FetchLike = async (input, init) => {
      calls.push({ input, init });
      return makeResponse({
        status: 206,
        body: new Uint8Array([2, 3, 4, 5]),
        headers: { 'Content-Range': 'bytes 2-5/10', 'Content-Length': '4' },
      });
    };
    const transport = new HttpPackTransport({ fetchImpl });
    expect(transport.supportsRange).toBe(true);

    const full = await transport.fetch('https://cdn/x');
    expect(calls[0]).toEqual({ input: 'https://cdn/x', init: undefined });
    expect(full.status).toBe(206);
    expect(full.body).toEqual(new Uint8Array([2, 3, 4, 5]));
    expect(full.headers).toEqual({ contentRange: 'bytes 2-5/10', contentLength: 4 });

    const ranged = await transport.fetch('https://cdn/x', { range: { start: 2, end: 5 } });
    expect(calls[1]).toEqual({
      input: 'https://cdn/x',
      init: { headers: { Range: 'bytes=2-5' } },
    });
    expect(ranged.headers?.contentRange).toBe('bytes 2-5/10');

    await transport.fetch('https://cdn/x', { range: { start: 6 } });
    expect(calls[2]?.init).toEqual({ headers: { Range: 'bytes=6-' } });
  });

  test('非数字 content-length 忽略；网络异常原样抛出；无效 range 抛 RangeError', async () => {
    const fetchImpl: FetchLike = async () =>
      makeResponse({ headers: { 'content-length': 'oops' } });
    const transport = new HttpPackTransport({ fetchImpl });
    const response = await transport.fetch('https://cdn/x');
    expect(response.headers?.contentLength).toBeUndefined();
    expect(response.headers?.contentRange).toBeUndefined();

    const failing = new HttpPackTransport({
      fetchImpl: async () => {
        throw Object.assign(new Error('offline'), { code: 'ECONNREFUSED' });
      },
    });
    await expect(failing.fetch('https://cdn/x')).rejects.toMatchObject({ code: 'ECONNREFUSED' });

    await expect(transport.fetch('https://cdn/x', { range: { start: -1 } })).rejects.toBeInstanceOf(
      RangeError,
    );
    await expect(
      transport.fetch('https://cdn/x', { range: { start: 5, end: 2 } }),
    ).rejects.toBeInstanceOf(RangeError);

    const malformed = new HttpPackTransport({
      fetchImpl: async () => ({ status: 200 } as unknown as FetchResponseLike),
    });
    await expect(malformed.fetch('https://cdn/x')).rejects.toThrow('Invalid HTTP response');
  });

  test('HttpPackTransport 与 RemoteAssetClient 集成完成一次下载', async () => {
    const fixture = basicFixture();
    const bodies = new Map<string, Uint8Array>();
    bodies.set(manifestUrl(), bytesOf(fixture.manifestJson));
    for (const [path, data] of fixture.files) bodies.set(fileUrl('pack-1', path), data);

    const fetchImpl: FetchLike = async (input, init) => {
      const body = bodies.get(input);
      if (body === undefined) return makeResponse({ status: 404 });
      const rangeHeader = init?.headers?.['Range'];
      if (rangeHeader === undefined) return makeResponse({ body });
      const match = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader);
      if (match === null) return makeResponse({ status: 400 });
      const start = Number(match[1]);
      const end = match[2] === '' ? body.length - 1 : Number(match[2]);
      if (start >= body.length) return makeResponse({ status: 416, headers: { 'Content-Range': `bytes */${body.length}` } });
      const slice = body.slice(start, Math.min(end, body.length - 1) + 1);
      return makeResponse({
        status: 206,
        body: slice,
        headers: {
          'Content-Range': `bytes ${start}-${start + slice.length - 1}/${body.length}`,
          'Content-Length': String(slice.length),
        },
      });
    };

    const transport = new HttpPackTransport({ fetchImpl } satisfies HttpPackTransportOptions);
    const storage = new MemoryPackStorage();
    const client = new RemoteAssetClient({
      transport,
      storage,
      engineVersion: TEST_ENGINE_VERSION,
      assetVersion: TEST_ASSET_VERSION,
      baseUrl: TEST_BASE_URL,
      rangeChunkBytes: 4,
    });
    const result = expectOk(await client.fetchPack('pack-1'));
    expect(result.source).toBe('downloaded');
    expect((expectOk(await client.hasPack('pack-1'))).present).toBe(true);
    expect(await storage.list('')).toEqual([
      'packs/pack-1/files/level.json',
      'packs/pack-1/files/player.png',
      'packs/pack-1/manifest.json',
    ]);
  });
});
