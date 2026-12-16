/**
 * SpriteBatch + OrthographicCamera2D + RenderGraph + Null 后端最小示例（ADR-0022）。
 *
 * 运行：`bun run examples/sprite-batch-null/main.ts`
 * （集成后可用根脚本 `bun run example:sprite`）
 *
 * 说明：
 * - 读取构建期生成的 `dist/shaders/sprite-batch.{vertex,fragment}.webgl2.glsl` 与
 *   `sprite-batch.webgl2.meta.json`；缺失时自动调用 `buildEngineShaders()` 构建到 dist
 *   （需要 cargo 构建期工具）。也可先手动运行 `bun run tools/build-engine-shaders.ts`。
 * - 使用 NullGraphicsDevice（无 GPU / 无显示环境），验证相机 -> SpriteBatch 顶点 /
 *   批处理顺序 / 统计 / 显式资源释放；不依赖具体后端名或手写 GLSL。
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  NullGraphicsDevice,
  RenderGraph,
  type RenderPass,
} from '@ventogame/graphics';

import {
  OrthographicCamera2D,
  SpriteBatch,
  spriteBatchShaderFromGenerated,
  type SpriteBatchShader,
  type SpriteBatchStats,
} from '../../packages/renderer-2d/src/index';
import {
  ENGINE_SHADER_OUT_DIR,
  buildEngineShaders,
} from '../../tools/build-engine-shaders';

const META_FILE = 'sprite-batch.webgl2.meta.json';
const VERTEX_FILE = 'sprite-batch.vertex.webgl2.glsl';
const FRAGMENT_FILE = 'sprite-batch.fragment.webgl2.glsl';

async function loadGeneratedShader(): Promise<SpriteBatchShader> {
  const metaPath = join(ENGINE_SHADER_OUT_DIR, META_FILE);
  const vertexPath = join(ENGINE_SHADER_OUT_DIR, VERTEX_FILE);
  const fragmentPath = join(ENGINE_SHADER_OUT_DIR, FRAGMENT_FILE);

  if (!existsSync(metaPath) || !existsSync(vertexPath) || !existsSync(fragmentPath)) {
    console.log('dist/shaders 缺少 sprite-batch 生成物，正在调用 buildEngineShaders() 构建...');
    try {
      await buildEngineShaders({ verbose: false });
    } catch (error) {
      console.error(`✗ 着色器构建失败：${(error as Error).message}`);
      console.error('请先运行: bun run tools/build-engine-shaders.ts（需要 cargo / naga 构建期工具）');
      process.exit(1);
    }
  }

  if (!existsSync(metaPath) || !existsSync(vertexPath) || !existsSync(fragmentPath)) {
    console.error('✗ 构建后仍缺少 sprite-batch 生成物；请运行 bun run tools/build-engine-shaders.ts');
    process.exit(1);
  }

  const meta: unknown = JSON.parse(readFileSync(metaPath, 'utf8'));
  const files: Record<string, string> = {
    [VERTEX_FILE]: readFileSync(vertexPath, 'utf8'),
    [FRAGMENT_FILE]: readFileSync(fragmentPath, 'utf8'),
  };
  return spriteBatchShaderFromGenerated(meta, files);
}

const width = 640;
const height = 360;

const shader = await loadGeneratedShader();
const device = new NullGraphicsDevice({ screenWidth: width, screenHeight: height });
const sceneTarget = device.createRenderTarget({
  label: 'scene',
  width,
  height,
  colorFormat: 'RGBA8',
});
const atlasTexture = device.createTexture({
  label: 'atlas',
  width: 16,
  height: 16,
  format: 'RGBA8',
  usage: ['sampled'],
});
device.writeTexture(atlasTexture, new Uint8Array(16 * 16 * 4));
const fxTexture = device.createTexture({
  label: 'fx',
  width: 8,
  height: 8,
  format: 'RGBA8',
  usage: ['sampled'],
});
device.writeTexture(fxTexture, new Uint8Array(8 * 8 * 4));

const camera = new OrthographicCamera2D({
  position: { x: width / 2, y: height / 2 },
  viewportWidth: width,
  viewportHeight: height,
});

const batch = new SpriteBatch(device, { shader, maxSpritesPerDraw: 4 });

// 提交顺序：atlas, atlas（相邻合并）→ fx（切换纹理）→ atlas（非相邻不重排，新 run）。
batch
  .add({ texture: atlasTexture, x: 40, y: 60, width: 64, height: 64 })
  .add({
    texture: atlasTexture,
    x: 140,
    y: 100,
    width: 64,
    height: 64,
    originX: 0.5,
    originY: 0.5,
    rotation: Math.PI / 8,
    tint: [1, 0.9, 0.8, 1],
  })
  .add({ texture: fxTexture, x: 240, y: 80, width: 96, height: 96 })
  .add({ texture: atlasTexture, x: 380, y: 60, width: 64, height: 64 });

let frameStats: SpriteBatchStats | null = null;
const spritePass: RenderPass = {
  name: 'sprites',
  target: sceneTarget,
  inputs: [],
  enabled: true,
  execute(context) {
    frameStats = batch.render(context.passEncoder, camera);
  },
};

const graph = new RenderGraph().addPass(spritePass);
const report = graph.execute(device);
const deviceStats = device.getStats();

console.log('--- SpriteBatch（Null 后端，无 GPU） ---');
console.log(`backend          : ${device.backend}`);
console.log(`feature level    : ${device.featureLevel}`);
console.log(`passes executed  : ${report.executed.join(' → ')}`);
console.log(`camera bounds    : ${JSON.stringify(camera.getVisibleBounds())}`);
console.log(`render stats     : ${JSON.stringify(frameStats)}`);
console.log(`batch totals     : ${JSON.stringify(batch.getStats())}`);
console.log(`device drawCalls : ${deviceStats.drawCalls}`);
console.log(`device vertices  : ${deviceStats.vertices}`);
console.log(`live resources   : ${deviceStats.resourcesLive}`);

// 显式释放（不依赖 GC）：先释放 batch（含缓存 BindGroup），再销毁调用方纹理与目标。
batch.dispose();
device.destroy(atlasTexture);
device.destroy(fxTexture);
sceneTarget.destroy();
device.getScreenRenderTarget().destroy();
const finalStats = device.getStats();
console.log(
  `after release    : ${finalStats.resourcesLive} resources, ${finalStats.renderTargetsLive} render targets`,
);
