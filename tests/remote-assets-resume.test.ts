/**
 * 断点续传（Range 分块 / 206 追加 / 200 忽略 Range / 416 回退 / 非法 Content-Range / 能力降级）测试。
 *
 * fake transport + MemoryPackStorage（等级 1 证据），无真实网络/定时器。
 */

import { describe, expect, test } from 'bun:test';

import type { ServiceProgress, ServiceResult } from '../packages/platform-services/src/index';
import {
  MemoryPackStorage,
  RemoteAssetClient,
  defaultPackFileUrl,
  defaultPackManifestUrl,
} from '../packages/remote-assets/src/index';
import type { PackTransportResponse } from '../packages/remote-assets/src/index';
import {
  FakePackTransport,
  TEST_ASSET_VERSION,
  TEST_BASE_URL,
  TEST_ENGINE_VERSION,
  bytesOf,
  createPackFixture,
} from './remote-assets-helpers';
import type { PackFixture } from './remote-assets-helpers';

const DATA_URL = defaultPackFileUrl(TEST_BASE_URL, 'pack-1', 'files/data.bin');
const MANIFEST_URL = defaultPackManifestUrl(TEST_BASE_URL, 'pack-1');

function expectOk<T>(result: ServiceResult<T>): T {
  if (!result.ok) throw new Error(`Expected ok, got ${result.error.code}: ${result.error.message}`);
  return result.value;
}

function expectError<T>(result: ServiceResult<T>) {
  if (result.ok) throw new Error('Expected error result, got ok');
  return result.error;
}

function dataFixture(packId = 'pack-1', text = '0123456789'): PackFixture {
  return createPackFixture(packId, [{ path: 'files/data.bin', data: bytesOf(text) }]);
}

function makeClient(
  transport: FakePackTransport,
  storage: MemoryPackStorage,
  chunkBytes = 4,
  budget?: number,
): RemoteAssetClient {
  return new RemoteAssetClient({
    transport,
    storage,
    engineVersion: TEST_ENGINE_VERSION,
    assetVersion: TEST_ASSET_VERSION,
    baseUrl: TEST_BASE_URL,
    rangeChunkBytes: chunkBytes,
    ...(budget !== undefined ? { storageBudgetBytes: budget } : {}),
  });
}

function collect(): { readonly events: ServiceProgress[]; readonly onProgress: (p: ServiceProgress) => void } {
  const events: ServiceProgress[] = [];
  return {
    events,
    onProgress: (progress) => {
      events.push(progress);
    },
  };
}

async function seedStaging(
  storage: MemoryPackStorage,
  fixture: PackFixture,
  partialText: string,
  manifestJson = fixture.manifestJson,
): Promise<void> {
  await storage.write('packs/pack-1/.incoming/manifest.json', bytesOf(manifestJson));
  await storage.write('packs/pack-1/.incoming/files/data.bin', bytesOf(partialText));
}

describe('Range 分块断点续传', () => {
  test('多分块 Range 成功：请求区间、Range 头、追加写入、进度单调且最终 loaded=total', async () => {
    const fixture = dataFixture();
    const transport = new FakePackTransport({ supportsRange: true });
    transport.setBody(MANIFEST_URL, bytesOf(fixture.manifestJson));
    transport.setBody(DATA_URL, bytesOf('0123456789'));
    const storage = new MemoryPackStorage();
    const client = makeClient(transport, storage, 4);
    const progress = collect();

    const result = expectOk(await client.fetchPack('pack-1', { onProgress: progress.onProgress }));
    expect(result.source).toBe('downloaded');
    const fileRequests = transport.requests.filter((request) => request.url === DATA_URL);
    expect(fileRequests.map((request) => request.range)).toEqual([
      { start: 0, end: 3 },
      { start: 4, end: 7 },
      { start: 8, end: 9 },
    ]);
    expect(fileRequests.map((request) => request.rangeHeader)).toEqual([
      'bytes=0-3',
      'bytes=4-7',
      'bytes=8-9',
    ]);
    expect(await storage.read('packs/pack-1/files/data.bin')).toEqual(bytesOf('0123456789'));
    expect(await storage.list('packs/pack-1/.incoming/')).toEqual([]);
    expect(progress.events).toEqual([
      { loaded: 4, total: 10 },
      { loaded: 8, total: 10 },
      { loaded: 10, total: 10 },
    ]);
    expect((expectOk(await client.hasPack('pack-1'))).present).toBe(true);
  });

  test('中途网络失败保留 .incoming 供续传（已安装状态无半成品），第二次 fetchPack 从偏移量继续', async () => {
    const fixture = dataFixture();
    const transport = new FakePackTransport({ supportsRange: true });
    transport.setBody(MANIFEST_URL, bytesOf(fixture.manifestJson));
    transport.setBody(DATA_URL, bytesOf('0123456789'));
    const storage = new MemoryPackStorage();
    const client = makeClient(transport, storage, 4);

    transport.injectFailure({
      url: DATA_URL,
      call: 2,
      error: Object.assign(new Error('connection reset'), { code: 'ECONNRESET' }),
    });
    const firstProgress = collect();
    const first = expectError(await client.fetchPack('pack-1', { onProgress: firstProgress.onProgress }));
    expect(first.code).toBe('NETWORK_FAILED');
    expect(first.platformCode).toBe('ECONNRESET');
    expect(first.platformMessage).toBe('connection reset');
    expect(first.details).toMatchObject({ path: 'files/data.bin', url: DATA_URL, offset: 4 });

    // 临时 partial 保留，但不算已安装；预算不计入未安装 partial。
    expect(await storage.stat('packs/pack-1/.incoming/files/data.bin')).toEqual({ size: 4 });
    expect(await storage.list('packs/pack-1/.incoming/')).toEqual([
      'packs/pack-1/.incoming/files/data.bin',
      'packs/pack-1/.incoming/manifest.json',
    ]);
    expect(await storage.stat('packs/pack-1/manifest.json')).toBeNull();
    expect((expectOk(await client.hasPack('pack-1'))).present).toBe(false);
    expect(client.budget.usedBytes).toBe(0);
    expect(firstProgress.events).toEqual([{ loaded: 4, total: 10 }]);

    // 第二次 fetchPack：从已有 4 字节继续。
    transport.clearFailures();
    transport.clearRequests();
    const secondProgress = collect();
    const second = expectOk(await client.fetchPack('pack-1', { onProgress: secondProgress.onProgress }));
    expect(second.source).toBe('downloaded');
    const fileRequests = transport.requests.filter((request) => request.url === DATA_URL);
    expect(fileRequests.map((request) => request.range)).toEqual([
      { start: 4, end: 7 },
      { start: 8, end: 9 },
    ]);
    // 进度从续传起点（4 字节）继续累加：首个事件 loaded = 8。
    expect(secondProgress.events).toEqual([
      { loaded: 8, total: 10 },
      { loaded: 10, total: 10 },
    ]);
    expect(await storage.read('packs/pack-1/files/data.bin')).toEqual(bytesOf('0123456789'));
    expect(await storage.list('packs/pack-1/.incoming/')).toEqual([]);
    expect(client.budget.usedBytes).toBe(10);
    expect((expectOk(await client.hasPack('pack-1'))).present).toBe(true);
  });

  test('已有旧包时续传中断保留旧包；续传成功后替换并更新预算', async () => {
    const oldFixture = dataFixture('pack-1', 'OLD');
    const newFixture = dataFixture('pack-1', '0123456789');
    const transport = new FakePackTransport({ supportsRange: true });
    transport.setBody(MANIFEST_URL, bytesOf(oldFixture.manifestJson));
    transport.setBody(DATA_URL, bytesOf('OLD'));
    const storage = new MemoryPackStorage();
    const client = makeClient(transport, storage, 4);

    expectOk(await client.fetchPack('pack-1'));
    expect(client.budget.usedBytes).toBe(3);

    transport.setBody(MANIFEST_URL, bytesOf(newFixture.manifestJson));
    transport.setBody(DATA_URL, bytesOf('0123456789'));
    transport.clearRequests();
    transport.resetCallCounts();
    transport.injectFailure({
      url: DATA_URL,
      call: 2,
      error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }),
    });
    const failed = expectError(await client.fetchPack('pack-1'));
    expect(failed.code).toBe('NETWORK_FAILED');
    expect(failed.platformCode).toBe('ETIMEDOUT');

    // 旧包完整保留（旧 manifest + 旧内容），预算不变；staging 有 partial。
    const presence = expectOk(await client.hasPack('pack-1'));
    expect(presence).toEqual({ present: true, manifest: oldFixture.manifest });
    expect(await storage.read('packs/pack-1/files/data.bin')).toEqual(bytesOf('OLD'));
    expect(client.budget.usedBytes).toBe(3);
    expect(await storage.stat('packs/pack-1/.incoming/files/data.bin')).toEqual({ size: 4 });

    transport.clearFailures();
    transport.clearRequests();
    const retryProgress = collect();
    const retry = expectOk(await client.fetchPack('pack-1', { onProgress: retryProgress.onProgress }));
    expect(retry.source).toBe('downloaded');
    expect(retry.manifest).toEqual(newFixture.manifest);
    expect(
      transport.requests.filter((request) => request.url === DATA_URL).map((request) => request.range),
    ).toEqual([
      { start: 4, end: 7 },
      { start: 8, end: 9 },
    ]);
    expect(retryProgress.events).toEqual([
      { loaded: 8, total: 10 },
      { loaded: 10, total: 10 },
    ]);
    expect(await storage.read('packs/pack-1/files/data.bin')).toEqual(bytesOf('0123456789'));
    expect(client.budget.usedBytes).toBe(10);
  });

  test('预置相同 manifest 的 partial 可直接续传；完整暂存文件无需再请求', async () => {
    const fixture = dataFixture();
    const transport = new FakePackTransport({ supportsRange: true });
    transport.setBody(MANIFEST_URL, bytesOf(fixture.manifestJson));
    transport.setBody(DATA_URL, bytesOf('0123456789'));
    const storage = new MemoryPackStorage();
    await seedStaging(storage, fixture, '0123');
    const client = makeClient(transport, storage, 4);
    const progress = collect();
    expectOk(await client.fetchPack('pack-1', { onProgress: progress.onProgress }));
    expect(
      transport.requests.filter((request) => request.url === DATA_URL).map((request) => request.range),
    ).toEqual([
      { start: 4, end: 7 },
      { start: 8, end: 9 },
    ]);
    expect(progress.events[0]).toEqual({ loaded: 8, total: 10 });

    // 完整暂存文件：只需校验，不需要下载。
    const storage2 = new MemoryPackStorage();
    const transport2 = new FakePackTransport({ supportsRange: true });
    transport2.setBody(MANIFEST_URL, bytesOf(fixture.manifestJson));
    await storage2.write('packs/pack-1/.incoming/manifest.json', bytesOf(fixture.manifestJson));
    await storage2.write('packs/pack-1/.incoming/files/data.bin', bytesOf('0123456789'));
    const client2 = makeClient(transport2, storage2, 4);
    const progress2 = collect();
    expectOk(await client2.fetchPack('pack-1', { onProgress: progress2.onProgress }));
    expect(transport2.requests.filter((request) => request.url === DATA_URL)).toHaveLength(0);
    expect(progress2.events).toEqual([{ loaded: 10, total: 10 }]);
    expect(await storage2.read('packs/pack-1/files/data.bin')).toEqual(bytesOf('0123456789'));
    expect(await storage2.list('packs/pack-1/.incoming/')).toEqual([]);
  });

  test('暂存 manifest 与远端不一致时清理 staging 从头下载；超大 partial 也从头覆盖', async () => {
    const fixture = dataFixture();
    const transport = new FakePackTransport({ supportsRange: true });
    transport.setBody(MANIFEST_URL, bytesOf(fixture.manifestJson));
    transport.setBody(DATA_URL, bytesOf('0123456789'));
    const storage = new MemoryPackStorage();
    const staleManifest = createPackFixture('pack-1', [{ path: 'files/data.bin', data: bytesOf('STALE') }], {
      assetVersion: 'stale-asset',
    });
    await seedStaging(storage, fixture, '0123', staleManifest.manifestJson);
    const client = makeClient(transport, storage, 4);
    expectOk(await client.fetchPack('pack-1'));
    expect(
      transport.requests.filter((request) => request.url === DATA_URL).map((request) => request.range),
    ).toEqual([
      { start: 0, end: 3 },
      { start: 4, end: 7 },
      { start: 8, end: 9 },
    ]);
    expect(await storage.read('packs/pack-1/files/data.bin')).toEqual(bytesOf('0123456789'));

    // partial 大于预期大小：丢弃 partial 后从头下载。
    const storage2 = new MemoryPackStorage();
    const transport2 = new FakePackTransport({ supportsRange: true });
    transport2.setBody(MANIFEST_URL, bytesOf(fixture.manifestJson));
    transport2.setBody(DATA_URL, bytesOf('0123456789'));
    await seedStaging(storage2, fixture, '0123456789EXTRA');
    const client2 = makeClient(transport2, storage2, 4);
    expectOk(await client2.fetchPack('pack-1'));
    expect(
      transport2.requests.filter((request) => request.url === DATA_URL).map((request) => request.range),
    ).toEqual([
      { start: 0, end: 3 },
      { start: 4, end: 7 },
      { start: 8, end: 9 },
    ]);
    expect(await storage2.read('packs/pack-1/files/data.bin')).toEqual(bytesOf('0123456789'));
  });

  test('完整暂存文件校验和不匹配：清理 .incoming 并返回 PACK_CHECKSUM_MISMATCH', async () => {
    const fixture = dataFixture();
    const transport = new FakePackTransport({ supportsRange: true });
    transport.setBody(MANIFEST_URL, bytesOf(fixture.manifestJson));
    const storage = new MemoryPackStorage();
    await seedStaging(storage, fixture, 'XXXXXXXXXX');
    const client = makeClient(transport, storage, 4);
    const error = expectError(await client.fetchPack('pack-1'));
    expect(error.code).toBe('PACK_CHECKSUM_MISMATCH');
    expect(error.details).toMatchObject({ path: 'files/data.bin', sizeBytes: 10, actualSize: 10 });
    expect(transport.requests.filter((request) => request.url === DATA_URL)).toHaveLength(0);
    expect(await storage.list('packs/pack-1/.incoming/')).toEqual([]);
    expect((expectOk(await client.hasPack('pack-1'))).present).toBe(false);
  });
});

describe('服务端忽略 Range（200 完整响应）与 416 回退', () => {
  test('offset 0 时 206/200：服务端返回 200 完整 body 时直接整文件覆盖，不再发后续 Range', async () => {
    const fixture = dataFixture();
    const transport = new FakePackTransport({ supportsRange: true });
    transport.setBody(MANIFEST_URL, bytesOf(fixture.manifestJson));
    transport.setBody(DATA_URL, bytesOf('0123456789'), { ignoreRange: true });
    const storage = new MemoryPackStorage();
    const client = makeClient(transport, storage, 4);
    const progress = collect();
    expectOk(await client.fetchPack('pack-1', { onProgress: progress.onProgress }));
    const fileRequests = transport.requests.filter((request) => request.url === DATA_URL);
    expect(fileRequests).toHaveLength(1);
    expect(fileRequests[0]?.range).toEqual({ start: 0, end: 3 });
    expect(await storage.read('packs/pack-1/files/data.bin')).toEqual(bytesOf('0123456789'));
    expect(progress.events).toEqual([{ loaded: 10, total: 10 }]);
  });

  test('offset > 0 时收到 200 完整 body：覆盖从头写（不重复追加）且进度单调', async () => {
    const fixture = dataFixture();
    const transport = new FakePackTransport({ supportsRange: true });
    transport.setBody(MANIFEST_URL, bytesOf(fixture.manifestJson));
    transport.setBody(DATA_URL, bytesOf('0123456789'), { ignoreRange: true });
    const storage = new MemoryPackStorage();
    await seedStaging(storage, fixture, '0123');
    const client = makeClient(transport, storage, 4);
    const progress = collect();
    expectOk(await client.fetchPack('pack-1', { onProgress: progress.onProgress }));
    const fileRequests = transport.requests.filter((request) => request.url === DATA_URL);
    expect(fileRequests).toHaveLength(1);
    expect(fileRequests[0]?.range).toEqual({ start: 4, end: 7 });
    expect(await storage.read('packs/pack-1/files/data.bin')).toEqual(bytesOf('0123456789'));
    expect(progress.events).toEqual([{ loaded: 10, total: 10 }]);
  });

  test('200 完整响应大小不符：PACK_CHECKSUM_MISMATCH 并清理 staging', async () => {
    const fixture = dataFixture();
    const transport = new FakePackTransport({ supportsRange: true });
    transport.setBody(MANIFEST_URL, bytesOf(fixture.manifestJson));
    transport.setBody(DATA_URL, bytesOf('0123456789'), { ignoreRange: true });
    const storage = new MemoryPackStorage();
    await seedStaging(storage, fixture, '0123');
    transport.responseOverride = (url, options) => {
      if (url === DATA_URL && options?.range !== undefined) {
        return { status: 200, body: bytesOf('012'), headers: { contentLength: 3 } };
      }
      return undefined;
    };
    const client = makeClient(transport, storage, 4);
    const error = expectError(await client.fetchPack('pack-1'));
    expect(error.code).toBe('PACK_CHECKSUM_MISMATCH');
    expect(error.details).toMatchObject({ sizeBytes: 10, actualSize: 3, reason: 'size-mismatch' });
    expect(await storage.list('packs/pack-1/.incoming/')).toEqual([]);
  });

  test('416 回退：移除 partial 后发起一次无 Range 完整请求成功', async () => {
    const fixture = dataFixture();
    const transport = new FakePackTransport({ supportsRange: true });
    transport.setBody(MANIFEST_URL, bytesOf(fixture.manifestJson));
    transport.setBody(DATA_URL, bytesOf('0123456789'));
    transport.responseOverride = (url, _options, call) => {
      if (url === DATA_URL && call === 1) {
        return { status: 416, body: new Uint8Array(0), headers: { contentRange: 'bytes */10' } };
      }
      return undefined;
    };
    const storage = new MemoryPackStorage();
    await seedStaging(storage, fixture, '0123');
    const client = makeClient(transport, storage, 4);
    const progress = collect();
    expectOk(await client.fetchPack('pack-1', { onProgress: progress.onProgress }));
    const fileRequests = transport.requests.filter((request) => request.url === DATA_URL);
    expect(fileRequests).toHaveLength(2);
    expect(fileRequests[0]?.range).toEqual({ start: 4, end: 7 });
    expect(fileRequests[1]?.range).toBeUndefined();
    expect(fileRequests[1]?.rangeHeader).toBeUndefined();
    expect(await storage.read('packs/pack-1/files/data.bin')).toEqual(bytesOf('0123456789'));
    expect(progress.events).toEqual([{ loaded: 10, total: 10 }]);
    expect(await storage.list('packs/pack-1/.incoming/')).toEqual([]);
  });

  test('416 回退后仍失败：返回 NETWORK_FAILED，不无限重试', async () => {
    const fixture = dataFixture();
    const transport = new FakePackTransport({ supportsRange: true });
    transport.setBody(MANIFEST_URL, bytesOf(fixture.manifestJson));
    transport.setBody(DATA_URL, bytesOf('0123456789'));
    transport.responseOverride = (url) => {
      if (url === DATA_URL) {
        return { status: 416, body: new Uint8Array(0), headers: { contentRange: 'bytes */10' } };
      }
      return undefined;
    };
    const storage = new MemoryPackStorage();
    await seedStaging(storage, fixture, '0123');
    const client = makeClient(transport, storage, 4);
    const error = expectError(await client.fetchPack('pack-1'));
    expect(error.code).toBe('NETWORK_FAILED');
    expect(error.details).toMatchObject({ reason: 'range-fallback', status: 416 });
    expect(transport.requests.filter((request) => request.url === DATA_URL)).toHaveLength(2);
    expect(await storage.stat('packs/pack-1/.incoming/files/data.bin')).toBeNull();
    expect((expectOk(await client.hasPack('pack-1'))).present).toBe(false);
  });
});

describe('206 Content-Range 校验', () => {
  async function runMismatch(
    override: (url: string, options: { readonly range?: { readonly start: number; readonly end?: number } } | undefined) => PackTransportResponse | undefined,
  ): Promise<{ readonly errorCode: string; readonly reason: string | undefined; readonly partialSize: number | null }> {
    const fixture = dataFixture();
    const transport = new FakePackTransport({ supportsRange: true });
    transport.setBody(MANIFEST_URL, bytesOf(fixture.manifestJson));
    transport.setBody(DATA_URL, bytesOf('0123456789'));
    transport.responseOverride = (url, options) => (url === DATA_URL ? override(url, options) : undefined);
    const storage = new MemoryPackStorage();
    await seedStaging(storage, fixture, '0123');
    const client = makeClient(transport, storage, 4);
    const progress = collect();
    const error = expectError(await client.fetchPack('pack-1', { onProgress: progress.onProgress }));
    // 失败不报告完成进度
    expect(progress.events.some((event) => event.loaded === 10)).toBe(false);
    const stat = await storage.stat('packs/pack-1/.incoming/files/data.bin');
    return {
      errorCode: error.code,
      reason: typeof error.details?.reason === 'string' ? error.details.reason : undefined,
      partialSize: stat?.size ?? null,
    };
  }

  test('起始偏移不符 / 缺失头 / 总长度不符 / body 长度不符：NETWORK_FAILED 且不追加损坏 partial', async () => {
    const results = await Promise.all([
      runMismatch(() => ({
        status: 206,
        body: bytesOf('0123'),
        headers: { contentRange: 'bytes 0-3/10', contentLength: 4 },
      })),
      runMismatch(() => ({
        status: 206,
        body: bytesOf('4567'),
        headers: { contentLength: 4 },
      })),
      runMismatch(() => ({
        status: 206,
        body: bytesOf('4567'),
        headers: { contentRange: 'bytes 4-7/99', contentLength: 4 },
      })),
      runMismatch(() => ({
        status: 206,
        body: bytesOf('456'),
        headers: { contentRange: 'bytes 4-7/10', contentLength: 3 },
      })),
    ]);
    for (const [index, expectedReason] of ['content-range-mismatch', 'invalid-content-range', 'content-range-mismatch', 'content-range-mismatch'].entries()) {
      const result = results[index]!;
      expect(result.errorCode).toBe('NETWORK_FAILED');
      expect(result.reason).toBe(expectedReason);
      expect(result.partialSize).toBe(4);
    }

    // 修正服务端后可以继续从 4 字节续传成功。
    const fixture = dataFixture();
    const transport = new FakePackTransport({ supportsRange: true });
    transport.setBody(MANIFEST_URL, bytesOf(fixture.manifestJson));
    transport.setBody(DATA_URL, bytesOf('0123456789'));
    transport.responseOverride = (url) => {
      if (url === DATA_URL) {
        return {
          status: 206,
          body: bytesOf('XXXX'),
          headers: { contentRange: 'bytes 0-3/10', contentLength: 4 },
        };
      }
      return undefined;
    };
    const storage = new MemoryPackStorage();
    await seedStaging(storage, fixture, '0123');
    const client = makeClient(transport, storage, 4);
    expectError(await client.fetchPack('pack-1'));
    transport.responseOverride = undefined;
    expectOk(await client.fetchPack('pack-1'));
    expect(
      transport.requests.filter((request) => request.url === DATA_URL).at(-1)?.range,
    ).toEqual({ start: 8, end: 9 });
    expect(await storage.read('packs/pack-1/files/data.bin')).toEqual(bytesOf('0123456789'));
  });
});

describe('非续传能力降级', () => {
  test('transport.supportsRange=false：清理残留 .incoming、无 Range 请求、完整下载', async () => {
    const fixture = dataFixture();
    const transport = new FakePackTransport({ supportsRange: false });
    transport.setBody(MANIFEST_URL, bytesOf(fixture.manifestJson));
    transport.setBody(DATA_URL, bytesOf('0123456789'));
    const storage = new MemoryPackStorage();
    await seedStaging(storage, fixture, '0123');
    const client = makeClient(transport, storage, 4);
    expect(client.caps.resume.status).toBe('unavailable');
    const progress = collect();

    expectOk(await client.fetchPack('pack-1', { onProgress: progress.onProgress }));
    const fileRequests = transport.requests.filter((request) => request.url === DATA_URL);
    expect(fileRequests).toHaveLength(1);
    expect(fileRequests[0]?.range).toBeUndefined();
    expect(fileRequests[0]?.rangeHeader).toBeUndefined();
    expect(await storage.read('packs/pack-1/files/data.bin')).toEqual(bytesOf('0123456789'));
    expect(await storage.list('packs/pack-1/.incoming/')).toEqual([]);
    expect(progress.events).toEqual([{ loaded: 10, total: 10 }]);
  });

  test('storage.supportsAppend=false：即使 transport 支持 Range 也不发 Range，并清理残留 .incoming', async () => {
    const fixture = dataFixture();
    const transport = new FakePackTransport({ supportsRange: true });
    transport.setBody(MANIFEST_URL, bytesOf(fixture.manifestJson));
    transport.setBody(DATA_URL, bytesOf('0123456789'));
    const storage = new MemoryPackStorage({ supportsAppend: false });
    await seedStaging(storage, fixture, '0123');
    const client = makeClient(transport, storage, 4);
    expect(client.caps.resume.status).toBe('unavailable');

    expectOk(await client.fetchPack('pack-1'));
    const fileRequests = transport.requests.filter((request) => request.url === DATA_URL);
    expect(fileRequests).toHaveLength(1);
    expect(fileRequests[0]?.range).toBeUndefined();
    expect(await storage.read('packs/pack-1/files/data.bin')).toEqual(bytesOf('0123456789'));
    expect(await storage.list('packs/pack-1/.incoming/')).toEqual([]);
    expect(storage.operations.some((op) => op.operation === 'append')).toBe(false);
  });

  test('非续传路径网络失败清理 .incoming（不保留 partial）', async () => {
    const fixture = dataFixture();
    const transport = new FakePackTransport({ supportsRange: false });
    transport.setBody(MANIFEST_URL, bytesOf(fixture.manifestJson));
    transport.setBody(DATA_URL, bytesOf('0123456789'));
    transport.injectFailure({ url: DATA_URL, error: new Error('offline') });
    const storage = new MemoryPackStorage();
    const client = makeClient(transport, storage, 4);
    const error = expectError(await client.fetchPack('pack-1'));
    expect(error.code).toBe('NETWORK_FAILED');
    expect(await storage.list('')).toEqual([]);
    expect((expectOk(await client.hasPack('pack-1'))).present).toBe(false);
  });
});

describe('零字节文件与续传后校验失败', () => {
  test('零字节文件不发起传输请求并正确落盘/校验', async () => {
    const fixture = createPackFixture('pack-1', [
      { path: 'files/empty.bin', data: new Uint8Array(0) },
      { path: 'files/data.bin', data: bytesOf('12345') },
    ]);
    const emptyUrl = defaultPackFileUrl(TEST_BASE_URL, 'pack-1', 'files/empty.bin');
    const dataUrl = defaultPackFileUrl(TEST_BASE_URL, 'pack-1', 'files/data.bin');
    const transport = new FakePackTransport({ supportsRange: true });
    transport.setBody(MANIFEST_URL, bytesOf(fixture.manifestJson));
    transport.setBody(emptyUrl, new Uint8Array(0));
    transport.setBody(dataUrl, bytesOf('12345'));
    const storage = new MemoryPackStorage();
    const client = makeClient(transport, storage, 4);
    const progress = collect();

    expectOk(await client.fetchPack('pack-1', { onProgress: progress.onProgress }));
    expect(transport.requests.filter((request) => request.url === emptyUrl)).toHaveLength(0);
    expect(transport.requests.filter((request) => request.url === dataUrl).map((request) => request.range)).toEqual([
      { start: 0, end: 3 },
      { start: 4, end: 4 },
    ]);
    expect(await storage.stat('packs/pack-1/files/empty.bin')).toEqual({ size: 0 });
    expect(await storage.read('packs/pack-1/files/empty.bin')).toEqual(new Uint8Array(0));
    expect((expectOk(await client.hasPack('pack-1'))).present).toBe(true);
    expect(progress.events).toEqual([
      { loaded: 0, total: 5 },
      { loaded: 4, total: 5 },
      { loaded: 5, total: 5 },
    ]);
  });

  test('续传补齐后校验失败：清理整个 .incoming、不报告完成进度、不安装', async () => {
    const fixture = dataFixture();
    const transport = new FakePackTransport({ supportsRange: true });
    transport.setBody(MANIFEST_URL, bytesOf(fixture.manifestJson));
    transport.setBody(DATA_URL, bytesOf('0123XXXXXX')); // 前 4 字节正确，后续损坏
    const storage = new MemoryPackStorage();
    await seedStaging(storage, fixture, '0123');
    const client = makeClient(transport, storage, 4);
    const progress = collect();
    const error = expectError(await client.fetchPack('pack-1', { onProgress: progress.onProgress }));
    expect(error.code).toBe('PACK_CHECKSUM_MISMATCH');
    expect(error.details).toMatchObject({ path: 'files/data.bin', sizeBytes: 10 });
    expect(await storage.list('packs/pack-1/.incoming/')).toEqual([]);
    expect(await storage.list('')).toEqual([]);
    expect((expectOk(await client.hasPack('pack-1'))).present).toBe(false);
    expect(client.budget.usedBytes).toBe(0);
    expect(progress.events.some((event) => event.loaded === 10)).toBe(false);
    expect(progress.events.at(-1)).toEqual({ loaded: 8, total: 10 });
  });

  test('续传请求间隔恰好跨边界（chunk 整除文件大小）', async () => {
    const fixture = createPackFixture('pack-1', [
      { path: 'files/data.bin', data: bytesOf('12345678') },
    ]);
    const url = defaultPackFileUrl(TEST_BASE_URL, 'pack-1', 'files/data.bin');
    const transport = new FakePackTransport({ supportsRange: true });
    transport.setBody(MANIFEST_URL, bytesOf(fixture.manifestJson));
    transport.setBody(url, bytesOf('12345678'));
    const storage = new MemoryPackStorage();
    const client = makeClient(transport, storage, 4);
    expectOk(await client.fetchPack('pack-1'));
    expect(transport.requests.filter((request) => request.url === url).map((request) => request.range)).toEqual([
      { start: 0, end: 3 },
      { start: 4, end: 7 },
    ]);
  });
});
