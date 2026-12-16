/**
 * 构建 WASM 模块。
 *
 * 产物：`packages/wasm/<module>/dist/<module>.wasm` 与 `.wasm.br`。
 *
 * 同时做导出符号校验：
 * - 必须导出约定符号（`docs/architecture/03-wasm-boundary.md` §3）
 * - **禁止导出 `WebAssembly.Global`**（微信小游戏 iOS 不支持）
 *
 * 用法：`bun run tools/build-wasm.ts [module]`
 */

import { brotliCompressSync, constants as zlibConstants } from 'node:zlib';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { stripGlobalExports } from './wasm/strip-global-exports';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TARGET = 'wasm32-unknown-unknown';

/** 构建清单：模块名 → crate 名与产物文件名。 */
const MODULES = [
  { module: 'math', crate: 'vento-wasm-math', artifact: 'vento_wasm_math.wasm' },
  { module: 'path', crate: 'vento-wasm-path', artifact: 'vento_wasm_path.wasm' },
] as const;

const REQUIRED_EXPORTS = ['memory', 'vento_abi_version', 'vento_alloc', 'vento_free'] as const;

function run(cmd: string[], cwd: string): void {
  const result = Bun.spawnSync({ cmd, cwd, stdout: 'inherit', stderr: 'inherit' });
  if (result.exitCode !== 0) {
    throw new Error(`command failed (${result.exitCode}): ${cmd.join(' ')}`);
  }
}

function formatBytes(bytes: number): string {
  return bytes >= 1024 ? `${(bytes / 1024).toFixed(2)} KB` : `${bytes} B`;
}

async function buildModule(entry: (typeof MODULES)[number]): Promise<void> {
  const { module, crate, artifact } = entry;
  console.log(`\n▸ building ${module} (${crate})`);

  run(['cargo', 'build', '--release', '--target', TARGET, '-p', crate], ROOT);

  const src = join(ROOT, 'target', TARGET, 'release', artifact);
  const outDir = join(ROOT, 'packages', 'wasm', module, 'dist');
  mkdirSync(outDir, { recursive: true });

  // Rust cdylib 默认导出 __data_end / __heap_base 两个 Global，
  // 而微信小游戏 iOS 不支持 Global export，必须剥离。
  const compiledBytes = readFileSync(src);
  const stripped = stripGlobalExports(new Uint8Array(compiledBytes));
  if (stripped.removed.length > 0) {
    console.log(`  stripped global exports: ${stripped.removed.join(', ')}`);
  }

  const outWasm = join(outDir, `${module}.wasm`);
  const raw = stripped.bytes;
  writeFileSync(outWasm, raw);

  // brotli 产物：小游戏优先使用（基础库 >= 2.14.0 支持 .wasm.br）
  const compressed = brotliCompressSync(raw, {
    params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 },
  });
  const outBr = join(outDir, `${module}.wasm.br`);
  writeFileSync(outBr, compressed);

  // 导出符号校验
  const compiled = await WebAssembly.compile(raw);
  const exports = WebAssembly.Module.exports(compiled);

  const names = new Set(exports.map((e) => e.name));
  const missing = REQUIRED_EXPORTS.filter((name) => !names.has(name));
  if (missing.length > 0) {
    throw new Error(`${module}: missing required exports: ${missing.join(', ')}`);
  }

  const globals = exports.filter((e) => e.kind === 'global');
  if (globals.length > 0) {
    throw new Error(
      `${module}: exporting WebAssembly.Global is forbidden (iOS does not support it): ${globals
        .map((g) => g.name)
        .join(', ')}`,
    );
  }

  console.log(`  exports (${exports.length}): ${exports.map((e) => e.name).join(', ')}`);
  console.log(`  ${module}.wasm     ${formatBytes(statSync(outWasm).size)}`);
  console.log(`  ${module}.wasm.br  ${formatBytes(statSync(outBr).size)}`);
}

const requested = process.argv[2];
const selected = requested ? MODULES.filter((m) => m.module === requested) : MODULES;

if (selected.length === 0) {
  throw new Error(`unknown module '${requested}'. available: ${MODULES.map((m) => m.module).join(', ')}`);
}

for (const entry of selected) {
  await buildModule(entry);
}

console.log('\n✓ wasm build complete');
