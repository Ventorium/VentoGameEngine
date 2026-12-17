/**
 * `vento build` CLI 端到端测试（真实子进程 + 临时项目目录）。
 *
 * 覆盖：成功构建微信/浏览器目标、默认输出目录、--out、--json、--dry-run、
 * 目标/渠道/服务/分包/预算/非法 bundle 错误退出码与诊断、项目源文件零改动、帮助。
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { canonicalStringify } from '../packages/agent-sdk/src/index';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const CLI = join(ROOT, 'tools', 'cli', 'main.ts');
const tempDirs: string[] = [];

afterAll(async () => {
  for (const dir of tempDirs) {
    await rm(dir, { recursive: true, force: true });
  }
});

interface RunResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

function run(cwd: string, args: readonly string[]): RunResult {
  const result = Bun.spawnSync([process.execPath, 'run', CLI, ...args], { cwd });
  return {
    code: result.exitCode ?? -1,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

function jsonOf(result: RunResult): Record<string, unknown> {
  expect(result.stdout.trim().startsWith('{')).toBe(true);
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

interface CliError {
  readonly code: string;
  readonly path: string;
  readonly pointer: string;
  readonly message: string;
  readonly hint?: string;
}

function errorsOf(result: RunResult): readonly CliError[] {
  const body = jsonOf(result);
  expect(body['ok']).toBe(false);
  return body['errors'] as readonly CliError[];
}

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function bundleFile(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    id,
    name: id,
    delivery: 'bundled',
    priority: 1,
    estimatedBytes: 1024,
    includes: [],
    preloadWith: null,
    ...overrides,
  };
}

interface FixtureOptions {
  readonly targets?: Record<string, unknown>;
  readonly services?: readonly string[];
  readonly bundles?: readonly Record<string, unknown>[];
  readonly rawFiles?: Record<string, string>;
}

async function makeProject(options: FixtureOptions = {}): Promise<string> {
  const dir = await makeTempDir('vento-cli-build-');
  const init = run(ROOT, ['init', '--dir', dir, '--id', 'demo', '--name', 'Demo', '--json']);
  expect(init.code).toBe(0);
  const manifestPath = join(dir, 'vento.project.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<string, unknown>;
  manifest['targets'] = options.targets ?? {
    web: { platform: 'browser', channel: 'none' },
    wechat: {
      platform: 'wechat',
      channel: 'wechat',
      subpackages: ['bundles/chapter1.bundle.json'],
    },
  };
  if (options.services !== undefined) {
    manifest['services'] = options.services;
  }
  await writeFile(manifestPath, canonicalStringify(manifest), 'utf8');
  for (const bundle of options.bundles ?? []) {
    const id = String(bundle['id']);
    const relPath = typeof bundle['path'] === 'string' ? bundle['path'] : `bundles/${id}.bundle.json`;
    const { path: _path, ...body } = bundle;
    const full = join(dir, relPath);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, canonicalStringify(body), 'utf8');
  }
  for (const [relPath, content] of Object.entries(options.rawFiles ?? {})) {
    const full = join(dir, relPath);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content, 'utf8');
  }
  return dir;
}

async function snapshotSource(dir: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  const walk = async (current: string, prefix: string): Promise<void> => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (rel === 'builds' || rel.startsWith('builds/')) {
        continue;
      }
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full, rel);
      } else if (entry.isFile()) {
        files[rel] = await readFile(full, 'utf8');
      }
    }
  };
  await walk(dir, '');
  return files;
}

describe('vento build：帮助与用法', () => {
  test('全局帮助列出 build 分组；help build / build --help 包含全部 flags', () => {
    const general = run(ROOT, ['--help']);
    expect(general.code).toBe(0);
    expect(general.stdout).toContain('构建：');
    expect(general.stdout).toContain('build');
    expect(general.stdout).not.toContain('mcp');

    for (const args of [['help', 'build'], ['build', '--help']]) {
      const result = run(ROOT, args);
      expect(result.code).toBe(0);
      expect(result.stdout).toContain('vento build');
      expect(result.stdout).toContain('--target <name>');
      expect(result.stdout).toContain('--platform <platform>');
      expect(result.stdout).toContain('--channel <channel>');
      expect(result.stdout).toContain('--out <dir>');
      expect(result.stdout).toContain('--dry-run');
    }
  });

  test('用法错误（缺选择器 / 互斥参数 / 只有 channel / 非法 --out）→ 退出码 2', async () => {
    const dir = await makeProject({ bundles: [bundleFile('main')] });

    const missing = run(dir, ['build', '--project', dir, '--json']);
    expect(missing.code).toBe(2);
    expect(errorsOf(missing)[0]?.message).toContain('需要指定构建目标');

    const both = run(dir, ['build', '--project', dir, '--target', 'wechat', '--platform', 'wechat', '--json']);
    expect(both.code).toBe(2);
    expect(errorsOf(both)[0]?.message).toContain('--target');
    expect(errorsOf(both)[0]?.hint).toContain('二选一');

    const channelOnly = run(dir, ['build', '--project', dir, '--channel', 'none', '--json']);
    expect(channelOnly.code).toBe(2);
    expect(errorsOf(channelOnly)[0]?.hint).toContain('--platform');

    const outRoot = run(dir, ['build', '--project', dir, '--target', 'wechat', '--out', dir, '--json']);
    expect(outRoot.code).toBe(2);
    expect(errorsOf(outRoot)[0]?.message).toContain('项目根目录');
    expect(errorsOf(outRoot)[0]?.hint).toContain('builds/');

    const outSource = run(dir, ['build', '--project', dir, '--target', 'wechat', '--out', join(dir, 'bundles'), '--json']);
    expect(outSource.code).toBe(2);
    expect(errorsOf(outSource)[0]?.message).toContain('项目源目录');
  });
});

describe('vento build：成功路径', () => {
  test('微信目标（platform+channel）人类模式：输出摘要 + 默认 builds/wechat 产物 + 源文件不变', async () => {
    const dir = await makeProject({
      services: ['ads'],
      bundles: [
        bundleFile('main', { estimatedBytes: 1200 }),
        bundleFile('chapter1', { delivery: 'subpackage', estimatedBytes: 2048 }),
        bundleFile('far', { delivery: 'remote', estimatedBytes: 4096 }),
      ],
    });
    const before = await snapshotSource(dir);
    const result = run(dir, ['build', '--project', dir, '--platform', 'wechat', '--channel', 'wechat']);

    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain('构建目标：wechat');
    expect(result.stdout).toContain('platform=wechat, channel=wechat');
    expect(result.stdout).toContain('subpackages/chapter1/');
    expect(result.stdout).toContain('估算');
    expect(result.stdout).toContain('产物：build-manifest.json, game.json, remote-bundles.json');

    const outDir = join(dir, 'builds', 'wechat');
    expect(existsSync(join(outDir, 'game.json'))).toBe(true);
    expect(existsSync(join(outDir, 'build-manifest.json'))).toBe(true);
    expect(existsSync(join(outDir, 'remote-bundles.json'))).toBe(true);

    const game = JSON.parse(await readFile(join(outDir, 'game.json'), 'utf8')) as Record<string, unknown>;
    expect(game).toEqual({
      deviceOrientation: 'portrait',
      subpackages: [{ name: 'chapter1', root: 'subpackages/chapter1/' }],
    });
    const manifest = JSON.parse(await readFile(join(outDir, 'build-manifest.json'), 'utf8')) as {
      target: { name: string; platform: string; channel: string };
      packages: { main: { bundles: { id: string }[] }; subpackages: { name: string; root: string }[]; remote: { bundles: { id: string }[] } };
      budget: { estimated: boolean; passed: boolean; mainBytes: number; totalBytes: number };
    };
    expect(manifest.target).toMatchObject({ name: 'wechat', platform: 'wechat', channel: 'wechat' });
    expect(manifest.packages.main.bundles.map((item) => item.id)).toEqual(['main']);
    expect(manifest.packages.subpackages.map((item) => item.root)).toEqual(['subpackages/chapter1/']);
    expect(manifest.packages.remote.bundles.map((item) => item.id)).toEqual(['far']);
    expect(manifest.budget.estimated).toBe(true);
    expect(manifest.budget.passed).toBe(true);
    expect(manifest.budget.mainBytes).toBe(1200);
    expect(manifest.budget.totalBytes).toBe(3248);

    expect(await snapshotSource(dir)).toEqual(before);
  });

  test('微信目标 --json + --out：stdout 单个 JSON，产物写入指定目录，项目源文件不变', async () => {
    const dir = await makeProject({
      services: ['ads'],
      bundles: [
        bundleFile('main'),
        bundleFile('chapter1', { delivery: 'subpackage', estimatedBytes: 2048 }),
        bundleFile('far', { delivery: 'remote', estimatedBytes: 4096 }),
      ],
    });
    const outDir = join(await makeTempDir('vento-cli-out-'), 'wechat-out');
    const before = await snapshotSource(dir);

    const result = run(dir, ['build', '--project', dir, '--target', 'wechat', '--out', outDir, '--json']);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    const body = jsonOf(result);
    expect(body['command']).toBe('build');
    expect(body['ok']).toBe(true);
    expect(body['exitCode']).toBe(0);
    const payload = body['result'] as {
      target: { targetName: string; platform: string; channel: string; supportedServices: string[] };
      packages: { main: { estimatedBytes: number }; subpackages: { name: string }[]; remote: { estimatedBytes: number } };
      budget: { estimated: boolean; passed: boolean; basis: string; totalBytes: number };
      artifacts: string[];
      output: { dir: string; written: boolean; dryRun: boolean; files: string[] };
    };
    expect(payload.target).toMatchObject({ targetName: 'wechat', platform: 'wechat', channel: 'wechat' });
    expect(payload.target.supportedServices).toEqual(['ads']);
    expect(payload.packages.subpackages.map((item) => item.name)).toEqual(['chapter1']);
    expect(payload.budget.estimated).toBe(true);
    expect(payload.budget.passed).toBe(true);
    expect(payload.budget.basis).toBe('declared-estimatedBytes');
    expect(payload.artifacts).toEqual(['build-manifest.json', 'game.json', 'remote-bundles.json']);
    expect(payload.output).toEqual({
      dir: outDir,
      written: true,
      dryRun: false,
      files: ['build-manifest.json', 'game.json', 'remote-bundles.json'],
    });

    for (const name of payload.artifacts) {
      expect(existsSync(join(outDir, name))).toBe(true);
    }
    expect(existsSync(join(dir, 'builds', 'wechat'))).toBe(false);
    expect(await snapshotSource(dir)).toEqual(before);
  });

  test('重建输出目录：旧产物被清理、用户文件保留、无 staging 残留', async () => {
    const dir = await makeProject({ bundles: [bundleFile('main')] });
    const parent = await makeTempDir('vento-cli-atomic-');
    const outDir = join(parent, 'out');
    await mkdir(outDir, { recursive: true });
    await writeFile(join(outDir, 'game.json'), '{"stale":true}', 'utf8');
    await writeFile(join(outDir, 'build-manifest.json'), '{"stale":true}', 'utf8');
    await writeFile(join(outDir, 'remote-bundles.json'), '{"stale":true}', 'utf8');
    await writeFile(join(outDir, 'user-notes.txt'), 'keep', 'utf8');

    const result = run(dir, ['build', '--project', dir, '--target', 'web', '--out', outDir, '--json']);
    expect(result.code).toBe(0);
    expect(existsSync(join(outDir, 'game.json'))).toBe(false);
    const manifest = JSON.parse(await readFile(join(outDir, 'build-manifest.json'), 'utf8')) as Record<string, unknown>;
    expect(manifest['stale']).toBeUndefined();
    expect(await readFile(join(outDir, 'user-notes.txt'), 'utf8')).toBe('keep');
    const leftovers = (await readdir(parent)).filter((name) => name.startsWith('.vento-build-'));
    expect(leftovers).toEqual([]);
  });

  test('浏览器目标 browser+none：不生成 game.json，预算无平台限制', async () => {
    const dir = await makeProject({
      bundles: [bundleFile('main', { estimatedBytes: 555 })],
    });
    const result = run(dir, ['build', '--project', dir, '--target', 'web', '--json']);
    expect(result.code).toBe(0);
    const payload = jsonOf(result)['result'] as {
      target: { targetName: string; platform: string; channel: string };
      artifacts: string[];
      budget: { passed: boolean; limits: Record<string, unknown>; limitsSource: unknown; mainBytes: number };
    };
    expect(payload.target).toMatchObject({ targetName: 'web', platform: 'browser', channel: 'none' });
    expect(payload.artifacts).toEqual(['build-manifest.json', 'remote-bundles.json']);
    expect(payload.budget.passed).toBe(true);
    expect(payload.budget.limits).toEqual({
      mainBytes: null,
      totalBytes: null,
      independentSubpackageBytes: null,
      ordinarySubpackageBytes: null,
    });
    expect(payload.budget.limitsSource).toBeNull();
    expect(payload.budget.mainBytes).toBe(555);
    const outDir = join(dir, 'builds', 'web');
    expect(existsSync(join(outDir, 'game.json'))).toBe(false);
    expect(existsSync(join(outDir, 'build-manifest.json'))).toBe(true);
  });

  test('--dry-run：校验通过但不写文件', async () => {
    const dir = await makeProject({
      bundles: [bundleFile('chapter1', { delivery: 'subpackage', estimatedBytes: 10 })],
    });
    const outDir = join(await makeTempDir('vento-cli-dry-'), 'not-created');
    const result = run(dir, ['build', '--project', dir, '--target', 'wechat', '--dry-run', '--out', outDir, '--json']);
    expect(result.code).toBe(0);
    const payload = jsonOf(result)['result'] as {
      artifacts: string[];
      output: { dir: string; written: boolean; dryRun: boolean; files: string[] };
    };
    expect(payload.artifacts).toEqual(['build-manifest.json', 'game.json', 'remote-bundles.json']);
    expect(payload.output).toEqual({
      dir: outDir,
      written: false,
      dryRun: true,
      files: ['build-manifest.json', 'game.json', 'remote-bundles.json'],
    });
    expect(existsSync(outDir)).toBe(false);
  });
});

describe('vento build：失败诊断与退出码', () => {
  test('未知 target：退出码 1，stderr/hint 列出已声明目标与可用组合', async () => {
    const dir = await makeProject({ bundles: [bundleFile('chapter1', { delivery: 'subpackage' })] });
    const human = run(dir, ['build', '--project', dir, '--target', 'nope']);
    expect(human.code).toBe(1);
    expect(human.stdout).toBe('');
    expect(human.stderr).toContain('未声明目标');
    expect(human.stderr).toContain('nope');
    expect(human.stderr).toContain('web（browser+none）');
    expect(human.stderr).toContain('wechat（wechat+wechat）');
    expect(human.stderr).toContain('browser+none');
    expect(human.stderr).toContain('wechat+wechat');

    const json = run(dir, ['build', '--project', dir, '--target', 'nope', '--json']);
    expect(json.code).toBe(1);
    expect(json.stderr).toBe('');
    const errors = errorsOf(json);
    expect(errors[0]?.code).toBe('VALIDATION_FAILED');
    expect(errors[0]?.hint).toContain('browser+none');
    expect(errors[0]?.path).toBe('targets');
  });

  test('platform/channel 未在 targets 声明 → 退出码 1，hint 列出已声明目标', async () => {
    const dir = await makeProject({
      targets: { wechat: { platform: 'wechat', channel: 'wechat', subpackages: ['bundles/chapter1.bundle.json'] } },
      bundles: [bundleFile('chapter1', { delivery: 'subpackage' })],
    });
    const result = run(dir, ['build', '--project', dir, '--platform', 'browser', '--channel', 'none', '--json']);
    expect(result.code).toBe(1);
    const error = errorsOf(result)[0];
    expect(error?.message).toContain('未声明构建组合 browser+none');
    expect(error?.hint).toContain('wechat（wechat+wechat）');
    expect(error?.hint).toContain('browser+none');
  });

  test('未实现组合（browser+adsense）→ CAPABILITY_UNAVAILABLE + 可用组合；不写产物', async () => {
    const dir = await makeProject({
      targets: {
        webAds: { platform: 'browser', channel: 'adsense' },
      },
      bundles: [],
    });
    const result = run(dir, ['build', '--project', dir, '--target', 'webAds', '--json']);
    expect(result.code).toBe(1);
    const error = errorsOf(result)[0];
    expect(error?.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(error?.message).toContain('browser+adsense');
    expect(error?.hint).toContain('browser+none');
    expect(error?.hint).toContain('wechat+wechat');
    expect(existsSync(join(dir, 'builds', 'webAds'))).toBe(false);
  });

  test('项目 services 依赖平台不提供 → CAPABILITY_UNAVAILABLE，说明缺失服务与可用服务', async () => {
    const dir = await makeProject({
      services: ['ads', 'account'],
      bundles: [bundleFile('chapter1', { delivery: 'subpackage' })],
    });
    const result = run(dir, ['build', '--project', dir, '--target', 'wechat', '--json']);
    expect(result.code).toBe(1);
    const error = errorsOf(result)[0];
    expect(error?.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(error?.message).toContain('account');
    expect(error?.message).not.toContain('不满足项目声明的平台服务：ads');
    expect(error?.hint).toContain('该组合可用服务：ads');
    expect(error?.hint).toContain('browser+none');
    expect(existsSync(join(dir, 'builds', 'wechat'))).toBe(false);
  });

  test('非法 bundle Schema → Project API 拒绝（SCHEMA_VIOLATION），退出码 1', async () => {
    const dir = await makeProject({
      bundles: [],
      rawFiles: {
        'bundles/bad.bundle.json': canonicalStringify({ version: 1, id: 'Bad_ID', name: 'bad' }),
      },
    });
    const result = run(dir, ['build', '--project', dir, '--target', 'wechat', '--json']);
    expect(result.code).toBe(1);
    const errors = errorsOf(result);
    expect(errors.some((error) => error.code === 'SCHEMA_VIOLATION' && error.path === 'bundles/bad.bundle.json')).toBe(true);
    expect(existsSync(join(dir, 'builds', 'wechat'))).toBe(false);
  });

  test('非法 JSON bundle → 退出码 1，结构化错误', async () => {
    const dir = await makeProject({
      bundles: [],
      rawFiles: { 'bundles/broken.bundle.json': '{ "id": "broken", ' },
    });
    const result = run(dir, ['build', '--project', dir, '--target', 'wechat', '--json']);
    expect(result.code).toBe(1);
    const errors = errorsOf(result);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some((error) => error.path === 'bundles/broken.bundle.json')).toBe(true);
  });

  test('重复 bundle id → 退出码 1，提示重复', async () => {
    const dir = await makeProject({
      targets: { wechat: { platform: 'wechat', channel: 'wechat' } },
      bundles: [],
      rawFiles: {
        'bundles/a.bundle.json': canonicalStringify(bundleFile('dup')),
        'bundles/b.bundle.json': canonicalStringify(bundleFile('dup')),
      },
    });
    const result = run(dir, ['build', '--project', dir, '--target', 'wechat', '--json']);
    expect(result.code).toBe(1);
    const error = errorsOf(result)[0];
    expect(error?.code).toBe('VALIDATION_FAILED');
    expect(error?.message).toContain('重复');
  });

  test('subpackage bundle 未列入 target.subpackages → 退出码 1', async () => {
    const dir = await makeProject({
      targets: { wechat: { platform: 'wechat', channel: 'wechat' } },
      bundles: [bundleFile('chapter1', { delivery: 'subpackage' })],
    });
    const result = run(dir, ['build', '--project', dir, '--target', 'wechat', '--json']);
    expect(result.code).toBe(1);
    const error = errorsOf(result)[0];
    expect(error?.message).toContain('未在 targets.wechat.subpackages 中声明');
    expect(error?.hint).toContain('targets.wechat.subpackages');
    expect(existsSync(join(dir, 'builds', 'wechat'))).toBe(false);
  });

  test('browser 目标含 delivery=subpackage → CAPABILITY_UNAVAILABLE', async () => {
    const dir = await makeProject({
      bundles: [bundleFile('chapter1', { delivery: 'subpackage' })],
    });
    const result = run(dir, ['build', '--project', dir, '--target', 'web', '--json']);
    expect(result.code).toBe(1);
    const error = errorsOf(result)[0];
    expect(error?.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(error?.message).toContain('不支持平台分包');
    expect(error?.hint).toContain('bundled');
  });

  test('预算超限（主包 >4MB）→ 退出码 1，不写产物，human stderr 含 hint', async () => {
    const dir = await makeProject({
      targets: { wechat: { platform: 'wechat', channel: 'wechat' } },
      bundles: [bundleFile('main', { estimatedBytes: 4 * 1024 * 1024 + 1 })],
    });
    const outBase = await makeTempDir('vento-cli-budget-');
    const outDir = join(outBase, 'out');

    const human = run(dir, ['build', '--project', dir, '--target', 'wechat', '--out', outDir]);
    expect(human.code).toBe(1);
    expect(human.stderr).toContain('MAIN_PACKAGE_BUDGET_EXCEEDED');
    expect(human.stderr).toContain('主包');
    expect(human.stderr).toContain('hint:');
    expect(existsSync(outDir)).toBe(false);

    const json = run(dir, ['build', '--project', dir, '--target', 'wechat', '--out', outDir, '--json']);
    expect(json.code).toBe(1);
    const errors = errorsOf(json);
    expect(errors[0]?.code).toBe('VALIDATION_FAILED');
    expect(errors[0]?.message).toContain('MAIN_PACKAGE_BUDGET_EXCEEDED');
    expect(errors[0]?.hint).toContain('subpackage');
    expect(existsSync(outDir)).toBe(false);

    const dry = run(dir, ['build', '--project', dir, '--target', 'wechat', '--dry-run', '--out', outDir, '--json']);
    expect(dry.code).toBe(1);
    expect(existsSync(outDir)).toBe(false);
  });
});
