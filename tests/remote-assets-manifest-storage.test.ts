/**
 * manifest / 路径校验与 `MemoryPackStorage` 语义测试（fake storage，无真实文件系统）。
 */

import { describe, expect, test } from 'bun:test';

import type { PackManifestIssueCode } from '../packages/remote-assets/src/index';
import {
  MemoryPackStorage,
  PackStorageError,
  encodePackFilePath,
  isValidPackFilePath,
  isValidPackId,
  packFilePathIssue,
  packManifestsEqual,
  packPayloadBytes,
  parsePackManifest,
  serializePackManifest,
  validatePackManifest,
} from '../packages/remote-assets/src/index';
import { bytesOf, createPackFixture, TEST_ASSET_VERSION, TEST_ENGINE_VERSION } from './remote-assets-helpers';

describe('路径安全校验', () => {
  test('packId 规则', () => {
    expect(isValidPackId('chapter-1')).toBe(true);
    expect(isValidPackId('chapter_1.v2')).toBe(true);
    expect(isValidPackId('a')).toBe(true);
    for (const bad of ['', '.', '..', 'a/b', 'a\\b', '/a', 'a b', '中文', '-abc', 'a'.repeat(129)]) {
      expect(isValidPackId(bad)).toBe(false);
    }
  });

  test('包内文件路径规则', () => {
    expect(isValidPackFilePath('files/player.png')).toBe(true);
    expect(isValidPackFilePath('files/角色 1.png')).toBe(true);
    expect(isValidPackFilePath('a')).toBe(true);
    expect(packFilePathIssue('')).toBe('empty');
    expect(packFilePathIssue('/abs')).toBe('absolute');
    expect(packFilePathIssue('a//b')).toBe('empty-segment');
    expect(packFilePathIssue('a/')).toBe('empty-segment');
    expect(packFilePathIssue('../escape')).toBe('dot-segment');
    expect(packFilePathIssue('a/./b')).toBe('dot-segment');
    expect(packFilePathIssue('a\\b')).toBe('backslash');
    expect(packFilePathIssue('a/\u0000b')).toBe('control-character');
    expect(packFilePathIssue('.incoming/files/a')).toBe('reserved-incoming');
    expect(packFilePathIssue('manifest.json')).toBe('reserved-manifest');
    expect(packFilePathIssue('a/' + 'b'.repeat(1100))).toBe('too-long');
  });

  test('encodePackFilePath 逐段编码、保留分隔符', () => {
    expect(encodePackFilePath('files/player 1.png')).toBe('files/player%201.png');
    expect(encodePackFilePath('files/角色#1.png')).toBe('files/%E8%A7%92%E8%89%B2%231.png');
    expect(encodePackFilePath('a/b/c.png')).toBe('a/b/c.png');
    expect(() => encodePackFilePath('../x')).toThrow(RangeError);
  });
});

describe('manifest 校验/规范化/序列化', () => {
  const fixture = createPackFixture('pack-1', [
    { path: 'files/a.bin', data: bytesOf('alpha') },
    { path: 'files/b.bin', data: bytesOf('beta') },
  ]);

  test('合法 manifest 规范化并保留字段', () => {
    const validation = validatePackManifest(fixture.manifest, 'pack-1');
    expect(validation.ok).toBe(true);
    if (validation.ok) {
      expect(validation.manifest).toEqual(fixture.manifest);
      expect(packPayloadBytes(validation.manifest)).toBe(9);
    }
  });

  test('忽略额外字段；JSON 解析与序列化确定性', () => {
    const raw = {
      packId: 'pack-1',
      engineVersion: TEST_ENGINE_VERSION,
      assetVersion: TEST_ASSET_VERSION,
      extra: { ignored: true },
      files: fixture.manifest.files.map((file) => ({ ...file, extraFileField: 1 })),
    };
    const validation = validatePackManifest(raw, 'pack-1');
    expect(validation.ok).toBe(true);
    if (validation.ok) {
      expect(validation.manifest).toEqual(fixture.manifest);
      expect(serializePackManifest(validation.manifest)).toBe(fixture.manifestJson);
    }
    const parsed = parsePackManifest(fixture.manifestJson, 'pack-1');
    expect(parsed.ok).toBe(true);
  });

  test('manifest 语义比较忽略文件顺序', () => {
    const reordered = {
      ...fixture.manifest,
      files: [...fixture.manifest.files].reverse(),
    };
    expect(packManifestsEqual(fixture.manifest, reordered)).toBe(true);
    expect(
      packManifestsEqual(fixture.manifest, { ...fixture.manifest, assetVersion: 'asset-2' }),
    ).toBe(false);
  });

  test('拒绝非法结构 / 版本 / 路径 / 重复 / 大小 / checksum / 总大小溢出', () => {
    const cases: readonly (readonly [unknown, PackManifestIssueCode])[] = [
      [null, 'not-object'],
      [[], 'not-object'],
      [{ ...fixture.manifest, packId: '../x' }, 'pack-id-invalid'],
      [{ ...fixture.manifest, packId: 'other' }, 'pack-id-mismatch'],
      [{ ...fixture.manifest, engineVersion: '' }, 'engine-version-invalid'],
      [{ ...fixture.manifest, engineVersion: '   ' }, 'engine-version-invalid'],
      [{ ...fixture.manifest, assetVersion: 42 }, 'asset-version-invalid'],
      [{ ...fixture.manifest, files: 'nope' }, 'files-invalid'],
      [{ ...fixture.manifest, files: [null] }, 'file-entry-invalid'],
      [
        { ...fixture.manifest, files: [{ path: '../escape', sizeBytes: 1, checksum: fixture.manifest.files[0]?.checksum }] },
        'file-path-invalid',
      ],
      [
        { ...fixture.manifest, files: [{ path: 'manifest.json', sizeBytes: 1, checksum: fixture.manifest.files[0]?.checksum }] },
        'file-path-invalid',
      ],
      [
        {
          ...fixture.manifest,
          files: [fixture.manifest.files[0], fixture.manifest.files[0]],
        },
        'file-path-duplicate',
      ],
      [
        { ...fixture.manifest, files: [{ path: 'a', sizeBytes: -1, checksum: fixture.manifest.files[0]?.checksum }] },
        'file-size-invalid',
      ],
      [
        { ...fixture.manifest, files: [{ path: 'a', sizeBytes: 1.5, checksum: fixture.manifest.files[0]?.checksum }] },
        'file-size-invalid',
      ],
      [
        { ...fixture.manifest, files: [{ path: 'a', sizeBytes: 1, checksum: 'md5:abc' }] },
        'file-checksum-invalid',
      ],
      [
        {
          ...fixture.manifest,
          files: [
            { path: 'a', sizeBytes: Number.MAX_SAFE_INTEGER, checksum: fixture.manifest.files[0]?.checksum },
            { path: 'b', sizeBytes: 1, checksum: fixture.manifest.files[0]?.checksum },
          ],
        },
        'total-size-overflow',
      ],
    ];
    for (const [input, code] of cases) {
      const validation = validatePackManifest(input, 'pack-1');
      expect(validation.ok).toBe(false);
      if (!validation.ok) expect(validation.issue.code).toBe(code);
    }
    const invalidJson = parsePackManifest('{not json', 'pack-1');
    expect(invalidJson.ok).toBe(false);
    if (!invalidJson.ok) expect(invalidJson.issue.code).toBe('invalid-json');
  });
});

describe('MemoryPackStorage 语义', () => {
  test('write / read / stat / remove / list 与数据副本隔离', async () => {
    const storage = new MemoryPackStorage();
    expect(storage.supportsAppend).toBe(true);
    expect(storage.supportsAtomicReplace).toBe(true);

    const input = new Uint8Array([1, 2, 3]);
    await storage.write('a/b.bin', input);
    input[0] = 99;
    const read = await storage.read('a/b.bin');
    expect(read).toEqual(new Uint8Array([1, 2, 3]));
    read![0] = 77;
    expect(await storage.read('a/b.bin')).toEqual(new Uint8Array([1, 2, 3]));
    expect(await storage.stat('a/b.bin')).toEqual({ size: 3 });
    expect(await storage.stat('missing')).toBeNull();
    expect(await storage.read('missing')).toBeNull();

    await storage.write('a/a.bin', new Uint8Array([9]));
    await storage.write('b/c.bin', new Uint8Array([8]));
    expect(await storage.list('')).toEqual(['a/a.bin', 'a/b.bin', 'b/c.bin']);
    expect(await storage.list('a/')).toEqual(['a/a.bin', 'a/b.bin']);
    expect(await storage.list('z/')).toEqual([]);

    await storage.remove('a/a.bin');
    await storage.remove('a/a.bin');
    expect(await storage.read('a/a.bin')).toBeNull();

    await storage.removePrefix('a/');
    expect(await storage.list('a/')).toEqual([]);
    await storage.removePrefix('a/');
    expect(await storage.list('')).toEqual(['b/c.bin']);
  });

  test('append 创建/追加；不支持 append 时抛 APPEND_UNSUPPORTED 且不修改', async () => {
    const storage = new MemoryPackStorage();
    await storage.append('p', new Uint8Array([1, 2]));
    await storage.append('p', new Uint8Array([3]));
    expect(await storage.read('p')).toEqual(new Uint8Array([1, 2, 3]));

    const noAppend = new MemoryPackStorage({ supportsAppend: false });
    expect(noAppend.supportsAppend).toBe(false);
    await noAppend.write('p', new Uint8Array([1]));
    await expect(noAppend.append('p', new Uint8Array([2]))).rejects.toMatchObject({
      code: 'APPEND_UNSUPPORTED',
    });
    expect(await noAppend.read('p')).toEqual(new Uint8Array([1]));
  });

  test('非法路径抛 INVALID_PATH', async () => {
    const storage = new MemoryPackStorage();
    for (const bad of ['', '/abs', '../x', 'a/../b', 'a\\b', 'a//b', 'a/', 'a\u0000b']) {
      await expect(storage.read(bad)).rejects.toMatchObject({ code: 'INVALID_PATH' });
    }
    await expect(storage.removePrefix('')).rejects.toMatchObject({ code: 'INVALID_PATH' });
    await expect(storage.renamePrefix('', 'a/')).rejects.toMatchObject({ code: 'INVALID_PATH' });
    await expect(storage.list('../')).rejects.toMatchObject({ code: 'INVALID_PATH' });
  });

  test('renamePrefix 原子替换目标前缀（含嵌套 staging）', async () => {
    const storage = new MemoryPackStorage();
    await storage.write('packs/p/manifest.json', bytesOf('old-manifest'));
    await storage.write('packs/p/old.bin', bytesOf('old-file'));
    await storage.write('packs/p/.incoming/manifest.json', bytesOf('new-manifest'));
    await storage.write('packs/p/.incoming/files/new.bin', bytesOf('new-file'));
    await storage.write('packs/other/keep.bin', bytesOf('keep'));

    await storage.renamePrefix('packs/p/.incoming/', 'packs/p/');
    expect(await storage.list('packs/p/')).toEqual(['packs/p/files/new.bin', 'packs/p/manifest.json']);
    expect(await storage.read('packs/p/manifest.json')).toEqual(bytesOf('new-manifest'));
    expect(await storage.read('packs/p/files/new.bin')).toEqual(bytesOf('new-file'));
    expect(await storage.read('packs/p/old.bin')).toBeNull();
    expect(await storage.read('packs/other/keep.bin')).toEqual(bytesOf('keep'));
  });

  test('renamePrefix 源为空时抛 SOURCE_NOT_FOUND 且不动目标', async () => {
    const storage = new MemoryPackStorage();
    await storage.write('packs/p/old.bin', bytesOf('old'));
    await storage.write('packs/p/.incoming/new.bin', bytesOf('new'));

    await expect(storage.renamePrefix('packs/none/.incoming/', 'packs/none/')).rejects.toMatchObject({
      code: 'SOURCE_NOT_FOUND',
    });
    expect(await storage.read('packs/p/old.bin')).toEqual(bytesOf('old'));
    expect(await storage.read('packs/p/.incoming/new.bin')).toEqual(bytesOf('new'));
  });

  test('失败注入在提交前触发：旧目标与源保持不变；操作记录顺序保留', async () => {
    const storage = new MemoryPackStorage();
    await storage.write('packs/p/old.bin', bytesOf('old'));
    await storage.write('packs/p/.incoming/new.bin', bytesOf('new'));
    storage.clearOperations();
    storage.injectFailure({ operation: 'renamePrefix', pathPrefix: 'packs/p/.incoming/', times: 1, message: 'disk lost' });

    await expect(storage.renamePrefix('packs/p/.incoming/', 'packs/p/')).rejects.toMatchObject({
      code: 'INJECTED_FAILURE',
      message: 'disk lost',
    });
    expect(await storage.snapshot()).toEqual([
      { path: 'packs/p/.incoming/new.bin', data: bytesOf('new') },
      { path: 'packs/p/old.bin', data: bytesOf('old') },
    ]);

    // 第二次调用不再注入，成功替换。
    await storage.renamePrefix('packs/p/.incoming/', 'packs/p/');
    expect(storage.operations.map((op) => op.operation)).toEqual([
      'renamePrefix',
      'renamePrefix',
    ]);
    expect(storage.operations[0]).toEqual({
      operation: 'renamePrefix',
      fromPrefix: 'packs/p/.incoming/',
      toPrefix: 'packs/p/',
    });
    expect(await storage.list('packs/p/')).toEqual(['packs/p/new.bin']);
  });

  test('supportsAtomicReplace=false 时 renamePrefix 抛 ATOMIC_REPLACE_UNSUPPORTED 且不修改', async () => {
    const storage = new MemoryPackStorage({ supportsAtomicReplace: false });
    await storage.write('packs/p/old.bin', bytesOf('old'));
    await storage.write('packs/p/.incoming/new.bin', bytesOf('new'));
    expect(storage.supportsAtomicReplace).toBe(false);
    await expect(storage.renamePrefix('packs/p/.incoming/', 'packs/p/')).rejects.toMatchObject({
      code: 'ATOMIC_REPLACE_UNSUPPORTED',
    });
    expect(await storage.read('packs/p/old.bin')).toEqual(bytesOf('old'));
    expect(await storage.read('packs/p/.incoming/new.bin')).toEqual(bytesOf('new'));
  });

  test('容量模拟与失败注入规则匹配', async () => {
    const storage = new MemoryPackStorage({ capacityBytes: 5 });
    await storage.write('a', new Uint8Array(3));
    await storage.append('a', new Uint8Array(2));
    expect(await storage.read('a')).toHaveLength(5);
    await expect(storage.append('a', new Uint8Array(1))).rejects.toMatchObject({
      code: 'CAPACITY_EXCEEDED',
    });
    expect(await storage.read('a')).toHaveLength(5);

    storage.injectFailure({ operation: 'append', pathPrefix: 'a', times: 2 });
    await expect(storage.append('a', new Uint8Array(0))).rejects.toBeInstanceOf(PackStorageError);
    await expect(storage.append('a', new Uint8Array(0))).rejects.toMatchObject({
      code: 'INJECTED_FAILURE',
    });
    await storage.append('a', new Uint8Array(0));
    storage.clearFailures();
  });

  test('snapshot 返回排序副本', async () => {
    const storage = new MemoryPackStorage();
    await storage.write('b', new Uint8Array([2]));
    await storage.write('a', new Uint8Array([1]));
    const snapshot = storage.snapshot();
    expect(snapshot.map((entry) => entry.path)).toEqual(['a', 'b']);
    snapshot[0]!.data[0] = 9;
    expect(await storage.read('a')).toEqual(new Uint8Array([1]));
  });
});
