/**
 * RenderGraph + Null 后端最小示例。
 *
 * 运行：`bun run example:graphics`
 *
 * 验证的垂直切片：Renderer API + Capability / Feature Level + RenderGraph 依赖排序 +
 * L1 Pass 在 L0 设备上的降级 + `GRAPHICS_FEATURE_DEGRADED` 事件 + 显式资源释放。
 * 不需要 GPU、不需要显示环境。
 */

import { EventBus } from '@ventogame/core';
import {
  NullGraphicsDevice,
  RenderGraph,
  type GraphicsDegradedEvent,
  type GraphicsEvents,
  type RenderPass,
} from '@ventogame/graphics';

const width = 640;
const height = 360;

const device = new NullGraphicsDevice();
const sceneTarget = device.createRenderTarget({ width, height, colorFormat: 'RGBA8' });
const postTarget = device.createRenderTarget({ width, height, colorFormat: 'RGBA8' });
const screen = device.getScreenRenderTarget();

// WGSL 双入口模块：按 ADR-0016 为 vertex / fragment 阶段各建一个 ShaderHandle。
const shaderCode =
  '@vertex fn vs() -> @builtin(position) vec4<f32> { return vec4<f32>(0.0); }' +
  '@fragment fn fs() -> @location(0) vec4<f32> { return vec4<f32>(1.0); }';
const vertexShader = device.createShader({
  label: 'triangle-vs',
  language: 'wgsl',
  stage: 'vertex',
  entryPoint: 'vs',
  code: shaderCode,
});
const fragmentShader = device.createShader({
  label: 'triangle-fs',
  language: 'wgsl',
  stage: 'fragment',
  entryPoint: 'fs',
  code: shaderCode,
});
const pipeline = device.createRenderPipeline({ vertexShader, fragmentShader });
const vertices = device.createBuffer({ size: 36, usage: ['vertex'] });

const order: string[] = [];

const drawTriangle = (context: Parameters<RenderPass['execute']>[0]): void => {
  order.push(context.name);
  context.passEncoder.setPipeline(pipeline);
  context.passEncoder.setVertexBuffer(0, vertices);
  context.passEncoder.draw(3);
};

// L1 的 HDR 场景 Pass，在 L0 设备上降级到 L0 的 scene-basic。
const sceneBasic: RenderPass = {
  name: 'scene-basic',
  target: sceneTarget,
  inputs: [],
  enabled: true,
  minFeatureLevel: 0,
  execute: drawTriangle,
};
const sceneHdr: RenderPass = {
  name: 'scene',
  feature: 'hdr-scene',
  target: sceneTarget,
  inputs: [],
  enabled: true,
  minFeatureLevel: 1,
  fallback: sceneBasic,
  execute: drawTriangle,
};
const post: RenderPass = {
  name: 'post',
  target: postTarget,
  inputs: [sceneTarget],
  enabled: true,
  execute: drawTriangle,
};
const ui: RenderPass = {
  name: 'ui',
  target: screen,
  inputs: [postTarget],
  enabled: true,
  execute: drawTriangle,
};

const events = new EventBus<GraphicsEvents>();
const degradations: GraphicsDegradedEvent[] = [];
events.on('GRAPHICS_FEATURE_DEGRADED', (event) => degradations.push(event));

// 故意倒序添加：RenderGraph 会按 target / input 依赖重排为 scene → post → ui。
const graph = new RenderGraph({ events }).addPass(ui).addPass(post).addPass(sceneHdr);
const report = graph.execute(device);

const stats = device.getStats();
console.log('--- RenderGraph（Null 后端，无 GPU） ---');
console.log(`backend          : ${device.backend}`);
console.log(`feature level    : ${device.featureLevel}`);
console.log(`execution order  : ${order.join(' → ')}`);
console.log(`report executed  : ${report.executed.join(' → ')}`);
console.log(`degradations     : ${degradations.length}`);
for (const degradation of degradations) {
  console.log(
    `  ${degradation.pass} (${degradation.feature}) 需要 L${degradation.requiredFeatureLevel}，` +
      `设备 L${degradation.availableFeatureLevel} → ${degradation.fallbackPass}`,
  );
}
console.log(`passes executed  : ${stats.passesExecuted}`);
console.log(`draw calls       : ${stats.drawCalls}`);
console.log(`render targets   : ${stats.renderTargetsLive} live / ${stats.renderTargetBytes} bytes`);

// 显式释放（不依赖 GC）。
sceneTarget.destroy();
postTarget.destroy();
screen.destroy();
device.destroy(vertices);
device.destroy(pipeline);
device.destroy(vertexShader);
device.destroy(fragmentShader);
console.log(`after release    : ${device.getStats().resourcesLive} resources, ` +
  `${device.getStats().renderTargetsLive} render targets`);
