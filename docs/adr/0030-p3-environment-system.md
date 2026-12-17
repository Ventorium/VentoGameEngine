# ADR-0030：P3 动态环境系统（核心模型、全局参数块、渲染与音频驱动）

- 状态：已生效
- 日期：2026-12-16
- 相关：[01-render-target.md](../architecture/01-render-target.md) §6、[07-graphics-abstraction.md](../architecture/07-graphics-abstraction.md) §8、[09-project-structure.md](../architecture/09-project-structure.md) §9、[ADR-0008](0008-wgsl-single-source.md)、[ADR-0026](0026-cross-backend-2d-coordinates-and-webgpu-device-semantics.md)

## 背景

P3 要求由 Environment Controller 产出全局环境参数块，供天空、地形/地图、天气与音频统一消费；天气/时间变化时只更新参数块一次，不逐帧遍历物体；同一地图需展示白天/夜晚/晴天/雨天/雾天，且 WebGPU UBO 与 WebGL2 uniform block 行为一致。原 01 §6 只给出 `EnvironmentUniforms` 的抽象字段，没有运行时包、布局编码、插值/调度实现、着色器或双后端验证。

## 决策

### 1. `@ventogame/environment`（Runtime Core 纯 TS 包）

- **预设规范化**：`normalizeEnvironmentPreset` 与 `specs/env.schema.json` 对齐并收紧运行时范围：`version` 仅支持 1；`id` 正则；`time` 默认 `{hour:12,minute:0,day:1,season:'spring'}`，hour/minute/day/season 校验；`weather.type` 仅支持内置 `'clear' | 'rain' | 'snow' | 'fog'`（未知拒绝，不静默降级），intensity 0..1（默认 0），wind direction 非零归一化、零向量保留，speed ≥0；`lighting.preset` 内置 `'auto' | 'overcast-soft' | 'bright-day' | 'night-blue' | 'sunset-warm'`；`atmosphere.fog` 0..1；所有非法输入 `EngineError('INVALID_ARGUMENT')` 带 `details.path` 与 hint，不静默 clamp，不修改输入。
- **确定性派生**：`timeOfDay = ((hour%24)+minute/60)/24`；`sunDirection = normalize([cos((timeOfDay-0.25)·2π), sin(...), 0.35])`；`wetness = rain ? intensity : 0`；`snowAmount = snow ? intensity : 0`；`fogDensity = clamp(atmosphere.fog + (fog ? intensity : 0), 0, 1)`；`wind = [dirX·speed, dirY·speed, speed, gustPhase]`（gustPhase 由 timeOfDay 确定性推导）。颜色/强度由太阳高度 daylight、dusk、天气乘子与内置 lighting profile 计算；`sunColor.a` 为太阳强度、`ambientColor.a` 为环境强度、`fogColor.a = 1`。`season`/`day` 仅存储透传，不参与派生。
- **统一 Uniform 块（96 字节 / 24 floats，little-endian）**：`sunDirection@0`（float 3 为 0 padding）、`sunColor@4`、`ambientColor@8`、`fogColor@12`、`fogDensity@16`、`timeOfDay@17`、`wetness@18`、`snowAmount@19`、`wind@20`。WGSL 结构：
  ```wgsl
  struct EnvironmentUniforms {
    sunDirection: vec3<f32>,
    sunColor: vec4<f32>,
    ambientColor: vec4<f32>,
    fogColor: vec4<f32>,
    fogDensity: f32,
    timeOfDay: f32,
    wetness: f32,
    snowAmount: f32,
    wind: vec4<f32>,
  };
  @group(0) @binding(0) var<uniform> environment: EnvironmentUniforms;
  ```
  `packEnvironmentUniforms` / `environmentUniformBytes` / `interpolateEnvironmentUniforms` 为唯一编码/插值实现；WGSL 与 naga 生成的 GLSL ES 3.00 `layout(std140)` 字段顺序/对齐一致（真实双后端验证见 §4）。
- **`EnvironmentController`**：`setPreset`/`setTime`/`setWeather`/`setLighting`/`setAtmosphere` 从**当前可见 uniform** 过渡到新目标（默认 transitionMs 0，支持过渡中再次变更从当前值出发无跳变）；smoothstep 缓动；颜色/强度/标量/风线性，`timeOfDay` 与 `wind.w` 取最短环形差，`sunDirection` 插值后归一化；`update(deltaMs)` 在空闲时立即返回 false（不重算、不分配、不递增版本、不通知），过渡时推进并仅在内容变化时递增 `uniformVersion` 与通知订阅者（订阅者异常隔离）；`writeUniforms` 返回当前 24 floats；非法输入不改变状态。
- **`EnvironmentTimeline`**：以传入 `deltaMs` 推进游戏内时间（默认 `dayDurationMs = 120000`，整数 day/hour/minute 粒度；子分钟仅体现在 `timeOfDay`/`totalMinutes`）；仅在整数分钟或 day 变化时调用 `controller.setTime`；支持 `pause`/`resume`/`setDayDurationMs` 与确定性 `schedule` 事件（`atTimeOfDay∈[0,1)`、`daily`/`once`、局部 `weather`/`lighting`/`atmosphere`、`transitionMs`，区间 `(old,new]`、同 tick 按绝对时间与声明顺序触发，先预计算后应用；单 tick 超过 366 天或 1000 事件原子拒绝）；无 wall clock/定时器/随机。
- **环境音频计划**：`deriveEnvironmentAudioPlan(uniforms)` 返回固定 6 层 `['clear','night','rain','snow','fog','wind']` 的 0..1 增益与 `masterGain`（纯数据，不依赖 Platform/音频实现）。

### 2. `@ventogame/environment-renderer`（渲染包）与 WGSL 资产

- **着色器 helper**：`environmentShaderFromGenerated(meta, files)`（GLSL ES 3.00 + naga meta → 阶段/bindings）与 `environmentShaderFromWgsl(code, options)`（仅引用同一 WGSL，不嵌入、不转译）；与 SpriteBatch 同模式，不按后端名分支。
- **`EnvironmentUniformBuffer`**：创建 96 字节 `['uniform','copy-dst']` GPU buffer 并立即上传；`sync()` 仅在 `controller.uniformVersion !== lastUploadedVersion` 时写一次并返回 true，同版本零 GPU 写；多 pass 共享同一 UBO；`dispose()` 幂等销毁。
- **全屏 pass 渲染器**：`EnvironmentSkyRenderer`（blend none）、`EnvironmentWeatherRenderer` 与新增 `EnvironmentSurfaceRenderer`/`EnvironmentFullscreenPassRenderer`（默认 alpha），构造创建独立 shader/pipeline/layout/bind group（引用共享 UBO，不拥有 buffer），`render(passEncoder)` 执行 `sync → setPipeline → setBindGroup(0) → draw(3,1,0,0)`；构造失败逆序销毁自有句柄，`dispose()` 幂等；因引擎 `setPipeline` 要求当前槽位 layout 一致，Sky/Surface/Weather 必须作为**独立串行 RenderPass**（Sky clear → Surface load/alpha → Weather load/alpha）执行。
- **引擎 WGSL 资产**：`assets/shaders/environment-sky.wgsl`（全屏三角形天空：昼夜/暮光/太阳圆盘与光晕/雾/雨暗化/雪冷却）与 `environment-weather.wgsl`（alpha 全屏程序化雨丝/雪点/雾带，`wetness`/`snowAmount`/`fogDensity`/`wind` 驱动，无天气时 alpha=0）。均为 WGSL 唯一事实来源，经构建期 naga 31.0.1 生成 GLSL ES 3.00 + meta；当前天气为 **L0 全屏程序化覆盖层**，不是 GPU 实例化粒子系统。
- **坐标约定（ADR-0026 延伸）**：规范 WGSL 顶点以 `clip.y = -1` 为屏幕顶部，`uv.y = 0.5 + ndc.y·0.5`；naga 生成的 GLSL 自动翻转 `gl_Position.y`；真实 WebGPU 运行时 WGSL 变体由 demo/spike 构建期对全屏顶点 `clip_position.y` 取反（`deriveWgslLanguageVariant`，恰好一处替换，不手写 GLSL、不运行时转译、不按后端名分支）。真实双后端验证该约定在 5 个预设下 tolerance 0 逐像素一致。
- **Demo 表面 shader**：`examples/environment-demo/shaders/environment-surface.wgsl` 为示例资产（非引擎包内），同一 96B UBO 驱动程序化地图（地面/道路/房屋/树木等，`uv.y` 上方透明保留天空），按 `ambientColor`/`sunColor`/`sunDirection`/`wetness`/`snowAmount`/`fogDensity` 调制；与 Sky/Weather 共享同一 `EnvironmentUniformBuffer`。

### 3. `@ventogame/environment-audio`（环境音频导演）

- `EnvironmentAudioDirector` 依赖 `@ventogame/environment` + `@ventogame/platform` 的 `AudioPlatform`/`AudioStreamPlayer` 接口，不直接触碰平台实现、不加载/解码真实音频文件。
- 构造校验 `audio.capabilities.streamPlayback`，缺失立即抛 `CAPABILITY_UNAVAILABLE`（不静默 no-op/不伪造播放器，不依赖 `maxConcurrentVoices` 该字段仅约束缓冲 voice）；`sources`/`layers` 指定层音源 URL，未配置层不创建播放器并记入 `unconfiguredLayers`。
- 懒创建：仅配置且计划增益 > 0 的层创建播放器（`setLoop(true) → setVolume → play(src)`）；播放中仅音量变化时 `setVolume`（不重复 play/stop/重建）；增益归零 `stop()` 并保留复用直到 `dispose`；`volume = plan.masterGain · layer.gain · director.masterGain`；`sync()` 按 `uniformVersion` 缓存，版本未变零播放器调用；`autoSync` 默认订阅 controller 通知（而非逐帧扫描），`dispose()` 取消订阅并释放播放器；播放后 `player.lastError` 记录到结果不抛出，层内同步异常隔离继续其他层，工厂/能力异常传播。

### 4. 验收证据（2026-12-16）

- 核心/渲染/音频单测：`tests/environment-*.test.ts`（环境核心 90、timeline 25、renderer 52、audio director/static 39）均为纯核心/ fake 设备/ fake AudioPlatform 等级 1。
- 真实浏览器验收（等级 2 仅本机 headless，不是真机）：`tools/spikes/environment-demo/run.ts` 在 Chrome 159.0.8154.59 / Apple Metal 3 真实 WebGPU + 真实 WebGL2 上 36/36 checks：
  - 同一程序化地图 320×180 RGBA8，5 预设 `day-clear` / `night-clear` / `rain` / `fog` / `snow`：WebGL2 与 WebGPU hash 分别 `2c230211b246e7dd` / `b41ecbe57118bd0b` / `9fbc49542e7fe855` / `ac1826c11c0c77ca` / `3d6d9aa2f68791e4`，全部 `mismatchPixels:0`、`maxChannelDelta:0`（tolerance 0）；10/10 预设对 `mismatchPixels=57600`、`maxChannelDelta≥104` 证明视觉可区分；
  - 过渡 `day-clear→night-clear` 4×250ms：每步跨后端 0 差异，最终与直接目标预设 0 差异；`uniformVersion` 增量 4、两后端上传各增量 4、draw 各 12（每帧 3）、每步最多 1 次上传；
  - 空闲 120 帧：版本 11→11、上传计数不变（`idleUploadsDuringIdle=0`）、`drawCallsPerFrame=3`、`sceneObjectIterations=0`、`materialObjectUpdates=0`；本机 headless `updateMs` 平均 0.002ms/最大 0.1ms（仅 JS 计时，非性能基线）；
  - 截图（可见 canvas 与离屏 `captureScreenshotAsync`）与像素结果 0 差异，`uncapturederror`/device lost/GL error/page error 为空，dispose 清理无错。
- 说明：地图为单全屏程序化 pass，无场景对象列表，因此 `sceneObjectIterations:0` 是架构事实而非通用场景图性能证明；未实测真实场景数百物体遍历/真实手机 GPU/微信小游戏。

## 实现修正（2026-12-17）

- `EnvironmentTimeline` 整数分钟推进由 `controller.setTime(..., { transitionMs: 0 })` 改为 `controller.mergeTime(...)`：`mergeTime` 在空闲时与立即设置时间等价；过渡中只替换目标 uniforms，保留 `from` / `elapsedMs` / `durationMs`，因此 `transitionMs > 单游戏分钟` 的事件过渡不会被下一分钟的时间同步截断。`setTime` 原有语义不变；这是 P3 核心的兼容性修正，不改变本 ADR 的决策。

## 限制与后续

- 天气为全屏程序化覆盖层，未实现 GPU 实例化雨雪粒子（遮挡/落点/深度交互）；无阴影/材质系统/后处理。
- `season`/`day` 不参与 uniform 派生；天气仅四种内置值，无随机/自定义混合天气；`EnvironmentTimeline` 假定由它管理控制器时间，无存档/重置序列化。
- 环境音频未接入真实音频资源/解码，未做浏览器/真机发声、autoplay 与后台焦点验证；无连续 crossfade 斜坡（每个环境版本直接设目标音量）。
- 真实浏览器验证仅 headless Chrome 159 Apple Metal（等级 2）；手机 H5 / Android WebView / iOS Safari / 微信小游戏真机未验证。
- 边界：`EnvironmentController`/`timeline` 不使用 wall clock/定时器；渲染层只在 `uniformVersion` 变化时上传一次；`EnvironmentAudioDirector` 按版本通知同步、不逐帧操作。
