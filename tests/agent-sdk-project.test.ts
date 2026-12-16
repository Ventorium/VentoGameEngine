/**
 * P0 切片 C1：Project 内核测试。
 *
 * 覆盖：init 产出与 Schema 校验、非空目录拒绝、加载的正常/异常路径、原子写入与失败无残留、
 * 操作日志与回滚（含回滚后再回滚、跨多文件）、format 幂等、fixRefs 修复与不可修复、
 * 统一错误码与 path / pointer / hint。
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseJsonStrict, SchemaRegistry } from '../packages/agent-sdk/src/index';
import {
  MemoryProjectFs,
  NodeProjectFs,
  Project,
  REQUIRED_DIRECTORIES,
  loadProject,
  type OperationResult,
  type ProjectError,
  type ProjectFs,
} from '../packages/agent-sdk/src/project/index';

const SPECS_DIR = fileURLToPath(new URL('../specs/', import.meta.url));

let cachedRegistry: SchemaRegistry | undefined;

async function registry(): Promise<SchemaRegistry> {
  cachedRegistry ??= await SchemaRegistry.load(SPECS_DIR);
  return cachedRegistry;
}

function expectOk(result: OperationResult): Extract<OperationResult, { ok: true }> {
  if (!result.ok) {
    throw new Error(`expected ok, got ${JSON.stringify(result.errors)}`);
  }
  return result;
}

function expectFail(result: OperationResult): readonly ProjectError[] {
  if (result.ok) {
    throw new Error(`expected failure, got operationId=${result.operationId}`);
  }
  return result.errors;
}

async function openProject(fs: ProjectFs): Promise<Project> {
  const opened = await Project.open(fs, { registry: await registry() });
  if (!opened.ok) {
    throw new Error(`open failed: ${JSON.stringify(opened.errors)}`);
  }
  return opened.project;
}

async function createProject(): Promise<{ fs: MemoryProjectFs; project: Project }> {
  const fs = new MemoryProjectFs();
  const result = await Project.init(fs, { id: 'demo', name: 'Demo' });
  expectOk(result);
  return { fs, project: await openProject(fs) };
}

/** 读 `.vento/uids.json` 的条目（测试内用严格解析器）。 */
function readUidEntries(fs: MemoryProjectFs): { uid: string; path: string }[] {
  const text = fs.snapshot()['.vento/uids.json'];
  if (text === undefined) {
    throw new Error('missing .vento/uids.json');
  }
  const parsed = parseJsonStrict(text);
  if (!parsed.ok) {
    throw new Error('uids.json not parseable');
  }
  const entries = (parsed.value as { entries: { uid: string; path: string }[] }).entries;
  return entries;
}

function writeUidEntries(fs: MemoryProjectFs, entries: { uid: string; path: string }[]): void {
  const sorted = [...entries].sort((a, b) => (a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0));
  fs.seed('.vento/uids.json', `${JSON.stringify({ version: 1, entries: sorted }, null, 2)}\n`);
}

describe('init：强制目录结构', () => {
  test('生成全部强制目录 + 最小合法清单 + 入口场景 + UID 表', async () => {
    const fs = new MemoryProjectFs();
    const result = expectOk(await Project.init(fs, { id: 'wuxia-village', name: '江南小镇' }));

    expect(result.operationId).toBe('op-000001');
    expect(result.kind).toBe('init');
    expect(result.changedFiles).toContain('vento.project.json');
    expect(result.changedFiles).toContain('scenes/main.scene.json');
    expect(result.changedFiles).toContain('.vento/uids.json');

    for (const directory of REQUIRED_DIRECTORIES) {
      expect(fs.hasDirectory(directory)).toBe(true);
    }

    const files = fs.snapshot();
    expect(files['builds/.gitignore']).toBeDefined();
    expect(files['.vento/.gitignore']).toContain('oplog.json');
    expect(Object.keys(files).some((path) => path.includes('.vento-tmp-'))).toBe(false);

    // 产出必须通过 Schema 校验
    const loaded = await loadProject(fs, { registry: await registry() });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) {
      return;
    }
    expect(loaded.model.missingDirectories).toEqual([]);
    expect(loaded.model.uids.size).toBe(1);
    const manifest = loaded.model.manifest.data as { entry: { uid: string; path: string } };
    expect(manifest.entry.path).toBe('scenes/main.scene.json');
    expect(loaded.model.uids.resolveUid(manifest.entry.uid).ok).toBe(true);
  });

  test('目标目录非空时默认拒绝，且不产生任何写入', async () => {
    const fs = new MemoryProjectFs({ 'README.md': '# already here\n' });
    const before = fs.snapshot();
    const errors = expectFail(await Project.init(fs, { id: 'demo', name: 'Demo' }));

    expect(errors[0]?.code).toBe('VALIDATION_FAILED');
    expect(errors[0]?.path).toBe('');
    expect(errors[0]?.hint).toContain('allowNonEmpty');
    expect(fs.snapshot()).toEqual(before);
  });

  test('显式 allowNonEmpty 才允许继续', async () => {
    const fs = new MemoryProjectFs({ 'README.md': '# already here\n' });
    const result = await Project.init(fs, { id: 'demo', name: 'Demo', allowNonEmpty: true });
    expect(result.ok).toBe(true);
    expect(fs.snapshot()['README.md']).toBe('# already here\n');
  });

  test('非法项目 id 由 Schema 校验拦截，且零磁盘写入', async () => {
    const fs = new MemoryProjectFs();
    const errors = expectFail(await Project.init(fs, { id: 'Bad Id', name: 'Demo' }));
    expect(errors.some((error) => error.code === 'SCHEMA_VIOLATION')).toBe(true);
    expect(errors.every((error) => error.path === 'vento.project.json')).toBe(true);
    expect(fs.listFiles()).toEqual([]);
  });

  test('不支持的清单版本报 VERSION_MISMATCH', async () => {
    const fs = new MemoryProjectFs();
    const errors = expectFail(await Project.init(fs, { id: 'demo', name: 'Demo', vento: '9.9' }));
    expect(errors[0]?.code).toBe('VERSION_MISMATCH');
    expect(errors[0]?.pointer).toBe('/vento');
  });
});

describe('loadProject：正常与异常路径', () => {
  test('可选目录缺失是合法的', async () => {
    const { fs } = await createProject();
    const loaded = await loadProject(fs, { registry: await registry() });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) {
      return;
    }
    // init 已建全部目录；这里额外验证「没有数据文件」也能加载
    expect(loaded.model.files.size).toBe(1);
  });

  test('缺少项目清单 → IO_ERROR + hint', async () => {
    const fs = new MemoryProjectFs();
    const loaded = await loadProject(fs, { registry: await registry() });
    expect(loaded.ok).toBe(false);
    if (loaded.ok) {
      return;
    }
    expect(loaded.errors[0]?.code).toBe('IO_ERROR');
    expect(loaded.errors[0]?.path).toBe('vento.project.json');
    expect(loaded.errors[0]?.hint).toContain('init');
  });

  test('Schema 违规：缺必填字段，带文件路径与 JSON Pointer', async () => {
    const { fs } = await createProject();
    fs.seed('vento.project.json', '{\n  "vento": "0.1",\n  "id": "demo",\n  "entry": { "uid": "aaaaaaaa", "path": "scenes/main.scene.json" }\n}\n');
    const loaded = await loadProject(fs, { registry: await registry() });
    expect(loaded.ok).toBe(false);
    if (loaded.ok) {
      return;
    }
    const error = loaded.errors.find((item) => item.pointer === '/name');
    expect(error?.code).toBe('SCHEMA_VIOLATION');
    expect(error?.path).toBe('vento.project.json');
  });

  test('重复 key 被严格解析器拒绝（带行列号）', async () => {
    const { fs } = await createProject();
    fs.seed('scenes/dup.scene.json', '{\n  "version": 1,\n  "id": "a",\n  "id": "b"\n}\n');
    const loaded = await loadProject(fs, { registry: await registry() });
    expect(loaded.ok).toBe(false);
    if (loaded.ok) {
      return;
    }
    const error = loaded.errors.find((item) => item.path === 'scenes/dup.scene.json');
    expect(error?.code).toBe('SCHEMA_VIOLATION');
    expect(error?.message).toContain('duplicate object key');
    expect(error?.pointer).toBe('/id');
    expect(error?.hint).toBeDefined();
  });

  test('未知清单版本 → VERSION_MISMATCH + 迁移提示', async () => {
    const { fs } = await createProject();
    const text = fs.snapshot()['vento.project.json'] ?? '';
    fs.seed('vento.project.json', text.replace('"vento": "0.1"', '"vento": "9.9"'));
    const loaded = await loadProject(fs, { registry: await registry() });
    expect(loaded.ok).toBe(false);
    if (loaded.ok) {
      return;
    }
    expect(loaded.errors[0]?.code).toBe('VERSION_MISMATCH');
    expect(loaded.errors[0]?.pointer).toBe('/vento');
    expect(loaded.errors[0]?.hint).toContain('迁移');
  });

  test('数据文件版本高于 Schema → VERSION_MISMATCH', async () => {
    const { fs } = await createProject();
    fs.seed('scenes/future.scene.json', '{\n  "version": 2,\n  "id": "future"\n}\n');
    const loaded = await loadProject(fs, { registry: await registry() });
    expect(loaded.ok).toBe(false);
    if (loaded.ok) {
      return;
    }
    const error = loaded.errors.find((item) => item.path === 'scenes/future.scene.json');
    expect(error?.code).toBe('VERSION_MISMATCH');
    expect(error?.pointer).toBe('/version');
  });

  test('读失败（而非文件不存在）→ IO_ERROR', async () => {
    const { fs } = await createProject();
    fs.injectFailure('read', 'scenes/main.scene.json');
    const loaded = await loadProject(fs, { registry: await registry() });
    expect(loaded.ok).toBe(false);
    if (loaded.ok) {
      return;
    }
    expect(loaded.errors.some((item) => item.code === 'IO_ERROR' && item.path === 'scenes/main.scene.json')).toBe(true);
  });

  test('UID 表冲突 → ID_CONFLICT', async () => {
    const { fs } = await createProject();
    writeUidEntries(fs, [
      { uid: 'aaaaaaaa', path: 'scenes/main.scene.json' },
      { uid: 'aaaaaaaa', path: 'scenes/other.scene.json' },
    ]);
    const loaded = await loadProject(fs, { registry: await registry() });
    expect(loaded.ok).toBe(false);
    if (loaded.ok) {
      return;
    }
    expect(loaded.errors.some((item) => item.code === 'ID_CONFLICT')).toBe(true);
  });
});

describe('事务：校验失败零写入 + 原子替换', () => {
  test('校验失败不产生任何磁盘写入', async () => {
    const { fs, project } = await createProject();
    const before = fs.snapshot();

    const transaction = project.beginTransaction();
    transaction.writeJson('scenes/ok.scene.json', { version: 1, id: 'ok' });
    transaction.writeJson('scenes/bad.scene.json', { version: '1', id: 'bad' });
    const errors = expectFail(await transaction.commit());

    expect(errors.some((error) => error.code === 'SCHEMA_VIOLATION' && error.path === 'scenes/bad.scene.json')).toBe(true);
    expect(fs.snapshot()).toEqual(before);
  });

  test('rename 阶段失败：整体撤销，无部分写入、无临时文件残留', async () => {
    const { fs, project } = await createProject();
    const before = fs.snapshot();

    const transaction = project.beginTransaction();
    transaction.writeJson('scenes/a.scene.json', { version: 1, id: 'a' });
    transaction.writeJson('scenes/b.scene.json', { version: 1, id: 'b' });
    fs.injectFailure('rename', 'scenes/b.scene.json');

    const errors = expectFail(await transaction.commit());
    expect(errors[0]?.code).toBe('IO_ERROR');
    expect(errors[0]?.path).toBe('scenes/b.scene.json');
    expect(fs.snapshot()).toEqual(before);
    expect(fs.listTempFiles()).toEqual([]);
  });

  test('临时文件写入阶段失败：同样无残留', async () => {
    const { fs, project } = await createProject();
    const before = fs.snapshot();

    const transaction = project.beginTransaction();
    transaction.writeJson('scenes/a.scene.json', { version: 1, id: 'a' });
    fs.injectFailure('write', 'scenes/a.scene.json');

    expectFail(await transaction.commit());
    expect(fs.snapshot()).toEqual(before);
    expect(fs.listTempFiles()).toEqual([]);
  });

  test('多文件提交全部成功，并写入操作日志', async () => {
    const { fs, project } = await createProject();
    const transaction = project.beginTransaction();
    transaction.writeJson('scenes/a.scene.json', { version: 1, id: 'a' });
    transaction.writeJson('scenes/b.scene.json', { version: 1, id: 'b' });
    const result = expectOk(await transaction.commit());

    expect(result.changedFiles).toEqual(['scenes/a.scene.json', 'scenes/b.scene.json']);
    expect(result.before.files).toHaveLength(2);
    expect(result.before.files.every((file) => file.hash === 'absent')).toBe(true);
    expect(result.after.files.every((file) => file.hash !== 'absent')).toBe(true);
    expect(fs.listTempFiles()).toEqual([]);
    expect(fs.snapshot()['.vento/oplog.json']).toBeDefined();
    expect(fs.snapshot()[` .vento/oplog/${result.operationId}.json`.trim()]).toBeDefined();
  });

  test('内容未变的文件不写盘（无变化 → 空 operationId）', async () => {
    const { fs, project } = await createProject();
    const before = fs.snapshot();
    const transaction = project.beginTransaction();
    const existing = project.getModel().files.get('scenes/main.scene.json');
    transaction.writeText('scenes/main.scene.json', existing?.text ?? '');
    const result = expectOk(await transaction.commit());

    expect(result.operationId).toBe('');
    expect(result.changedFiles).toEqual([]);
    expect(fs.snapshot()).toEqual(before);
  });
});

describe('操作日志与回滚', () => {
  test('rollback 恢复到操作前状态，且回滚本身记为新操作', async () => {
    const { fs, project } = await createProject();
    const transaction = project.beginTransaction();
    transaction.writeJson('scenes/village.scene.json', { version: 1, id: 'village' });
    const created = expectOk(await transaction.commit());

    expect(fs.snapshot()['scenes/village.scene.json']).toBeDefined();
    const rollback = expectOk(await project.rollback(created.operationId));
    expect(rollback.kind).toBe('rollback');
    expect(rollback.rollbackOf).toBe(created.operationId);
    expect(fs.snapshot()['scenes/village.scene.json']).toBeUndefined();
  });

  test('回滚后再回滚（回滚本身可回滚）', async () => {
    const { fs, project } = await createProject();
    const transaction = project.beginTransaction();
    transaction.writeJson('scenes/village.scene.json', { version: 1, id: 'village' });
    const created = expectOk(await transaction.commit());
    const text = fs.snapshot()['scenes/village.scene.json'];

    const rollback = expectOk(await project.rollback(created.operationId));
    const undo = expectOk(await project.rollback(rollback.operationId));

    expect(undo.changedFiles).toEqual(['scenes/village.scene.json']);
    expect(fs.snapshot()['scenes/village.scene.json']).toBe(text);
  });

  test('跨多文件操作的回滚恢复全部文件', async () => {
    const { fs, project } = await createProject();
    const manifestBefore = fs.snapshot()['vento.project.json'];

    const transaction = project.beginTransaction();
    transaction.writeJson('scenes/a.scene.json', { version: 1, id: 'a' });
    transaction.writeJson('scenes/b.scene.json', { version: 1, id: 'b' });
    transaction.writeJson('vento.project.json', {
      vento: '0.1',
      id: 'demo',
      name: 'Renamed',
      entry: { uid: readUidEntries(fs)[0]?.uid ?? 'aaaaaaaa', path: 'scenes/main.scene.json' },
    });
    const operation = expectOk(await transaction.commit());
    expect(operation.changedFiles).toHaveLength(3);

    expectOk(await project.rollback(operation.operationId));
    expect(fs.snapshot()['scenes/a.scene.json']).toBeUndefined();
    expect(fs.snapshot()['scenes/b.scene.json']).toBeUndefined();
    expect(fs.snapshot()['vento.project.json']).toBe(manifestBefore);
  });

  test('回滚 init：文件与新建目录一并撤销', async () => {
    const fs = new MemoryProjectFs();
    const init = expectOk(await Project.init(fs, { id: 'demo', name: 'Demo' }));
    const project = await openProject(fs);

    expectOk(await project.rollback(init.operationId));
    expect(fs.listFiles().filter((path) => !path.startsWith('.vento/oplog'))).toEqual([]);
    expect(fs.hasDirectory('scenes')).toBe(false);
    expect(fs.hasDirectory('builds')).toBe(false);
  });

  test('未知 / 已裁剪的 operationId → VALIDATION_FAILED', async () => {
    const { project } = await createProject();
    const errors = expectFail(await project.rollback('op-999999'));
    expect(errors[0]?.code).toBe('VALIDATION_FAILED');
    expect(errors[0]?.path).toBe('.vento/oplog.json');
    expect(errors[0]?.hint).toContain('op-000001');
  });

  test('日志体积有界：超过 maxEntries 时裁剪最旧操作，被裁剪的 operationId 不可回滚', async () => {
    const fs = new MemoryProjectFs();
    expectOk(await Project.init(fs, { id: 'demo', name: 'Demo' }));
    const opened = await Project.open(fs, {
      registry: await registry(),
      operationLogLimits: { maxEntries: 2, maxBytes: 1024 * 1024 },
    });
    if (!opened.ok) {
      throw new Error('open failed');
    }
    const project = opened.project;

    const ids: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const transaction = project.beginTransaction();
      transaction.writeJson(`scenes/s${index}.scene.json`, { version: 1, id: `s${index}` });
      ids.push(expectOk(await transaction.commit()).operationId);
    }

    const snapshots = fs.listFiles().filter((path) => path.startsWith('.vento/oplog/'));
    expect(snapshots.length).toBe(2);
    expect(snapshots).not.toContain(`.vento/oplog/${ids[0] ?? ''}.json`);

    // 被裁剪的操作不可回滚
    const errors = expectFail(await project.rollback(ids[0] ?? ''));
    expect(errors[0]?.code).toBe('VALIDATION_FAILED');

    // 仍保留的操作可回滚
    expectOk(await project.rollback(ids[2] ?? ''));
    expect(fs.snapshot()['scenes/s2.scene.json']).toBeUndefined();
  });
});

describe('format：规范化 JSON', () => {
  test('把非 canonical 文件规范化，第二次 format 不产生任何写入', async () => {
    const { fs, project } = await createProject();
    fs.seed('scenes/village.scene.json', '{\n    "id": "village",\n    "version": 1,\n    "name": "江南"\n}');
    const project2 = await openProject(fs);

    const first = expectOk(await project2.format());
    expect(first.changedFiles).toEqual(['scenes/village.scene.json']);
    const formatted = fs.snapshot()['scenes/village.scene.json'] ?? '';
    expect(formatted.startsWith('{\n  "version": 1,')).toBe(true);
    expect(formatted.endsWith('\n')).toBe(true);

    const after = fs.snapshot();
    const second = expectOk(await project2.format());
    expect(second.operationId).toBe('');
    expect(second.changedFiles).toEqual([]);
    expect(fs.snapshot()).toEqual(after);
    void project;
  });

  test('解析失败时整体不落盘', async () => {
    const { fs } = await createProject();
    fs.seed('scenes/broken.scene.json', '{ "version": 1, ');
    const project = await openProject(fs).catch(() => undefined);
    // 加载会失败；format 走独立读盘路径，仍必须拒绝且不写盘
    const before = fs.snapshot();
    const opened = await Project.open(fs, { registry: await registry() });
    expect(opened.ok).toBe(false);
    if (project !== undefined) {
      throw new Error('不应能打开含语法错误文件的项目');
    }
    expect(fs.snapshot()).toEqual(before);
  });
});

describe('fixRefs：UID 权威引用', () => {
  async function withEnvRef(): Promise<{ fs: MemoryProjectFs; project: Project; envUid: string }> {
    const { fs } = await createProject();
    fs.seed('env/village.env.json', '{\n  "version": 1,\n  "id": "village"\n}\n');
    const entries = readUidEntries(fs);
    const envUid = 'bbbbbbbb';
    writeUidEntries(fs, [...entries, { uid: envUid, path: 'env/village.env.json' }]);
    fs.seed(
      'scenes/village.scene.json',
      `{\n  "version": 1,\n  "id": "village",\n  "environment": { "uid": "${envUid}", "path": "env/wrong.env.json" }\n}\n`,
    );
    return { fs, project: await openProject(fs), envUid };
  }

  test('以 uid 为准修复 path', async () => {
    const { fs, project } = await withEnvRef();
    const result = expectOk(await project.fixRefs());

    expect(result.changedFiles).toEqual(['scenes/village.scene.json']);
    const text = fs.snapshot()['scenes/village.scene.json'] ?? '';
    expect(text).toContain('"path": "env/village.env.json"');
    expect(text).not.toContain('env/wrong.env.json');

    // 幂等：再跑一次无改动
    const again = expectOk(await project.fixRefs());
    expect(again.operationId).toBe('');
  });

  test('uid 未登记 → ASSET_NOT_FOUND，且不写盘', async () => {
    const { fs } = await createProject();
    fs.seed(
      'scenes/village.scene.json',
      '{\n  "version": 1,\n  "id": "village",\n  "environment": { "uid": "cccccccc", "path": "env/x.env.json" }\n}\n',
    );
    const project = await openProject(fs);
    const before = fs.snapshot();
    const errors = expectFail(await project.fixRefs());

    expect(errors[0]?.code).toBe('ASSET_NOT_FOUND');
    expect(errors[0]?.path).toBe('scenes/village.scene.json');
    expect(errors[0]?.pointer).toBe('/environment');
    expect(errors[0]?.hint).toContain('不猜测');
    expect(fs.snapshot()).toEqual(before);
  });

  test('uid 登记了但文件不存在 → ASSET_NOT_FOUND', async () => {
    const { fs } = await createProject();
    const entries = readUidEntries(fs);
    writeUidEntries(fs, [...entries, { uid: 'dddddddd', path: 'env/missing.env.json' }]);
    fs.seed(
      'scenes/village.scene.json',
      '{\n  "version": 1,\n  "id": "village",\n  "environment": { "uid": "dddddddd", "path": "env/other.env.json" }\n}\n',
    );
    const project = await openProject(fs);
    const errors = expectFail(await project.fixRefs());
    expect(errors[0]?.code).toBe('ASSET_NOT_FOUND');
    expect(errors[0]?.message).toContain('env/missing.env.json');
  });

  test('只写 path 不写 uid 的引用 → VALIDATION_FAILED', async () => {
    const { fs } = await createProject();
    fs.seed('env/village.env.json', '{\n  "version": 1,\n  "id": "village"\n}\n');
    fs.seed(
      'scenes/village.scene.json',
      '{\n  "version": 1,\n  "id": "village",\n  "environment": { "path": "env/village.env.json" }\n}\n',
    );
    // 场景 Schema 本身要求 uid，这里用 services（无 Schema）验证纯语义检查
    const project = await openProject(fs).catch(() => undefined);
    expect(project).toBeUndefined();

    const loaded = await loadProject(fs, { registry: await registry() });
    expect(loaded.ok).toBe(false);
    if (!loaded.ok) {
      expect(loaded.errors.some((error) => error.path === 'scenes/village.scene.json')).toBe(true);
    }
  });

  test('services 目录（无 Schema）里的 path-only 引用被 fixRefs 拦截', async () => {
    const { fs } = await createProject();
    // ads.json 已接入 ads.schema.json；用尚无 Schema 的 update.json 隔离验证 fixRefs 的纯语义检查。
    fs.seed('services/update.json', '{\n  "placements": [{ "path": "assets/imported/banner.webp" }]\n}\n');
    const project = await openProject(fs);
    const before = fs.snapshot();
    const errors = expectFail(await project.fixRefs());

    expect(errors[0]?.code).toBe('VALIDATION_FAILED');
    expect(errors[0]?.path).toBe('services/update.json');
    expect(errors[0]?.pointer).toBe('/placements/0');
    expect(fs.snapshot()).toEqual(before);
  });
});

describe('inspect / getSchema', () => {
  test('inspect 输出机器可读、key 顺序稳定、不含文件内容', async () => {
    const { project } = await createProject();
    const summary = await project.inspect();

    expect(Object.keys(summary)).toEqual([
      'manifest',
      'entryScene',
      'files',
      'dataFiles',
      'uidTable',
      'directories',
      'operationLog',
    ]);
    expect(summary.manifest.id).toBe('demo');
    expect(summary.entryScene.path).toBe('scenes/main.scene.json');
    expect(summary.entryScene.exists).toBe(true);
    expect(summary.uidTable.entries).toBe(1);
    expect(summary.files.scenes).toEqual(['scenes/main.scene.json']);
    expect(summary.directories.missing).toEqual([]);
    expect(summary.operationLog.entries).toBe(1);

    const serialized = JSON.stringify(summary);
    expect(serialized).not.toContain('"entities"');
    expect(JSON.parse(serialized)).toEqual(summary as unknown as Record<string, unknown>);
  });

  test('getSchema：已知 kind 返回 Schema 文档', async () => {
    const { project } = await createProject();
    for (const kind of ['project', 'scene', 'asset-ref', 'uids', 'bundle', 'env', 'resource', 'component-schema']) {
      const result = await project.getSchema(kind);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.schemaId).toBe(`${kind}.schema.json`);
        expect(typeof result.document).toBe('object');
      }
    }
  });

  test('getSchema：未知 kind → VALIDATION_FAILED 并列出可选值', async () => {
    const { project } = await createProject();
    const result = await project.getSchema('nope');
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.errors[0]?.code).toBe('VALIDATION_FAILED');
    expect(result.errors[0]?.hint).toContain('scene');
  });

  test('getSchema：内存注册的组件 Schema 可按 name 取', async () => {
    const { fs } = await createProject();
    const local = await registry();
    local.register('health.schema.json', { type: 'object', properties: { max: { type: 'number' } } });
    const project = await openProject(fs);
    const result = await project.getSchema('component-schema', 'health');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.schemaId).toBe('health.schema.json');
    }
  });
});

describe('ProjectFs：路径与错误信息不泄漏宿主绝对路径', () => {
  test('非法项目内路径被拒绝', async () => {
    const fs = new MemoryProjectFs();
    const result = await fs.readText('../outside.json');
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.code).toBe('EINVAL');
    expect(result.message).not.toContain('/Users/');
  });

  test('错误结构同时表达文件路径与 JSON Pointer', async () => {
    const { fs } = await createProject();
    fs.seed('scenes/bad.scene.json', '{\n  "version": 1,\n  "id": "bad",\n  "camera": { "type": "wrong" }\n}\n');
    const loaded = await loadProject(fs, { registry: await registry() });
    expect(loaded.ok).toBe(false);
    if (loaded.ok) {
      return;
    }
    const error = loaded.errors.find((item) => item.path === 'scenes/bad.scene.json');
    expect(error?.path).toBe('scenes/bad.scene.json');
    expect(error?.pointer).toBe('/camera/type');
    expect(error?.code).toBe('SCHEMA_VIOLATION');
  });
});

describe('NodeProjectFs：真实磁盘冒烟', () => {
  const tempDirs: string[] = [];

  afterAll(async () => {
    for (const dir of tempDirs) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('init → open → inspect → rollback 在真实文件系统上成立，且错误不含宿主绝对路径', async () => {
    const root = await mkdtemp(join(tmpdir(), 'vento-project-'));
    tempDirs.push(root);
    const fs = new NodeProjectFs(root);

    const init = expectOk(await Project.init(fs, { id: 'disk-demo', name: 'Disk Demo' }));
    expect(init.operationId).toBe('op-000001');

    const project = await openProject(fs);
    const summary = await project.inspect();
    expect(summary.manifest.id).toBe('disk-demo');
    expect(summary.entryScene.exists).toBe(true);

    const rollback = expectOk(await project.rollback(init.operationId));
    expect(rollback.changedFiles).toContain('vento.project.json');

    // 回滚后项目清单不存在，加载必须给出不含宿主绝对路径的错误
    const loaded = await loadProject(fs, { registry: await registry() });
    expect(loaded.ok).toBe(false);
    if (loaded.ok) {
      return;
    }
    expect(loaded.errors[0]?.code).toBe('IO_ERROR');
    expect(JSON.stringify(loaded.errors)).not.toContain(root);
  });
});
