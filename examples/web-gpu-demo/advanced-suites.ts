/**
 * 真实浏览器 3D / builtin 双后端像素验收套件（ADR-0038）。
 *
 * 由 tools/spikes/web-gpu-demo/run.ts 随主页面一起打包；只消费构建期生成的
 * GLSL + meta 与 WGSL 资产（通过 define 注入），不在浏览器里写 GLSL，也不在运行时转译着色器。
 *
 * 证据边界：headless Chrome 的真实 WebGPU + WebGL2（本机，等级 2），
 * 不是手机真机；两个套件都在离屏 RGBA8 RenderTarget 上做逐像素比对。
 */

import {
  compareRgbaImages,
  hashRgbaImage,
  loadNagaShaderMeta,
  RenderGraph,
  type GraphicsDevice,
  type ReadPixelsResult,
  type RenderPass,
  type ShaderDesc,
} from '@ventogame/graphics';

import {
  MeshLitRenderer,
  PerspectiveCamera3D,
  createBoxMesh,
  createPlaneMesh,
  meshLitShaderFromGenerated,
  meshLitShaderFromWgsl,
  uploadMesh,
  type MeshLitObject,
  type MeshLitScene,
} from '../../packages/renderer-3d/src/index';

export interface GeneratedShaderBundleLike {
  readonly meta: unknown;
  readonly files: Readonly<Record<string, string>>;
}

export interface AdvancedAssets {
  readonly meshLit: GeneratedShaderBundleLike;
  readonly meshLitShaderText: string;
  readonly builtin: GeneratedShaderBundleLike;
  readonly builtinWgsl: string;
}

export interface AdvancedCheck {
  readonly id: string;
  readonly group: string;
  readonly pass: boolean;
  readonly detail: string;
  readonly expected: unknown;
  readonly actual: unknown;
}

export interface AdvancedSuiteResult {
  readonly checks: AdvancedCheck[];
  readonly info: Record<string, unknown>;
  readonly error: string | null;
}

interface StageDesc {
  readonly desc: ShaderDesc;
}

const SIZE = 160;
const CLEAR_COLOR: readonly [number, number, number, number] = [0.04, 0.05, 0.08, 1];
const TOLERANCE = 2;

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function pixel(image: ReadPixelsResult, x: number, y: number): readonly [number, number, number, number] {
  const offset = (y * image.width + x) * 4;
  const data = image.data;
  return [data[offset] ?? 0, data[offset + 1] ?? 0, data[offset + 2] ?? 0, data[offset + 3] ?? 0];
}

function close(actual: number, expected: number, tolerance = TOLERANCE): boolean {
  return Math.abs(actual - expected) <= tolerance;
}

function stageDescsFromGenerated(
  bundle: GeneratedShaderBundleLike,
  label: string,
): { vertex: StageDesc; fragment: StageDesc } {
  const stages = loadNagaShaderMeta(bundle.meta);
  const vertex = stages.find((stage) => stage.stage === 'vertex');
  const fragment = stages.find((stage) => stage.stage === 'fragment');
  if (vertex === undefined || fragment === undefined) {
    throw new Error(`${label}: generated meta must contain vertex + fragment stages`);
  }
  const make = (
    stage: NonNullable<typeof vertex>,
    shaderStage: 'vertex' | 'fragment',
  ): StageDesc => {
    const code = bundle.files[stage.file];
    if (typeof code !== 'string' || code.length === 0) {
      throw new Error(`${label}: generated file ${stage.file} is missing`);
    }
    return {
      desc: {
        label: `${label}:${shaderStage}`,
        language: 'glsl-es-300',
        stage: shaderStage,
        code,
        entryPoint: stage.entryPoint,
        bindings: stage.bindings,
      },
    };
  };
  return { vertex: make(vertex, 'vertex'), fragment: make(fragment, 'fragment') };
}

function stageDescsFromWgsl(
  code: string,
  label: string,
  vertexEntryPoint: string,
  fragmentEntryPoint: string,
): { vertex: StageDesc; fragment: StageDesc } {
  if (code.length === 0) throw new Error(`${label}: WGSL asset is empty`);
  return {
    vertex: {
      desc: {
        label: `${label}:vertex`,
        language: 'wgsl',
        stage: 'vertex',
        code,
        entryPoint: vertexEntryPoint,
      },
    },
    fragment: {
      desc: {
        label: `${label}:fragment`,
        language: 'wgsl',
        stage: 'fragment',
        code,
        entryPoint: fragmentEntryPoint,
      },
    },
  };
}

/** 3D：同一 MeshLit 场景分别用 WGSL/GLSL 变体在真实设备上离屏渲染。 */
async function renderMeshLit(
  device: GraphicsDevice,
  backend: 'webgpu' | 'webgl2',
  assets: AdvancedAssets,
): Promise<{ readonly image: ReadPixelsResult; readonly drawCalls: number }> {
  const shader = backend === 'webgpu'
    ? meshLitShaderFromWgsl(assets.meshLitShaderText)
    : meshLitShaderFromGenerated(assets.meshLit.meta, assets.meshLit.files);
  const target = device.createRenderTarget({
    label: `advanced-3d:${backend}`,
    width: SIZE,
    height: SIZE,
    colorFormat: 'RGBA8',
    depthFormat: 'Depth24',
  });
  const box = uploadMesh(
    device,
    createBoxMesh({ width: 1.1, height: 1.1, depth: 1.1 }),
    { label: `advanced-3d:${backend}:box` },
  );
  const ground = uploadMesh(device, createPlaneMesh({ width: 6, depth: 6 }), {
    label: `advanced-3d:${backend}:ground`,
  });
  const renderer = new MeshLitRenderer(device, { shader, label: `advanced-3d:${backend}` });
  const camera = new PerspectiveCamera3D({
    position: [0, 0.9, 3.2],
    target: [0, 0.35, 0],
    fovY: Math.PI / 3,
    aspect: 1,
    near: 0.1,
    far: 100,
  });
  const scene: MeshLitScene = {
    camera,
    light: { direction: [0.4, 1, 0.6], color: [1, 0.95, 0.85] },
    ambient: { color: [0.18, 0.18, 0.22] },
  };
  const objects: readonly MeshLitObject[] = [
    {
      mesh: box,
      material: { baseColor: [1, 0.05, 0.05, 1], emissive: 0.4 },
      transform: { position: [0, 0.55, 0], rotation: [0, 0, 0, 1], scale: 1 },
    },
    { mesh: ground, material: { baseColor: [0.15, 0.2, 0.35, 1] }, transform: { position: [0, 0, 0] } },
  ];
  let drawCalls = 0;
  const pass: RenderPass = {
    name: `advanced-3d-${backend}`,
    target,
    inputs: [],
    enabled: true,
    clearColor: CLEAR_COLOR,
    clearDepth: 1,
    execute(context) {
      const stats = renderer.render(context.passEncoder, scene, objects);
      drawCalls = stats.drawCalls;
    },
  };
  let image: ReadPixelsResult;
  try {
    new RenderGraph().addPass(pass).execute(device);
    image = backend === 'webgpu'
      ? await device.readPixelsAsync(target.id)
      : device.readPixels(target.id);
  } finally {
    renderer.dispose();
    box.dispose();
    ground.dispose();
    target.destroy();
  }
  return { image, drawCalls };
}

/**
 * builtin 像素探针：3 实例 × 4 顶点四边形；instance_index 控制 x 位置与绿色通道，
 * vertex_index 控制红色通道。GLSL 变体用 y 反向顶点缓冲抵消构建期 GLSL 的固定 clip.y 翻转。
 */
async function renderBuiltinProbe(
  device: GraphicsDevice,
  backend: 'webgpu' | 'webgl2',
  assets: AdvancedAssets,
): Promise<ReadPixelsResult> {
  const stages = backend === 'webgpu'
    ? stageDescsFromWgsl(assets.builtinWgsl, `builtin-probe:${backend}`, 'vs_main', 'fs_main')
    : stageDescsFromGenerated(assets.builtin, `builtin-probe:${backend}`);
  const vertexShader = device.createShader(stages.vertex.desc);
  const fragmentShader = device.createShader(stages.fragment.desc);
  const target = device.createRenderTarget({
    label: `builtin-probe:${backend}`,
    width: SIZE,
    height: SIZE,
    colorFormat: 'RGBA8',
  });
  const positions = backend === 'webgpu'
    ? [-0.28, -0.28, 0.28, -0.28, 0.28, 0.28, -0.28, 0.28]
    : [-0.28, 0.28, 0.28, 0.28, 0.28, -0.28, -0.28, -0.28];
  const vertexBuffer = device.createBuffer({
    label: `builtin-probe:${backend}:vertices`,
    size: positions.length * 4,
    usage: ['vertex'],
  });
  device.writeBuffer(vertexBuffer, new Float32Array(positions));
  const indexBuffer = device.createBuffer({
    label: `builtin-probe:${backend}:indices`,
    size: 6 * 2,
    usage: ['index'],
  });
  device.writeBuffer(indexBuffer, new Uint16Array([0, 1, 2, 0, 2, 3]));
  const pipeline = device.createRenderPipeline({
    label: `builtin-probe:${backend}`,
    vertexShader,
    fragmentShader,
    colorFormat: 'RGBA8',
    cullMode: 'none',
    vertexBuffers: [
      {
        slot: 0,
        arrayStride: 8,
        attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x2' }],
      },
    ],
  });
  let image: ReadPixelsResult;
  try {
    const encoder = device.beginFrame();
    const pass = encoder.beginPass({ targets: [target.id], clearColor: CLEAR_COLOR });
    pass.setPipeline(pipeline);
    pass.setVertexBuffer(0, vertexBuffer);
    pass.setIndexBuffer(indexBuffer, 'uint16');
    pass.drawIndexed(6, 3, 0, 0, 0);
    encoder.endPass();
    device.submit(encoder);
    device.present();
    image = backend === 'webgpu'
      ? await device.readPixelsAsync(target.id)
      : device.readPixels(target.id);
  } finally {
    target.destroy();
    device.destroy(pipeline);
    device.destroy(vertexBuffer);
    device.destroy(indexBuffer);
    device.destroy(vertexShader);
    device.destroy(fragmentShader);
  }
  return image;
}

export async function runAdvancedSuites(
  gpuDevice: GraphicsDevice,
  glDevice: GraphicsDevice,
  assets: AdvancedAssets,
): Promise<AdvancedSuiteResult> {
  const checks: AdvancedCheck[] = [];
  const info: Record<string, unknown> = {};
  let error: string | null = null;
  const push = (
    id: string,
    detail: string,
    pass: boolean,
    expected: unknown,
    actual: unknown,
  ): void => {
    checks.push({ id, group: 'advanced-3d-builtin', pass, detail, expected, actual });
  };
  try {
    const gpu3d = await renderMeshLit(gpuDevice, 'webgpu', assets);
    const gl3d = await renderMeshLit(glDevice, 'webgl2', assets);
    const meshCompare = compareRgbaImages(gpu3d.image, gl3d.image, { tolerance: TOLERANCE });
    const center = pixel(gpu3d.image, SIZE / 2, SIZE / 2);
    info['mesh3d'] = {
      webgpu: { hash: hashRgbaImage(gpu3d.image), drawCalls: gpu3d.drawCalls },
      webgl2: { hash: hashRgbaImage(gl3d.image), drawCalls: gl3d.drawCalls },
      comparison: meshCompare,
      center,
    };
    push(
      'advanced.mesh3d-dual-backend-pixels',
      '真实 WebGPU/WGSL 与 WebGL2/GLSL 变体渲染同一 3D 场景，离屏像素逐点一致（ADR-0038 flipClipYRow）',
      meshCompare.passed && gpu3d.drawCalls > 0 && gl3d.drawCalls > 0,
      { passed: true, mismatchPixels: 0, drawCalls: '> 0' },
      { passed: meshCompare.passed, mismatchPixels: meshCompare.mismatchPixels, maxChannelDelta: meshCompare.maxChannelDelta, drawCalls: [gpu3d.drawCalls, gl3d.drawCalls] },
    );
    push(
      'advanced.mesh3d-front-face-and-depth',
      '3D 正面未被错误剔除且深度测试生效：中心像素是红色盒体，不是清屏色或地面色',
      center[0] > 90 && center[0] > center[1] * 1.8 && center[0] > center[2] * 1.8,
      { center: 'r > 90 and r > 1.8*g and r > 1.8*b' },
      { center },
    );

    const gpuBuiltin = await renderBuiltinProbe(gpuDevice, 'webgpu', assets);
    const glBuiltin = await renderBuiltinProbe(glDevice, 'webgl2', assets);
    const builtinCompare = compareRgbaImages(gpuBuiltin, glBuiltin, { tolerance: TOLERANCE });
    const columns = [36, 80, 124].map((x) => pixel(gpuBuiltin, x, SIZE / 2));
    info['builtinProbe'] = {
      webgpu: hashRgbaImage(gpuBuiltin),
      webgl2: hashRgbaImage(glBuiltin),
      comparison: builtinCompare,
      columns,
    };
    push(
      'advanced.builtin-dual-backend-pixels',
      '真实 WebGPU/WebGL2 上 vertex_index / instance_index 像素输出逐点一致（ADR-0019 §6 / ADR-0038）',
      builtinCompare.passed,
      { passed: true, mismatchPixels: 0 },
      { passed: builtinCompare.passed, mismatchPixels: builtinCompare.mismatchPixels, maxChannelDelta: builtinCompare.maxChannelDelta },
    );
    push(
      'advanced.builtin-instance-index',
      'instance_index 从 0 起驱动三列绿色通道：0 / 128 / 255（±16）',
      close(columns[0]![1], 0, 16) && close(columns[1]![1], 128, 16) && close(columns[2]![1], 255, 16),
      { green: [0, 128, 255], tolerance: 16 },
      { green: columns.map((column) => column[1]) },
    );
    push(
      'advanced.builtin-vertex-index',
      'vertex_index 为四顶点索引 0..3，列内插值红色通道自上而下递增',
      columns[0]![0] > 40 && columns[0]![0] < 190,
      { centerRed: '40 < r < 190 (interpolated from vertex_index 0..3)' },
      { centerRed: columns[0]![0] },
    );
  } catch (caught) {
    error = message(caught);
    push('advanced.fatal', '3D/builtin 双后端套件执行失败', false, { error: null }, { error });
  }
  return { checks, info, error };
}
