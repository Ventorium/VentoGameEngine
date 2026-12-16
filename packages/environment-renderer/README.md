# `@ventogame/environment-renderer`

环境渲染切片：把 `@ventogame/environment` 的全局环境参数块（`EnvironmentUniforms`，96 字节）
以统一 `GraphicsDevice` 路径渲染为天空背景、可复用的全屏地表 / 地图 Pass 与天气覆盖层；
WGSL 是唯一着色器源，GLSL ES 3.00 变体由构建期 naga 生成，运行时不转译、不按后端名分支。

## 模块职责与依赖方向

- 依赖：`@ventogame/core`（错误码 / 校验）、`@ventogame/environment`（`EnvironmentController`
  与 little-endian 96 字节 uniform 序列化）、`@ventogame/graphics`（统一 `GraphicsDevice` API、
  shader meta / GLSL ES 3.00 加载器）。
- 不依赖 DOM / 平台 / Node / 第三方库；渲染器只通过 `GraphicsDevice` / `PassEncoder` 工作。
- 上游 `@ventogame/environment` 负责时间 / 天气 / 过渡 / 光照 / 大气，本包只负责把每个版本
  的 96 字节全局块同步到 GPU，并以全屏三角形绘制：
  - `assets/shaders/environment-sky.wgsl`：天空渐变、太阳、暮光、雨雪染色与雾。
  - `assets/shaders/environment-weather.wgsl`：程序化雨丝、雪花与雾带覆盖层（alpha 混合）。
- 构建期由 `bun run build:engine-shaders` 经 naga 31.0.1 生成
  `environment-sky.{vertex,fragment}.webgl2.glsl` + `environment-sky.webgl2.meta.json`
  与 `environment-weather.*`（输出到 gitignored 的 `dist/shaders/`）；GLSL 不手写、不提交。

## 目录结构

```
packages/environment-renderer/
  package.json
  tsconfig.json
  README.md
  src/
    index.ts          公共导出
    validation.ts     参数 / 绑定元数据校验（INVALID_ARGUMENT + hint）
    shader.ts         着色器 helper 与规范化
    uniform-buffer.ts EnvironmentUniformBuffer（96B，显式 dispose）
    pass-renderer.ts  EnvironmentSkyRenderer / EnvironmentWeatherRenderer /
                      EnvironmentFullscreenPassRenderer / EnvironmentSurfaceRenderer 与工厂
assets/shaders/
  environment-sky.wgsl
  environment-weather.wgsl
```

## 对外 API

### 着色器 helper

```ts
import { environmentShaderFromGenerated, environmentShaderFromWgsl } from '@ventogame/environment-renderer';

// 构建期 naga 产物（GLSL ES 3.00 + meta）→ EnvironmentShader
const glslShader = environmentShaderFromGenerated(meta, {
  'environment-sky.vertex.webgl2.glsl': vertexCode,
  'environment-sky.fragment.webgl2.glsl': fragmentCode,
});

// 运行时直接使用 WGSL 源码（webgpu 风格设备，入口点默认 vs_main / fs_main）
const wgslShader = environmentShaderFromWgsl(skyWgslSource, {
  vertexEntryPoint: 'vs_main',
  fragmentEntryPoint: 'fs_main',
});
```

`EnvironmentShader`：

```ts
interface EnvironmentShader {
  readonly language: 'wgsl' | 'glsl-es-300';
  readonly vertexCode: string;
  readonly fragmentCode: string;
  readonly vertexBindings?: ShaderBindingMeta;
  readonly fragmentBindings?: ShaderBindingMeta;
  readonly vertexEntryPoint: string;
  readonly fragmentEntryPoint: string;
}
```

- `environmentShaderFromGenerated(meta, files)` 不读文件系统：只校验 meta 并取
  `files[stage.file]`，要求恰好 1 个 vertex + 1 个 fragment，原样返回 GLSL 代码与入口点。
- `environmentShaderFromWgsl(code, options?)` 不做任何嵌入 / 转译：vertex 与 fragment 共用
  传入的同一 WGSL 源文本；入口点必须是字符串，缺省为空会抛 `INVALID_ARGUMENT`。
- `EnvironmentShader` 交给具体设备创建；语言与设备 `caps.shaderLanguage` 不匹配时由设备
  返回 `CAPABILITY_UNAVAILABLE`，本包不做后端分支。

### `EnvironmentUniformBuffer`（96 字节，按 `uniformVersion` 同步）

```ts
import { EnvironmentController, environmentUniformBytes } from '@ventogame/environment';
import { EnvironmentUniformBuffer } from '@ventogame/environment-renderer';

const controller = new EnvironmentController({ initial: preset });
const uniforms = new EnvironmentUniformBuffer(device, controller, { label: 'scene-env' });

// 渲染前：只有 controller.uniformVersion 变化才写 GPU；返回是否发生上传。
const uploaded: boolean = uniforms.sync();
// 天空 / 天气 / 地表 / 地图等所有消费同一全局块的 pass 共用这一个 buffer。

uniforms.dispose(); // 显式释放；幂等；不销毁 controller
```

- 构造时创建 `size: 96`、`usage: ['uniform', 'copy-dst']` 的 Buffer，并立即上传当前
  `controller.uniforms` 一次。
- `sync()` 仅在 `controller.uniformVersion` 与上次上传版本不同时序列化 96 字节并写入一次；
  同版本直接返回 `false`，不分配字节、不写 GPU、不建资源。传入多 pass 的渲染器在 `render`
  内调用同一个 `sync()`，因此同一版本只上传一次；立即变更（`transitionMs: 0`）在下一次
  `sync()` 上传一次，多帧过渡仅在 `controller.update(deltaMs)` 实际改变内容 / 版本后逐帧上传
  一次；空闲帧不上传。
- `dispose()` 幂等销毁自有 Buffer；dispose 后 `sync()` 抛 `INVALID_STATE`，诊断字段
  `uploadCount` / `lastUploadedVersion` / `isDisposed` 仍可读。共享 Buffer 由调用方单独
  `dispose()`，渲染器 dispose 不会销毁它。

96 字节布局（little-endian，std140 / uniform 对齐）与两个 WGSL 文件中的声明完全一致：

```wgsl
struct EnvironmentUniforms {
  sunDirection: vec3<f32>,   // offset 0,  components 3
  sunColor: vec4<f32>,       // offset 16, components 4
  ambientColor: vec4<f32>,   // offset 32, components 4
  fogColor: vec4<f32>,       // offset 48, components 4
  fogDensity: f32,           // offset 64, components 1
  timeOfDay: f32,            // offset 68, components 1
  wetness: f32,              // offset 72, components 1
  snowAmount: f32,           // offset 76, components 1
  wind: vec4<f32>,           // offset 80, components 4
};

@group(0) @binding(0) var<uniform> environment: EnvironmentUniforms;
```

两个 WGSL 共享同一 struct / 绑定声明与入口点 `vs_main` / `fs_main`，顶点着色器用
`@builtin(vertex_index)` 生成覆盖全屏的单个三角形（`draw(3, 1, 0, 0)`，无顶点缓冲）。

### `EnvironmentSkyRenderer` / `EnvironmentWeatherRenderer`

```ts
import {
  EnvironmentSkyRenderer,
  EnvironmentWeatherRenderer,
} from '@ventogame/environment-renderer';

const sky = new EnvironmentSkyRenderer(device, uniforms, { shader: skyShader });
const weather = new EnvironmentWeatherRenderer(device, uniforms, { shader: weatherShader });

// 同一 target 上：Sky Pass 先 clear，Weather Pass 以 load 方式叠在其上。
const encoder = device.beginFrame();
const skyPass = encoder.beginPass({ targets: [targetId], clearColor: [0, 0, 0, 1] });
sky.render(skyPass);      // 全屏三角形，blend 'none'，depthTest / depthWrite false
encoder.endPass();
const weatherPass = encoder.beginPass({ targets: [targetId] });
weather.render(weatherPass); // 全屏三角形，blend 'alpha'，depthTest / depthWrite false
encoder.endPass();
device.submit(encoder);
device.present();
```

> 引擎的 `PassEncoder.setPipeline` 会在切换管线时校验当前已绑定槽位的 layout 必须与新管线声明一致，
> 因此**不要在同一个 Pass 中混用 Sky 与 Weather 两个不同 layout 的渲染器**；请把 Sky 与 Weather
> 拆成同一 target 顺序串行的两个 Pass（或两个独立的 `RenderGraph.addPass`），每个 Pass 只使用
> 其中一个渲染器。两者共享同一个 `EnvironmentUniformBuffer`，跨 Pass 同版本只上传一次。

- 构造顺序：vertex shader → fragment shader → bindGroupLayout（`@group(0) @binding(0)` uniform
  buffer；可见阶段来自 GLSL meta，WGSL 无 meta 时为 vertex + fragment）→ render pipeline
  （`vertexBuffers: []`、`primitive: 'triangle-list'`、`cullMode: 'none'`、`depthFormat: null`、
  `depthTest: false`、`depthWrite: false`、`sampleCount: 1`、颜色格式默认 `RGBA8`）→ bindGroup
  （引用共享 `uniforms.handle`，`offsetBytes: 0`、`sizeBytes: 96`）。
- `render(passEncoder)`：先 `uniforms.sync()`（有版本变化时记一次上传），再
  `setPipeline`、`setBindGroup(0, bindGroup)`、`draw(3, 1, 0, 0)`。
- Sky 默认 `blend: 'none'`（背景先画并写颜色）；Weather 默认 `blend: 'alpha'`
  （`src-alpha / one-minus-src-alpha`，覆盖层叠在天空 / 场景之上，且完全无雨雪雾时片元输出
  alpha = 0，保持晴朗天气零覆盖）。可通过 options 显式传 `blend` / `colorFormat` / `label`。
- 构造任意一步失败会逆序销毁已创建的自有着色器 / layout / pipeline / bindGroup 并保留原始
  错误，不销毁共享 uniform buffer；`dispose()` 幂等，仅销毁该渲染器自有的 5 个句柄；
  dispose 后 `render()` 抛 `INVALID_STATE`，`getStats()` 可查 `drawCount` /
  `uniformUploadCount` / `disposed`。
- 可与 `RenderGraph` 组合：为同一 target 注册两个顺序串行的 Pass（例如 `environment-sky`
  带 `clearColor`、`environment-weather` 不设 `clearColor` 以保留天空输出），分别在
  `execute(context)` 中调用 `sky.render(context.passEncoder)` 与
  `weather.render(context.passEncoder)`；同一帧两个 Pass 共享同一个 `EnvironmentUniformBuffer`，
  同版本只上传一次。其他自定义 Pass（地表 / 地图）可接收同一个 `EnvironmentUniformBuffer`
  复用同一全局块。

### `EnvironmentFullscreenPassRenderer` / `EnvironmentSurfaceRenderer`

同一套全屏三角形 Pass 实现的通用导出，便于地表 / 地图 / 自定义环境覆盖层复用：

```ts
import {
  EnvironmentFullscreenPassRenderer,
  EnvironmentSurfaceRenderer,
  createEnvironmentFullscreenPassRenderer,
  createEnvironmentSurfaceRenderer,
} from '@ventogame/environment-renderer';

// 通用全屏 pass：缺省 label 'environment-fullscreen'，缺省 blend 'none'
const overlay = new EnvironmentFullscreenPassRenderer(device, uniforms, { shader: customShader });
// 地表 / 地图 pass：缺省 label 'environment-surface'，缺省 blend 'alpha'
const surface = new EnvironmentSurfaceRenderer(device, uniforms, { shader: surfaceShader });
```

- 构造选项与 Sky / Weather 相同（`{ shader, colorFormat?, label?, blend? }`），行为、统计
  （`drawCount` / `uniformUploadCount` / `disposed`）、显式 `dispose()`、构造失败逆序清理、
  `render(passEncoder)` 的 `uniforms.sync() → setPipeline → setBindGroup(0) → draw(3, 1, 0, 0)`
  与 `EnvironmentSkyRenderer` / `EnvironmentWeatherRenderer` 完全一致；同样不销毁共享
  `EnvironmentUniformBuffer`。
- `EnvironmentSurfaceRenderer` 默认 `alpha` 混合：适合在地表 pass 中只覆盖地图区域（例如
  `examples/environment-demo/shaders/environment-surface.wgsl` 在 `uv.y < 0.29` 输出
  `vec4(0, 0, 0, 0)` 保留底层天空，其余区域输出不透明地表）。`blend` 可按需覆盖为
  `none` / `alpha` / `additive`。
- 全屏顶点约定遵循 ADR-0026：规范 WGSL 以 `clip.y = -1` 为屏幕顶部，构建期 naga 生成的
  GLSL ES 3.00 会翻转顶点 Y 轴（`0.5 + ndc.y * 0.5` 在 WebGL2 上 `uv.y=0` 位于顶部）；
  原生 WGSL 语言变体由调用方 / 示例构建期派生的单行 clip-space 变体保证屏幕方向一致
  （参照 `examples/environment-demo` 与 `assets/shaders/environment-sky.wgsl` /
  `environment-weather.wgsl`）。

### 着色器视觉公式（确定性、无运行时随机 / 时间）

- 天空：`horizon = 0.54`；`sunDaylight = smoothstep(-0.12, 0.25, sunDirection.y)`，
  `clockDaylight = 0.5 + 0.5 * cos((timeOfDay - 0.5) * 2π)`，
  `daylight = clamp(sunDaylight * 0.7 + clockDaylight * 0.3, 0, 1)`；
  `dusk = clamp(4 * sunDaylight * (1 - sunDaylight), 0, 1)`；天顶 / 地平渐变叠加暖暮光、
  风致雾霾、太阳圆盘与光晕（投影自 `sunDirection.xy`，受 `sunColor.a` 控制）、`fogColor` /
  `fogDensity` 雾混合，雨天（`wetness`）压暗去饱和、雪天（`snowAmount`）按 `daylight`
  冷却提亮，落到地平线以下后与地面雾霾混合。
- 天气覆盖层：纯浮点 `hash21` 网格；雨丝随 `wetness` 与 `wind.xy` 倾斜、`wind.w` 阵风推进；
  两层雪花随 `snowAmount`、风向 / 阵风移动并做圆形软边；雾带按 `fogDensity` 与低频正弦带
  叠加；无雨雪雾时输出 `vec4(0, 0, 0, 0)`；合成结果按 `fog → rain → snow` 顺序 over 混合。

## 证据等级与验证

- **证据等级 1**（fake 设备 + 构建期真实 naga 31.0.1 编译）：
  - `assets/shaders/environment-*.wgsl` 经共享 linter 与结构 / 布局契约检查；
  - 构建期真实 naga 生成 GLSL ES 3.00 + meta（测试输出到临时目录，不写 `dist`）；
  - 真实 `WebGL2GraphicsDevice` + `FakeWebGL2Context`（GLSL 产物）与真实 `WebGPUDevice` +
    `FakeWebGPUDevice`（真实 WGSL）验证创建、绑定、绘制调用与 dispose / 失败清理；
  - 双假后端上传的 96 字节逐字节一致，`sync()` 上传次数与 `uniformVersion` 严格对应；
  - 静态边界扫描（无 DOM / Node / 第三方 / 后端或渠道分支 / 运行时 GLSL 转译 / `any`）。
- 真实浏览器双后端（WebGPU + WebGL2）像素级一致性、地表地图 Demo 由
  `examples/environment-demo` + `tools/spikes/environment-demo`（证据等级 2，本机 headless
  Chrome）验证：五个预设逐像素对比 `tolerance: 0`、`mismatchPixels: 0`、`maxChannelDelta: 0`，
  三 Pass（Sky / Surface / Weather）共享 96 字节 UBO 每版本仅上传一次；本包单元测试仍为
  证据等级 1（fake 设备 + 构建期真实 naga 31.0.1）。

## 未实现 / 已知限制（下一阶段）

- 天气当前是 L0 全屏程序化覆盖层，不是 GPU 实例化粒子（雨滴 / 雪花落点、遮挡、深度交互）；
  粒子实例化与更细的天气表现留待后续切片。
- 本包不内置地表 / 地图 WGSL 资产；示例 `examples/environment-demo/shaders/environment-surface.wgsl`
  展示由独立 Pass 消费同一 `EnvironmentUniformBuffer` 复用全局参数。
- 未实现阴影、材质系统、全局光照与实时动画 uniform（`timeOfDay` 是环境时钟而非秒表时间；
  天气动画由 `wind.w` 阵风驱动）。
- 真实浏览器演示（`examples/web-gpu-demo` 接入环境背景 / 天气覆盖）与真机验证未在本切片
  完成；fake 设备不执行真实 GL 编译 / 驱动校验，需后续在真实 Chrome / 微信 WebGPU 上验证。
- 不负责 `EnvironmentController.update(deltaMs)` 的调用节奏，由主循环驱动；本包只读
  `uniformVersion` 与 `uniforms`。

## 验证命令

```bash
bunx tsc -p packages/environment-renderer/tsconfig.json --noEmit
bun test tests/environment-renderer-*.test.ts
bun run build:engine-shaders
```
