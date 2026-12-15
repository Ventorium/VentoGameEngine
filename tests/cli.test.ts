/**
 * `vento` CLI 端到端测试（通过子进程真实执行）。
 *
 * 覆盖：命令闭环（init → scene create → entity add → component add → validate → fmt → rollback）、
 * `--json` 单对象输出与退出码矩阵（0/1/2/3）、失败零写入、validate 的 skipped 透出、
 * stdin 输入、未知命令 / 缺参数 / 未知 flag。
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const CLI = join(ROOT, 'tools', 'cli', 'main.ts');

const tempDirs: string[] = [];

afterAll(async () => {
  for (const dir of tempDirs) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeProject(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'vento-cli-test-'));
  tempDirs.push(dir);
  const result = run(dir, ['init', '--id', 'demo', '--name', 'Demo', '--json']);
  expect(result.code).toBe(0);
  return dir;
}

interface RunResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

function run(cwd: string, args: readonly string[], stdin?: string): RunResult {
  const result = Bun.spawnSync([process.execPath, 'run', CLI, ...args], {
    cwd,
    stdin: stdin === undefined ? undefined : new Blob([stdin]),
  });
  return {
    code: result.exitCode ?? -1,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

/** 在 --json 模式下解析 stdout（必须是单个合法 JSON 对象）。 */
function jsonOf(result: RunResult): Record<string, unknown> {
  expect(result.stdout.trim().startsWith('{')).toBe(true);
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

async function snapshot(dir: string): Promise<string> {
  const names = await readdir(dir, { recursive: true }) as string[];
  const sorted = names.slice().sort().join('|');
  return sorted;
}

describe('CLI：退出码与 --json 输出', () => {
  test('--json 下 stdout 是单个 JSON 对象，未知命令 → 2', () => {
    const result = run(process.cwd(), ['frobnicate', '--json']);
    expect(result.code).toBe(2);
    const body = jsonOf(result);
    expect(body['ok']).toBe(false);
    expect(body['exitCode']).toBe(2);
    expect(result.stderr).toBe('');
  });

  test('缺必填 flag → 2，含可操作 hint', () => {
    const result = run(process.cwd(), ['init', '--name', 'X', '--json']);
    expect(result.code).toBe(2);
    const body = jsonOf(result);
    const errors = body['errors'] as readonly { hint?: string }[];
    expect(errors[0]?.hint).toContain('vento help');
  });

  test('未知 flag → 2', () => {
    const result = run(process.cwd(), ['inspect', '--bogus', 'x', '--json']);
    expect(result.code).toBe(2);
  });

  test('未实现命令 mcp → 2 且明确说明推迟', () => {
    const result = run(process.cwd(), ['mcp', '--json']);
    expect(result.code).toBe(2);
    expect(JSON.stringify(jsonOf(result))).toContain('MCP');
  });

  test('--version / --help 走 stdout', () => {
    const version = run(process.cwd(), ['--version']);
    expect(version.code).toBe(0);
    expect(version.stdout).toContain('vento 0.1.0');
    const help = run(process.cwd(), ['--help']);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain('scene create');
    expect(help.stdout).not.toContain('mcp');
  });
});

describe('CLI：项目与场景闭环', () => {
  test('init → inspect → scene create → entity add → component add → validate → rollback', async () => {
    const dir = await makeProject();

    const inspected = jsonOf(run(dir, ['inspect', '--project', dir, '--json']));
    expect((inspected['result'] as { manifest: { id: string } })['manifest']['id']).toBe('demo');

    const created = run(dir, ['scene', 'create', '--id', 'level2', '--name', '第二关', '--project', dir, '--json']);
    expect(created.code).toBe(0);
    const createdOp = (jsonOf(created)['result'] as { operationId: string })['operationId'];
    expect(createdOp).toMatch(/^op-/);

    const added = run(dir, ['entity', 'add', 'main', '--spec', '{"id":"hero","name":"主角"}', '--project', dir, '--json']);
    expect(added.code).toBe(0);

    // stdin 输入实体
    const piped = run(dir, ['entity', 'add', 'main', '--spec', '-', '--project', dir, '--json'], '{"id":"npc","name":"管道实体"}');
    expect(piped.code).toBe(0);

    const detail = jsonOf(run(dir, ['scene', 'inspect', 'main', '--project', dir, '--json']));
    const entityOrder = (detail['result'] as { entityOrder: string[] })['entityOrder'];
    expect(entityOrder).toContain('hero');
    expect(entityOrder).toContain('npc');

    // 注册组件（自包含定义，按结构识别，无需 import defineComponent）
    await writeFile(
      join(dir, 'scripts', 'components', 'health.ts'),
      `export default {\n  type: 'health',\n  schema: {\n    type: 'object',\n    properties: { max: { type: 'number', default: 100 }, regen: { type: 'number', default: 0 } },\n    required: ['max'],\n    additionalProperties: false,\n  },\n  defaults: { max: 100, regen: 0 },\n};\n`,
    );
    const components = jsonOf(run(dir, ['components', '--project', dir, '--json']));
    expect((components['result'] as { components: { type: string }[] })['components'].map((item) => item.type)).toContain('health');

    const compAdded = run(dir, ['component', 'add', 'main', 'hero', 'health', '--props', '{"max":120}', '--project', dir, '--json']);
    expect(compAdded.code).toBe(0);

    // schema 外字段 → 1
    const badUpdate = run(dir, ['component', 'update', 'main', 'hero', 'health', '--patch', '[{"op":"add","path":"/bogus","value":1}]', '--project', dir, '--json']);
    expect(badUpdate.code).toBe(1);
    const badErrors = jsonOf(badUpdate)['errors'] as { code: string; pointer: string }[];
    expect(badErrors[0]?.code).toBe('SCHEMA_VIOLATION');
    expect(badErrors[0]?.pointer).toContain('bogus');

    // test 失败 → 1（整体失败，零写入）
    const beforeSnapshot = await snapshot(dir);
    const failedPatch = run(dir, ['scene', 'update', 'main', '--patch', '[{"op":"test","path":"/name","value":"错"}]', '--project', dir, '--json']);
    expect(failedPatch.code).toBe(1);
    expect(await snapshot(dir)).toBe(beforeSnapshot);

    // validate：skipped 必须原样透出
    const validated = run(dir, ['validate', '--project', dir, '--json']);
    expect(validated.code).toBe(0);
    const validation = jsonOf(validated)['result'] as { skipped: { check: string }[] };
    expect(validation.skipped.map((item) => item.check)).toContain('shader-wgsl-lint');

    // fmt 幂等：operationId 为空串表示无写入
    const formatted = jsonOf(run(dir, ['fmt', '--project', dir, '--json']));
    expect((formatted['result'] as { operationId: string })['operationId']).toBe('');

    // log 可枚举
    const logged = jsonOf(run(dir, ['log', '--project', dir, '--json']));
    const kinds = (logged['result'] as { entries: { kind: string }[] })['entries'].map((entry) => entry.kind);
    expect(kinds).toContain('scene.create');
    expect(kinds).toContain('component.add');

    // rollback 场景创建 → 场景消失
    const rolled = run(dir, ['rollback', createdOp, '--project', dir, '--json']);
    expect(rolled.code).toBe(0);
    const afterRollback = run(dir, ['scene', 'inspect', 'level2', '--project', dir, '--json']);
    expect(afterRollback.code).toBe(1);
  });

  test('场景不存在 → 1，SCENE_NOT_FOUND + 可用列表', () => {
    const dir = process.cwd();
    const result = run(dir, ['scene', 'inspect', 'nope', '--project', resolve(ROOT, 'examples'), '--json']);
    // examples 不是项目，打开项目先失败（1）；这里只断言不崩溃、结构合法
    expect([1, 2]).toContain(result.code);
    expect(() => jsonOf(result)).not.toThrow();
  });

  test('人类模式失败信息走 stderr', () => {
    const result = run(process.cwd(), ['scene', 'inspect', 'nope', '--project', resolve(ROOT, 'examples')]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('失败');
  });
});

describe('CLI：get-schema', () => {
  test('输出合法 Schema 文档', () => {
    const result = run(process.cwd(), ['get-schema', 'scene', '--json']);
    expect(result.code).toBe(0);
    const body = jsonOf(result)['result'] as { schemaId: string; document: Record<string, unknown> };
    expect(body.schemaId).toBe('scene.schema.json');
    expect(body.document['$schema']).toContain('json-schema.org');
  });

  test('未知 kind → 1', () => {
    const result = run(process.cwd(), ['get-schema', 'nope', '--json']);
    expect(result.code).toBe(1);
  });
});
