import { afterAll, describe, expect, test } from 'bun:test';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { generateSchemaTypes, pascalCase } from '../tools/gen-schema-types';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const SPECS_DIR = join(ROOT, 'specs');
const GENERATED_DIR = join(ROOT, 'packages', 'agent-sdk', 'src', 'generated');
const TOOL = join(ROOT, 'tools', 'gen-schema-types.ts');

const tempDirs: string[] = [];

afterAll(async () => {
  for (const dir of tempDirs) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeSpecsCopy(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'vento-specs-'));
  tempDirs.push(dir);
  await cp(SPECS_DIR, dir, { recursive: true });
  return dir;
}

function runTool(args: readonly string[]): { code: number; stdout: string; stderr: string } {
  const result = Bun.spawnSync([process.execPath, 'run', TOOL, ...args], { cwd: ROOT });
  return {
    code: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

describe('gen-schema-types：确定性', () => {
  test('两次生成逐字节相同', async () => {
    const first = await generateSchemaTypes(SPECS_DIR);
    const second = await generateSchemaTypes(SPECS_DIR);
    expect(second).toEqual(first);
    expect(first.length).toBeGreaterThan(0);
  });

  test('产物与仓库内已提交的产物完全一致', async () => {
    const files = await generateSchemaTypes(SPECS_DIR);
    for (const file of files) {
      const committed = await readFile(join(GENERATED_DIR, file.relativePath), 'utf8');
      expect(committed).toBe(file.content);
    }
  });

  test('文件头注明 generated + 来源 + 禁止手改', async () => {
    const files = await generateSchemaTypes(SPECS_DIR);
    for (const file of files) {
      expect(file.content).toContain('自动生成');
      expect(file.content).toContain('禁止手改');
      expect(file.content).toContain('tools/gen-schema-types.ts');
    }
  });

  test('产物覆盖 $defs、对象/数组/枚举/联合/additionalProperties 与跨文件 $ref', async () => {
    const files = new Map((await generateSchemaTypes(SPECS_DIR)).map((file) => [file.relativePath, file.content]));

    const scene = files.get('scene.ts') ?? '';
    expect(scene).toContain("import type { AssetRef } from './asset-ref';");
    expect(scene).toContain('export type VentoSceneEntity = {');
    expect(scene).toContain('"parent"?: string | null;');
    expect(scene).toContain('"components"?: Record<string, Record<string, unknown>>;');

    const project = files.get('project.ts') ?? '';
    expect(project).toContain('export type VentoProjectPlatformConfig = {');
    expect(project).toContain('"backend"?: "auto" | "webgpu" | "webgl2";');
    expect(project).toContain('& Record<string, VentoProjectPlatformConfig>');

    const componentSchema = files.get('component-schema.ts') ?? '';
    expect(componentSchema).toContain('"items"?: ComponentSchema;');
    expect(componentSchema).toContain('"properties"?: Record<string, ComponentSchema>;');
    expect(componentSchema).toContain(
      'export type ComponentSchemaTypeName = "string" | "number" | "integer" | "boolean" | "object" | "array" | "null";',
    );

    const index = files.get('index.ts') ?? '';
    expect(index).toContain("export type { VentoScene, VentoSceneCamera, VentoSceneEntity } from './scene';");
  });

  test('pascalCase 命名规则', () => {
    expect(pascalCase('asset-ref')).toBe('AssetRef');
    expect(pascalCase('component-schema')).toBe('ComponentSchema');
    expect(pascalCase('uids')).toBe('Uids');
  });
});

describe('gen-schema-types：--check', () => {
  test('产物与 specs/ 同步时退出码为 0', () => {
    const result = runTool(['--check']);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('一致');
  });

  test('改了 Schema 但不重新生成 → --check 失败（非零退出码）', async () => {
    const specsDir = await makeSpecsCopy();
    const target = join(specsDir, 'asset-ref.schema.json');
    const original = await readFile(target, 'utf8');
    // 改 title 会改变生成的类型名，并连带影响引用它的 scene.ts / project.ts。
    const modified = original.replace('"title": "AssetRef"', '"title": "AssetRefRenamed"');
    expect(modified).not.toBe(original);
    await writeFile(target, modified, 'utf8');

    const result = runTool(['--check', '--specs', specsDir]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('asset-ref.ts');
    expect(result.stderr).toContain('scene.ts');
    expect(result.stderr).toContain('gen:schema-types');
  });

  test('删除 Schema 后产物多余 → --check 失败', async () => {
    const specsDir = await makeSpecsCopy();
    await rm(join(specsDir, 'bundle.schema.json'));
    const result = runTool(['--check', '--specs', specsDir]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('bundle.ts');
  });
});
