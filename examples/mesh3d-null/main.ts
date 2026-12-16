/**
 * 3D MeshLitRenderer + PerspectiveCamera3D + 最小 glTF 2.0 + Null 后端最小示例（P6 首个切片）。
 *
 * 运行：`bun run examples/mesh3d-null/main.ts`
 *
 * 说明：
 * - 读取构建期生成的 `dist/shaders/mesh-lit.{vertex,fragment}.webgl2.glsl` 与
 *   `mesh-lit.webgl2.meta.json`；缺失时自动调用 `buildEngineShaders()` 构建到 dist
 *   （需要 cargo 构建期工具）。也可先手动运行 `bun run tools/build-engine-shaders.ts`。
 * - 使用 NullGraphicsDevice（无 GPU / 无显示环境）：验证 3D 数学 → 网格上传 → glTF 解析 →
 *   MeshLitRenderer 提交 → 统计 → 显式资源释放；不依赖具体后端名，不手写 GLSL。
 * - Null 后端不产生真实像素；真实像素 / 深度验证需在浏览器 WebGPU / WebGL2 设备上另行完成。
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  NullGraphicsDevice,
  RenderGraph,
  type RenderPass,
} from '@ventogame/graphics';

import {
  MeshLitRenderer,
  PerspectiveCamera3D,
  createBoxMesh,
  createPlaneMesh,
  loadGltf,
  meshLitShaderFromGenerated,
  quatFromEuler,
  uploadMesh,
  type MeshLitObject,
  type MeshLitScene,
  type MeshLitShader,
  type MeshRenderStats,
} from '../../packages/renderer-3d/src/index';
import {
  ENGINE_SHADER_OUT_DIR,
  buildEngineShaders,
} from '../../tools/build-engine-shaders';

const META_FILE = 'mesh-lit.webgl2.meta.json';
const VERTEX_FILE = 'mesh-lit.vertex.webgl2.glsl';
const FRAGMENT_FILE = 'mesh-lit.fragment.webgl2.glsl';

async function loadGeneratedShader(): Promise<MeshLitShader> {
  const metaPath = join(ENGINE_SHADER_OUT_DIR, META_FILE);
  const vertexPath = join(ENGINE_SHADER_OUT_DIR, VERTEX_FILE);
  const fragmentPath = join(ENGINE_SHADER_OUT_DIR, FRAGMENT_FILE);

  if (!existsSync(metaPath) || !existsSync(vertexPath) || !existsSync(fragmentPath)) {
    console.log('dist/shaders 缺少 mesh-lit 生成物，正在调用 buildEngineShaders() 构建...');
    try {
      await buildEngineShaders({ verbose: false });
    } catch (error) {
      console.error(`✗ 着色器构建失败：${(error as Error).message}`);
      console.error('请先运行: bun run tools/build-engine-shaders.ts（需要 cargo / naga 构建期工具）');
      process.exit(1);
    }
  }

  if (!existsSync(metaPath) || !existsSync(vertexPath) || !existsSync(fragmentPath)) {
    console.error('✗ 构建后仍缺少 mesh-lit 生成物；请运行 bun run tools/build-engine-shaders.ts');
    process.exit(1);
  }

  const meta: unknown = JSON.parse(readFileSync(metaPath, 'utf8'));
  const files: Record<string, string> = {
    [VERTEX_FILE]: readFileSync(vertexPath, 'utf8'),
    [FRAGMENT_FILE]: readFileSync(fragmentPath, 'utf8'),
  };
  return meshLitShaderFromGenerated(meta, files);
}

/** 内存中的最小 glTF 2.0（单三角形 + baseColorFactor），外部 buffer 通过 options.buffers 注入。 */
function buildMinimalGltf(): { readonly json: string; readonly bytes: Uint8Array } {
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const indices = new Uint16Array([0, 1, 2]);
  const positionBytes = new Uint8Array(
    positions.buffer,
    positions.byteOffset,
    positions.byteLength,
  );
  const indexBytes = new Uint8Array(indices.buffer, indices.byteOffset, indices.byteLength);
  const bytes = new Uint8Array(positionBytes.byteLength + indexBytes.byteLength);
  bytes.set(positionBytes, 0);
  bytes.set(indexBytes, positionBytes.byteLength);
  const json = JSON.stringify({
    asset: { version: '2.0', generator: 'vento-example-mesh3d-null' },
    buffers: [{ byteLength: bytes.byteLength, uri: 'triangle.bin' }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: positionBytes.byteLength },
      { buffer: 0, byteOffset: positionBytes.byteLength, byteLength: indexBytes.byteLength },
    ],
    accessors: [
      { bufferView: 0, byteOffset: 0, componentType: 5126, count: 3, type: 'VEC3' },
      { bufferView: 1, byteOffset: 0, componentType: 5123, count: 3, type: 'SCALAR' },
    ],
    materials: [
      { name: 'emerald', pbrMetallicRoughness: { baseColorFactor: [0.2, 0.75, 0.55, 1] } },
    ],
    meshes: [{ name: 'triangle', primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: 0 }] }],
    nodes: [{ name: 'triangleNode', mesh: 0, translation: [-1.6, 0.4, 0] }],
    scenes: [{ nodes: [0] }],
    scene: 0,
  });
  return { json, bytes };
}

function round(value: number, digits = 4): number {
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
}

function roundMatrix(matrix: Float32Array): number[] {
  return Array.from(matrix, (value) => round(value));
}

const width = 640;
const height = 360;
const shader = await loadGeneratedShader();
const device = new NullGraphicsDevice({ screenWidth: width, screenHeight: height });
const sceneTarget = device.createRenderTarget({
  label: 'mesh-scene',
  width,
  height,
  colorFormat: 'RGBA8',
  depthFormat: 'Depth24',
});

const camera = new PerspectiveCamera3D({
  position: [2.5, 2.0, 4.0],
  target: [0, 0.2, 0],
  fovY: Math.PI / 3,
  aspect: width / height,
  near: 0.1,
  far: 100,
});
const scene: MeshLitScene = {
  camera,
  light: { direction: [0.6, 1, 0.4], color: [1, 0.95, 0.85] },
  ambient: { color: [0.12, 0.14, 0.18] },
};

const { json, bytes } = buildMinimalGltf();
const gltf = loadGltf(json, { buffers: { 'triangle.bin': bytes } });
const gltfMeshData = gltf.meshes[0]?.primitives[0]?.mesh;
if (gltfMeshData === undefined) {
  throw new Error('示例 glTF 应至少包含一个 primitive');
}

const box = uploadMesh(device, createBoxMesh({ width: 1, height: 1, depth: 1 }), { label: 'box' });
const plane = uploadMesh(device, createPlaneMesh({ width: 6, depth: 6 }), { label: 'ground' });
const triangle = uploadMesh(device, gltfMeshData, { label: 'gltf-triangle' });

const renderer = new MeshLitRenderer(device, { shader, label: 'example-mesh-lit' });
const objects: MeshLitObject[] = [
  {
    mesh: box,
    material: { baseColor: [0.85, 0.55, 0.25, 1], emissive: 0.02 },
    transform: { position: [0, 0.5, 0], rotation: quatFromEuler(0, Math.PI / 6, 0), scale: 1 },
  },
  {
    mesh: plane,
    material: { baseColor: [0.35, 0.4, 0.45, 1] },
    transform: { position: [0, 0, 0] },
  },
  {
    mesh: triangle,
    material: { baseColor: gltf.materials[0]?.baseColorFactor ?? [1, 1, 1, 1] },
    model: gltf.instances[0]!.worldMatrix,
  },
];

let frameStats: MeshRenderStats | null = null;
const meshPass: RenderPass = {
  name: 'mesh-3d',
  target: sceneTarget,
  inputs: [],
  enabled: true,
  execute(context) {
    frameStats = renderer.render(context.passEncoder, scene, objects);
  },
};
const graph = new RenderGraph().addPass(meshPass);
const report = graph.execute(device);
const deviceStats = device.getStats();

const viewProjection = camera.getViewProjectionMatrix();
console.log('--- MeshLitRenderer（Null 后端，无 GPU） ---');
console.log(`backend          : ${device.backend}`);
console.log(`feature level    : ${device.featureLevel}`);
console.log(`passes executed  : ${report.executed.join(' → ')}`);
console.log(`camera viewProj  : ${JSON.stringify(roundMatrix(viewProjection))}`);
console.log(
  `meshes           : box ${box.vertexCount}v/${box.triangleCount}t ${box.totalBytes}B, ` +
    `ground ${plane.vertexCount}v/${plane.triangleCount}t ${plane.totalBytes}B, ` +
    `gltf ${triangle.vertexCount}v/${triangle.triangleCount}t ${triangle.totalBytes}B`,
);
console.log(`gltf instances   : ${gltf.instances.length} (sceneIndex=${String(gltf.sceneIndex)})`);
console.log(`frame stats      : ${JSON.stringify(frameStats)}`);
console.log(`renderer totals  : ${JSON.stringify(renderer.getStats())}`);
console.log(`device drawCalls : ${deviceStats.drawCalls}`);
console.log(`device vertices  : ${deviceStats.vertices}`);
console.log(`uniform uploads  : ${renderer.getStats().uniformUploads}`);
console.log(`live resources   : ${deviceStats.resourcesLive}`);

// 显式释放（不依赖 GC）：先渲染器自有资源，再网格，再渲染目标与屏幕目标。
renderer.dispose();
box.dispose();
plane.dispose();
triangle.dispose();
sceneTarget.destroy();
device.getScreenRenderTarget().destroy();
const finalStats = device.getStats();
console.log(
  `after release    : ${finalStats.resourcesLive} resources, ${finalStats.renderTargetsLive} render targets`,
);
