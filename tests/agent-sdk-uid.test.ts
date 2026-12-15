import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { generateUid, isValidUidPath, SchemaRegistry, UidRegistry } from '../packages/agent-sdk/src/index';

const SPECS_DIR = fileURLToPath(new URL('../specs/', import.meta.url));
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'vento-uid-'));
  tempDirs.push(dir);
  return dir;
}

afterAll(async () => {
  for (const dir of tempDirs) {
    await rm(dir, { recursive: true, force: true });
  }
});

function expectOk<T>(result: { ok: true; value: T } | { ok: false; errors: readonly unknown[] }): T {
  if (!result.ok) {
    throw new Error(`expected ok, got ${JSON.stringify(result.errors)}`);
  }
  return result.value;
}

describe('UID 生成', () => {
  test('8 位小写十六进制', () => {
    for (let i = 0; i < 200; i += 1) {
      expect(generateUid()).toMatch(/^[0-9a-f]{8}$/);
    }
  });

  test('随机性：200 次生成无重复', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i += 1) {
      seen.add(generateUid());
    }
    expect(seen.size).toBe(200);
  });

  test('UID 不从 path 派生：同一路径多次生成不同 uid', () => {
    const a = UidRegistry.empty();
    const b = UidRegistry.empty();
    const uidA = expectOk(a.register('assets/imported/player.webp'));
    const uidB = expectOk(b.register('assets/imported/player.webp'));
    expect(uidA).not.toBe(uidB);
  });
});

describe('UID 注册表：基本操作', () => {
  test('register / resolveUid / resolvePath', () => {
    const registry = UidRegistry.empty();
    const uid = expectOk(registry.register('assets/imported/player.webp'));
    expect(expectOk(registry.resolveUid(uid))).toBe('assets/imported/player.webp');
    expect(expectOk(registry.resolvePath('assets/imported/player.webp'))).toBe(uid);
    expect(registry.size).toBe(1);
  });

  test('register 幂等：已登记路径返回原 uid', () => {
    const registry = UidRegistry.empty();
    const first = expectOk(registry.register('scenes/main.scene.json'));
    const second = expectOk(registry.register('scenes/main.scene.json'));
    expect(second).toBe(first);
    expect(registry.size).toBe(1);
  });

  test('未登记的 uid / path 返回结构化错误', () => {
    const registry = UidRegistry.empty();
    const missingUid = registry.resolveUid('deadbeef');
    expect(missingUid.ok).toBe(false);
    if (!missingUid.ok) {
      expect(missingUid.errors[0]?.code).toBe('UID_NOT_FOUND');
      expect(missingUid.errors[0]?.hint).toBeDefined();
    }
    const missingPath = registry.resolvePath('scenes/x.scene.json');
    expect(missingPath.ok).toBe(false);
    if (!missingPath.ok) {
      expect(missingPath.errors[0]?.code).toBe('PATH_NOT_REGISTERED');
      expect(missingPath.errors[0]?.path).toBe('scenes/x.scene.json');
    }
  });

  test('非法 path 被拒绝', () => {
    const registry = UidRegistry.empty();
    for (const bad of ['', '/abs/path', 'a\\b', '../escape', 'a//b', './x']) {
      const result = registry.register(bad);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors[0]?.code).toBe('PATH_INVALID');
      }
    }
    expect(isValidUidPath('assets/imported/player.webp')).toBe(true);
    expect(isValidUidPath('../x')).toBe(false);
  });

  test('显式指定 uid：格式校验与占用冲突', () => {
    const registry = UidRegistry.empty();
    expect(registry.register('a.webp', 'zz')).toMatchObject({ ok: false });
    expect(expectOk(registry.register('a.webp', 'a1b2c3d4'))).toBe('a1b2c3d4');
    const conflict = registry.register('b.webp', 'a1b2c3d4');
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.errors[0]?.code).toBe('UID_CONFLICT');
    }
  });

  test('move：uid 不变，path 更新', () => {
    const registry = UidRegistry.empty();
    const uid = expectOk(registry.register('assets/imported/old.webp'));
    const moved = expectOk(registry.move(uid, 'assets/imported/new.webp'));
    expect(moved).toEqual({ uid, path: 'assets/imported/new.webp' });
    expect(expectOk(registry.resolveUid(uid))).toBe('assets/imported/new.webp');
    expect(registry.resolvePath('assets/imported/old.webp').ok).toBe(false);
    expect(registry.size).toBe(1);
  });

  test('move：目标路径被占用 / uid 不存在 / 路径非法', () => {
    const registry = UidRegistry.empty();
    const uidA = expectOk(registry.register('a.webp'));
    expectOk(registry.register('b.webp'));

    const occupied = registry.move(uidA, 'b.webp');
    expect(occupied.ok).toBe(false);
    if (!occupied.ok) {
      expect(occupied.errors[0]?.code).toBe('PATH_CONFLICT');
    }

    const unknown = registry.move('deadbeef', 'c.webp');
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) {
      expect(unknown.errors[0]?.code).toBe('UID_NOT_FOUND');
    }

    const invalid = registry.move(uidA, '../c.webp');
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.errors[0]?.code).toBe('PATH_INVALID');
    }
  });

  test('move 到自身路径是幂等的', () => {
    const registry = UidRegistry.empty();
    const uid = expectOk(registry.register('a.webp'));
    expect(expectOk(registry.move(uid, 'a.webp'))).toEqual({ uid, path: 'a.webp' });
  });

  test('remove', () => {
    const registry = UidRegistry.empty();
    const uid = expectOk(registry.register('a.webp'));
    expect(expectOk(registry.remove(uid))).toEqual({ uid, path: 'a.webp' });
    expect(registry.size).toBe(0);
    const again = registry.remove(uid);
    expect(again.ok).toBe(false);
    if (!again.ok) {
      expect(again.errors[0]?.code).toBe('UID_NOT_FOUND');
    }
  });
});

describe('UID 注册表：冲突检测', () => {
  test('同一 uid 指向两个 path', () => {
    const result = UidRegistry.fromEntries([
      { uid: 'a1b2c3d4', path: 'a.webp' },
      { uid: 'a1b2c3d4', path: 'b.webp' },
    ]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors[0]?.code).toBe('UID_CONFLICT');
      expect(result.errors[0]?.path).toBe('b.webp');
    }
  });

  test('同一 path 被两个 uid 占用', () => {
    const result = UidRegistry.fromEntries([
      { uid: 'a1b2c3d4', path: 'a.webp' },
      { uid: 'b1b2c3d4', path: 'a.webp' },
    ]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors[0]?.code).toBe('PATH_CONFLICT');
    }
  });

  test('非法 uid / path 全部收集', () => {
    const result = UidRegistry.fromEntries([
      { uid: 'XYZ', path: 'a.webp' },
      { uid: 'a1b2c3d4', path: '/abs' },
    ]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.map((error) => error.code)).toEqual(['UID_INVALID', 'PATH_INVALID']);
    }
  });

  test('完全重复的条目不算冲突', () => {
    const result = UidRegistry.fromEntries([
      { uid: 'a1b2c3d4', path: 'a.webp' },
      { uid: 'a1b2c3d4', path: 'a.webp' },
    ]);
    expect(result.ok).toBe(true);
  });
});

describe('UID 注册表：孤儿检测', () => {
  test('磁盘存在但未登记 / 登记了但文件不存在', () => {
    const registry = UidRegistry.empty();
    expectOk(registry.register('assets/imported/a.webp'));
    expectOk(registry.register('assets/imported/missing.webp'));
    const report = registry.detectOrphans(['assets/imported/a.webp', 'assets/imported/orphan.webp']);
    expect(report.unregistered).toEqual(['assets/imported/orphan.webp']);
    expect(report.missing).toEqual(['assets/imported/missing.webp']);
  });

  test('完全一致时两个列表为空', () => {
    const registry = UidRegistry.empty();
    expectOk(registry.register('a.webp'));
    const report = registry.detectOrphans(['a.webp']);
    expect(report).toEqual({ unregistered: [], missing: [] });
  });
});

describe('UID 注册表：文件读写', () => {
  test('toDocument 按 uid 升序（写盘确定性）', () => {
    const registry = UidRegistry.empty();
    expectOk(registry.register('c.webp', 'ffffffff'));
    expectOk(registry.register('a.webp', '00000001'));
    expectOk(registry.register('b.webp', '80000000'));
    expect(registry.list().map((entry) => entry.uid)).toEqual(['00000001', '80000000', 'ffffffff']);
    expect(registry.toDocument().version).toBe(1);
  });

  test('toJson 输出规范化 JSON 且符合 uids.schema.json', async () => {
    const specs = await SchemaRegistry.load(SPECS_DIR);
    const registry = UidRegistry.empty();
    expectOk(registry.register('assets/imported/player.webp', 'a1b2c3d4'));
    const text = registry.toJson(specs.get('uids.schema.json').root, { id: 'uids.schema.json' });
    expect(text).toBe(
      '{\n  "version": 1,\n  "entries": [\n    {\n      "uid": "a1b2c3d4",\n      "path": "assets/imported/player.webp"\n    }\n  ]\n}\n',
    );
    expect(specs.get('uids.schema.json').validate(JSON.parse(text))).toEqual([]);
  });

  test('save → load 往返一致', async () => {
    const dir = await makeTempDir();
    const file = join(dir, 'uids.json');
    const registry = UidRegistry.empty();
    expectOk(registry.register('assets/imported/player.webp'));
    expectOk(registry.register('scenes/main.scene.json'));
    const saved = await registry.save(file);
    expect(saved.ok).toBe(true);

    const loaded = UidRegistry.fromJson(await readFile(file, 'utf8'));
    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect(loaded.value.list()).toEqual(registry.list());
    }
  });

  test('load 不存在的文件返回 IO_ERROR，不抛异常', async () => {
    const dir = await makeTempDir();
    const result = await UidRegistry.load(join(dir, 'nope.json'));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors[0]?.code).toBe('IO_ERROR');
    }
  });

  test('fromJson 拒绝重复 key 与非法形态', () => {
    const duplicate = UidRegistry.fromJson('{"version":1,"entries":[],"entries":[]}');
    expect(duplicate.ok).toBe(false);
    if (!duplicate.ok) {
      expect(duplicate.errors[0]?.code).toBe('FORMAT_INVALID');
    }
    const missing = UidRegistry.fromJson('{"version":1}');
    expect(missing.ok).toBe(false);
    const badEntry = UidRegistry.fromJson('{"version":1,"entries":[{"uid":1}]}');
    expect(badEntry.ok).toBe(false);
  });
});
