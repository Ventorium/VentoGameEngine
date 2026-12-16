# `@ventogame/environment`

VentoGame P3 动态环境系统的 **Runtime Core** 纯 TypeScript 模块：环境预设规范化与校验、确定性环境参数派生、统一环境 Uniform 块（24 floats / 96 字节）、`EnvironmentController`（全局参数块 + 插值 + 状态转换）、`EnvironmentTimeline`（确定性时间推进与天气/光照/氛围事件调度）以及环境驱动音频的纯数据计划。

- **只依赖** `@ventogame/core`（`EngineError` / `isEngineError`）；零第三方依赖。
- **零平台 API**：无 DOM / Node / 图形后端 / 平台服务依赖，无后端名或渠道名分支。
- **确定性**：不读系统时钟、不使用定时器/随机数；时间只由调用方通过 `update(deltaMs)` / `tick(deltaMs)` 驱动。
- 对应文档：[01-render-target.md](../../docs/architecture/01-render-target.md) §6、[07-graphics-abstraction.md](../../docs/architecture/07-graphics-abstraction.md) §8、[09-project-structure.md](../../docs/architecture/09-project-structure.md) §9、[`specs/env.schema.json`](../../specs/env.schema.json)。

## 文件组织

| 文件 | 职责 |
|---|---|
| `src/types.ts` | 公共类型（预设、规范化预设、`EnvironmentUniforms`、运行时状态、音频计划） |
| `src/validate.ts` | `normalizeEnvironmentPreset()`：严格按 `specs/env.schema.json` 校验 + 默认值 + 深只读 |
| `src/presets.ts` | 内置常量、光照 profiles、`deriveEnvironmentUniforms()` / `deriveEnvironmentState()` |
| `src/uniforms.ts` | `ENVIRONMENT_UNIFORM_LAYOUT`、打包、LE 字节编码、相等比较、插值 |
| `src/controller.ts` | `EnvironmentController`：立即设置、过渡、订阅、版本、`writeUniforms()` |
| `src/timeline.ts` | `EnvironmentTimeline`：确定性时间推进、暂停/时间尺度、天气/光照/氛围事件调度 |
| `src/audio.ts` | `deriveEnvironmentAudioPlan()`：纯数据音频混合计划（不播放声音） |
| `src/index.ts` | 公共导出 |

## 快速用法

```ts
import {
  EnvironmentController,
  normalizeEnvironmentPreset,
  deriveEnvironmentUniforms,
  deriveEnvironmentAudioPlan,
  environmentUniformBytes,
} from '@ventogame/environment';

// 纯函数：校验/规范化 + 派生
const preset = normalizeEnvironmentPreset({
  version: 1,
  id: 'village-morning',
  time: { hour: 8, minute: 30, day: 1, season: 'spring' },
  weather: { type: 'rain', intensity: 0.6, wind: { direction: [1, 0], speed: 2 } },
  lighting: { preset: 'overcast-soft' },
  atmosphere: { fog: 0.3 },
});
const uniforms = deriveEnvironmentUniforms(preset);
const audio = deriveEnvironmentAudioPlan(uniforms);

// 控制器：全局参数块 + 过渡
const controller = new EnvironmentController({ transitionMs: 1000 });
controller.subscribe((current, version) => {
  // 仅在 uniforms/version 实际变化时同步调用
  uploadUniformsOnce(environmentUniformBytes(current)); // 由渲染层注入上传实现
});

controller.setTime({ hour: 0 }); // 从当前可见 uniforms 过渡到新目标
// 每帧：
controller.update(deltaMs); // 空闲时立即返回 false，不重算/不分配/不递增版本/不通知

// 渲染层只在 uniformVersion 变化时上传一次（不是每帧遍历物体）
let uploadedVersion = -1;
if (uploadedVersion !== controller.uniformVersion) {
  uploadedVersion = controller.uniformVersion;
  // controller.writeUniforms(out) 可复用 Float32Array(24)
}

// 时间线：确定性推进时间，并在游戏内时刻触发天气/光照/氛围事件
const timeline = new EnvironmentTimeline({
  controller,
  dayDurationMs: 120_000, // 默认值：2 分钟 = 1 游戏日
  schedule: [
    {
      id: 'noon-rain',
      atTimeOfDay: 0.5, // 12:00
      action: { weather: { type: 'rain', intensity: 0.6 } },
      transitionMs: 1500,
    },
  ],
});
const tick = timeline.tick(deltaMs); // 整数分钟变化或事件触发才操作 controller
controller.update(deltaMs); // 过渡仍由调用方驱动
if (tick.changed) {
  // tick.events 为本次触发的事件 id 列表（按触发顺序）
}
```

## 1. 类型与预设规范化

### 1.1 导出类型

- `EnvironmentPreset`（原始/局部 `VentoEnv` 形状）、`EnvironmentTime`、`EnvironmentWeather`、`EnvironmentWind`、`EnvironmentLighting`、`EnvironmentAtmosphere`
- `NormalizedEnvironmentPreset` 及 `NormalizedEnvironmentTime/Weather/Wind/Lighting/Atmosphere`
- `Season = 'spring' | 'summer' | 'autumn' | 'winter'`
- `WeatherType = 'clear' | 'rain' | 'snow' | 'fog'`
- `LightingPresetName = 'auto' | 'overcast-soft' | 'bright-day' | 'night-blue' | 'sunset-warm'`
- `EnvironmentUniforms`、`EnvironmentDerivedState`、`EnvironmentRuntimeState`
- `EnvironmentAudioLayerId / EnvironmentAudioLayer / EnvironmentAudioPlan`

常量：`WEATHER_TYPES`、`SEASONS`、`BUILTIN_LIGHTING_PRESET_NAMES`、`LIGHTING_PROFILES`、`DEFAULT_ENVIRONMENT_TIME/WEATHER/LIGHTING_PRESET/FOG`、`TAU`。

### 1.2 校验与默认值（与 `specs/env.schema.json` 一致）

`normalizeEnvironmentPreset(raw: unknown): NormalizedEnvironmentPreset`

| 字段 | 规则 | 缺省 |
|---|---|---|
| 顶层 | 必须是非数组对象；`additionalProperties: true`，未知字段（含 `$schema`、`metadata`）**丢弃**，不进入规范化结果、不参与派生 | — |
| `version` | 必填，正整数，仅支持 `1`（其他整数如 `2` 明确报“unsupported version”，不静默迁移） | 无 |
| `id` | 必填字符串，匹配 `/^[a-z0-9][a-z0-9-]*$/` | 无 |
| `name` | 可选；若提供必须是非空字符串 | 省略 |
| `time` | 可选对象；**禁止未知字段**；`hour` 整数 0..23、`minute` 整数 0..59、`day` 整数 ≥ 1、`season` ∈ `SEASONS` | `{ hour: 12, minute: 0, day: 1, season: 'spring' }` |
| `weather` | 可选对象；**禁止未知字段**；`type` 必须是内置 `WeatherType`（schema 只要求非空字符串，但运行时控制器只实现四种内置天气，未知/空字符串明确拒绝并带 allowed hint，不静默降级）；`intensity` 有限数 0..1 | `type: 'clear'`, `intensity: 0` |
| `weather.wind` | 可选对象；**禁止未知字段**；`direction` 恰好 2 个有限数；长度 > 0 归一化为单位向量，长度 0 保留 `[0, 0]` 且 `speed` 不限；不修改输入 | `direction: [1, 0]` |
| `weather.wind.speed` | 有限数 ≥ 0 | `0` |
| `lighting` | 可选对象；`additionalProperties: true`，未知字段忽略；`preset` 若提供必须属于 `BUILTIN_LIGHTING_PRESET_NAMES`（未知拒绝，带 allowed hint） | `{ preset: 'auto' }` |
| `atmosphere` | 可选对象；`additionalProperties: true`，未知字段忽略；`fog` 有限数 0..1 | `{ fog: 0 }` |

最小合法预设 `{ "version": 1, "id": "min" }` 规范化为：12:00 春、`clear` 强度 0、风向 `[1, 0]` 风速 0、`auto`、雾 0。

- 所有错误均为 `EngineError('INVALID_ARGUMENT')`，带 `details.path`（如 `time.hour`、`weather.type`、`weather.wind.direction`、`lighting.preset`）与 `hint`；未知枚举错误在 `details.allowed` 中列出允许值。
- **不静默 clamp / 取整 / 降级**：`hour: 1.5`、`hour: 24`、`intensity: 1.2`、`NaN`、`Infinity`、字符串数字等一律拒绝。
- 规范化结果深只读（`Object.freeze` 到嵌套对象/数组）；输入对象不被修改。
- `clear` 时 `intensity` 仍可存储（0..1），但派生 `wetness` / `snowAmount` / `fogDensity(仅天气部分)` 为 0。

## 2. 派生公式（纯函数、确定性）

`deriveEnvironmentUniforms(preset: NormalizedEnvironmentPreset): EnvironmentUniforms`
`deriveEnvironmentState(preset): EnvironmentDerivedState`

- `timeOfDay = ((hour % 24) + minute / 60) / 24`，位于 `[0, 1)`（12:00 → `0.5`）。
- `angle = (timeOfDay - 0.25) * 2π`；`elevation = sin(angle)`；`azimuth = cos(angle)`；
  `sunDirection = normalize([azimuth, elevation, 0.35])`（固定 z 0.35；单位长度。12:00 最高，0:00 最低，6:00/18:00 位于地平线）。
- `wetness = weather.type === 'rain' ? intensity : 0`
- `snowAmount = weather.type === 'snow' ? intensity : 0`
- `fogDensity = clamp01(atmosphere.fog + (weather.type === 'fog' ? intensity : 0))`（clamp 仅作用于派生和，不修改 preset）
- `wind = [dirX * speed, dirY * speed, speed, gustPhase]`，`gustPhase = (timeOfDay * 2π * 4) % 2π`（`[0, 2π)`）
- 光照/颜色：
  - `daylight = smoothstep(-0.12, 0.25, elevation)`（0..1）；`dusk = clamp01(4 * daylight * (1 - daylight))`
  - 太阳基色：夜晚冷蓝 `[0.45, 0.56, 0.85]` → 白天暖白 `[1, 0.96, 0.86]`，再按 `dusk * 0.7` 混向 `[1, 0.56, 0.26]`；太阳强度 `0.08 + 0.82 * daylight`（a 分量）
  - 环境光基色：夜晚深蓝 `[0.10, 0.14, 0.30]` → 白天蓝天空 `[0.56, 0.72, 1.0]`，再按 `dusk * 0.45` 混向 `[0.72, 0.56, 0.52]`；环境光强度 `0.26 + 0.54 * daylight`（a 分量）
  - 雾基色：夜晚 `[0.06, 0.09, 0.16]` → 白天 `[0.82, 0.88, 0.94]`；天气雾色按 `intensity` 混合：雨 `[0.45, 0.53, 0.64]`、雪 `[0.86, 0.91, 0.96]`、雾 `[0.70, 0.72, 0.75]`、晴保持基色
  - 天气乘子（按 `intensity` 从 1 线性混合，`intensity = 0` 时与晴天完全一致；`clear` 的 `intensity` 仅保留在 preset/state，不参与任何 uniforms 派生，任意强度均与晴天外观一致）：
    - 雨：太阳强度 ×0.35、环境光强度 ×0.62；太阳乘色 `[0.78, 0.84, 0.92]`、环境光乘色 `[0.58, 0.66, 0.78]`
    - 雪：太阳强度 ×0.52、环境光强度 ×0.90；太阳乘色 `[0.90, 0.94, 1.0]`、环境光乘色 `[0.92, 0.95, 1.0]`
    - 雾：太阳强度 ×0.40、环境光强度 ×0.80；太阳乘色 `[0.84, 0.86, 0.88]`、环境光乘色 `[0.70, 0.73, 0.76]`
  - 内置 lighting profile 再乘（`auto` 为恒等）：

| profile | sunScale | sunTint | ambientScale | ambientTint | fogTint |
|---|---|---|---|---|---|
| `auto` | 1 | `[1, 1, 1]` | 1 | `[1, 1, 1]` | `[1, 1, 1]` |
| `overcast-soft` | 0.58 | `[0.86, 0.89, 0.93]` | 1.04 | `[0.88, 0.90, 0.92]` | `[0.94, 0.95, 0.96]` |
| `bright-day` | 1.08 | `[1, 0.98, 0.90]` | 1.12 | `[0.96, 0.98, 1]` | `[1, 1, 1]` |
| `night-blue` | 0.72 | `[0.58, 0.70, 1]` | 0.78 | `[0.60, 0.72, 1]` | `[0.58, 0.70, 0.95]` |
| `sunset-warm` | 0.96 | `[1, 0.72, 0.42]` | 0.92 | `[1, 0.84, 0.70]` | `[1, 0.78, 0.58]` |

  - 最终所有颜色/强度分量 clamp 到 `[0, 1]`；`fogColor = [r, g, b, 1]`。`season` / `day` 保留在 state/preset，当前不参与 uniforms 派生。

参考派生值（`sunColor` / `ambientColor` / `fogColor` 均为 `[r, g, b, intensity]`，保留 3 位小数）：

| 场景 | sunColor | ambientColor | fogColor | sunDirection |
|---|---|---|---|---|
| 正午 晴 auto | `[1.000, 0.960, 0.860, 0.900]` | `[0.560, 0.720, 1.000, 0.800]` | `[0.820, 0.880, 0.940, 1]` | `[0.000, 0.944, 0.330]` |
| 午夜 晴 auto | `[0.450, 0.560, 0.850, 0.080]` | `[0.100, 0.140, 0.300, 0.260]` | `[0.060, 0.090, 0.160, 1]` | `[0.000, -0.944, 0.330]` |
| 正午 雨 1 auto | `[0.780, 0.806, 0.791, 0.315]` | `[0.325, 0.475, 0.780, 0.496]` | `[0.450, 0.530, 0.640, 1]` | `[0.000, 0.944, 0.330]` |
| 正午 雪 1 auto | `[0.900, 0.902, 0.860, 0.468]` | `[0.515, 0.684, 1.000, 0.720]` | `[0.860, 0.910, 0.960, 1]` | `[0.000, 0.944, 0.330]` |
| 正午 雾 1 auto | `[0.840, 0.826, 0.757, 0.360]` | `[0.392, 0.526, 0.760, 0.640]` | `[0.700, 0.720, 0.750, 1]` | `[0.000, 0.944, 0.330]` |
| 正午 晴 overcast-soft | `[0.860, 0.854, 0.800, 0.522]` | `[0.493, 0.648, 0.920, 0.832]` | `[0.771, 0.836, 0.902, 1]` | `[0.000, 0.944, 0.330]` |
| 正午 晴 bright-day | `[1.000, 0.941, 0.774, 0.972]` | `[0.538, 0.706, 1.000, 0.896]` | `[0.820, 0.880, 0.940, 1]` | `[0.000, 0.944, 0.330]` |
| 正午 晴 night-blue | `[0.580, 0.672, 0.860, 0.648]` | `[0.336, 0.518, 1.000, 0.624]` | `[0.476, 0.616, 0.893, 1]` | `[0.000, 0.944, 0.330]` |
| 正午 晴 sunset-warm | `[1.000, 0.691, 0.361, 0.864]` | `[0.560, 0.605, 0.700, 0.736]` | `[0.820, 0.686, 0.545, 1]` | `[0.000, 0.944, 0.330]` |

`deriveEnvironmentState(preset)` 返回目标/离散值：`time`、`timeOfDay`、`weatherType`、`intensity`、`wind`、`lighting`、`fog`、`wetness`、`snowAmount`、`fogDensity`。

## 3. 统一 Uniform 块布局（WebGPU UBO 与 WebGL2 std140 一致）

按 **float 索引**导出：

```ts
export const ENVIRONMENT_UNIFORM_LAYOUT = {
  sunDirection: { offsetFloats: 0, components: 3 }, // float 3 为 padding
  sunColor: { offsetFloats: 4, components: 4 },
  ambientColor: { offsetFloats: 8, components: 4 },
  fogColor: { offsetFloats: 12, components: 4 },
  fogDensity: { offsetFloats: 16, components: 1 },
  timeOfDay: { offsetFloats: 17, components: 1 },
  wetness: { offsetFloats: 18, components: 1 },
  snowAmount: { offsetFloats: 19, components: 1 },
  wind: { offsetFloats: 20, components: 4 },
} as const;
export const ENVIRONMENT_UNIFORM_FLOATS = 24;
export const ENVIRONMENT_UNIFORM_BYTES = 96;
```

| 字段 | float 偏移 | 字节偏移 | 分量 | 对齐 |
|---|---|---|---|---|
| `sunDirection` | 0..2 | 0..11 | 3 | 16 B（vec3） |
| padding | 3 | 12..15 | 1 | 写 0 |
| `sunColor` | 4..7 | 16..31 | 4 | 16 B（vec4） |
| `ambientColor` | 8..11 | 32..47 | 4 | 16 B（vec4） |
| `fogColor` | 12..15 | 48..63 | 4 | 16 B（vec4） |
| `fogDensity` | 16 | 64..67 | 1 | 4 B |
| `timeOfDay` | 17 | 68..71 | 1 | 4 B |
| `wetness` | 18 | 72..75 | 1 | 4 B |
| `snowAmount` | 19 | 76..79 | 1 | 4 B |
| `wind` | 20..23 | 80..95 | 4 | 16 B（vec4） |

**WGSL 声明（各 Pass 共用同一份，构建期转译，meta 映射到 uniform block）**：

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

@group(0) @binding(0) var<uniform> env: EnvironmentUniforms;
```

GLSL ES 3.00 对应 `layout(std140) uniform EnvironmentBlock { ... }`，字段顺序与偏移一致（`vec3` 后 1 float padding）。总大小 96 字节、16 字节对齐。

- `packEnvironmentUniforms(uniforms, out?)`：写入 24 个 float；padding float 3 恒为 0；`out` 可复用（必须为长度 24 的 `Float32Array`，否则 `INVALID_ARGUMENT`）。所有数值必须有限（NaN / Infinity / 缺字段 / 长度不对 → `INVALID_ARGUMENT`，不静默 clamp）；校验失败时不写 `out`。
- `environmentUniformBytes(uniforms)`：用 `DataView.setFloat32(offset, value, true)` 写 96 字节 little-endian IEEE754，跨平台确定；在小端平台上与 `Float32Array` 视图逐字节一致。
- `environmentUniformsEqual(a, b)`：逐字段精确比较。
- `interpolateEnvironmentUniforms(from, to, alpha)`：见下节；`alpha` 须有限（否则 `INVALID_ARGUMENT`），超出 `[0, 1]` 钳制到端点。

## 4. `EnvironmentController`

```ts
new EnvironmentController(options?: { initial?: unknown; transitionMs?: number })
```

- `initial` 缺省 `{ version: 1, id: 'default' }`，按 `normalizeEnvironmentPreset` 校验；`transitionMs` 缺省 `0`（立即完成），必须有限且 ≥ 0。
- **只读视图**：
  - `uniforms`：当前**可见** uniforms 快照（过渡中为当前插值结果；深只读、冻结）。
  - `preset`：当前**目标**预设（规范化、深只读）。
  - `state`：**目标**离散/派生字段（`time`、`timeOfDay`、`weatherType`、`intensity`、`wind`、`lighting`、`fog`、`wetness`、`snowAmount`、`fogDensity`）+ 控制器标志（`transitioning`、`progress`、`uniformVersion`）。注意：`state` 是目标值，不是过渡中的可见插值；当前可见值请读 `uniforms`。
  - `transitioning: boolean`；`progress: number`（0..1，空闲时为 `1`）。
  - `uniformVersion: number`：初始为 `1`，`uniforms` 内容每次实际变化时递增 1；空闲 `update` 不递增。
- **变更 API**（全部在应用前完整校验；非法输入抛 `INVALID_ARGUMENT`，不改变现有状态/过渡/版本/通知）：
  - `setPreset(preset: unknown, options?: { transitionMs?: number })`
  - `setTime(time: Partial<EnvironmentTime>, options?)`：与当前目标 `time` 按字段合并（省略字段保留当前目标值）。
  - `setWeather(weather: Partial<EnvironmentWeather>, options?)`：与当前目标 `weather` 合并；若含 `wind` 对象，其内部 `direction` / `speed` 也按字段合并（省略字段保留当前目标值）。要重置字段请显式传入完整对象。
  - `setLighting(preset: LightingPresetName, options?)`
  - `setAtmosphere(fog: number, options?)`
  - 每次变更都以**当前可见 uniforms** 为起点向新目标过渡（支持过渡中再次变更：从当前插值起点重设目标，无跳变）。
  - 若新目标的 uniforms 与当前可见 uniforms 精确相等（例如只改 `id` / `name` / `day` / `season`），只更新目标预设/状态，不启动过渡、不递增版本、不通知。
- **过渡**：
  - 缓动：`smoothstep(t) = t * t * (3 - 2 * t)`（`t` 为经过时间 / 总时长）。
  - 颜色/强度/标量/风 `x,y,z`：线性插值。
  - `timeOfDay`：周期 1 的最短环形差插值（`delta = ((to - from + 0.5) % 1 + 1) % 1 - 0.5`），23:59 → 00:01 走近路。
  - `wind.w`（`gustPhase`）：周期 2π 的最短环形差插值，结果保持在 `[0, 2π)`。
  - `sunDirection`：线性插值后归一化；若长度为 0（完全抵消）保留目标方向。
  - 完成时：`uniforms` 直接精确赋为目标快照、`transitioning = false`、`progress = 1`。
  - `transitionMs = 0`：立即完成并递增版本/通知。
- **`update(deltaMs: number): boolean`**：`deltaMs` 必须有限且非负，否则 `INVALID_ARGUMENT`。
  - 无过渡：立即返回 `false`，不重算 uniforms、不分配、不递增版本、不通知。
  - 有过渡：推进经过时间，计算并更新当前 uniforms；内容变化时版本 +1 并同步通知，返回 `true`。`update(0)` 返回 `true` 但不改变内容/版本。单次 `update` 可跨越总时长直接完成。
  - 过渡内只做标量/数组数值运算（不遍历任何场景物体）。
- **订阅**：`subscribe(listener: (uniforms, version) => void): () => void`
  - **不立即调用**；仅在 uniforms/version 实际更新时同步调用（立即完成、过渡每次内容变化、完成时），按注册顺序。
  - 取消订阅函数幂等；通知过程中取消的订阅者会被跳过；通知过程中新增的订阅者不会收到当前通知。
  - 单个订阅者抛错被捕获隔离：不向 `set*` / `update` 调用方抛出，不影响控制器状态与其他订阅者。
  - `dispose()`：幂等清理全部监听器；控制器仍可继续使用并更新版本；仅清理监听器，不依赖 GC 释放资源。
- **`writeUniforms(out?: Float32Array): Float32Array`**：打包当前可见 uniforms 为 24 floats（`out` 规则同 `packEnvironmentUniforms`）；不改变版本、不通知。渲染层按 `uniformVersion` 仅在变化时上传一次，而不是每帧遍历物体。
- 版本单调：每次实际内容变化 +1，连续多次 `set*` 后 `uniformVersion` 单调递增。

## 5. `EnvironmentTimeline`（时间推进与天气/光照事件调度）

```ts
new EnvironmentTimeline(options: {
  controller: EnvironmentController; // 必填，必须是 EnvironmentController 实例
  dayDurationMs?: number;            // 一整天对应的真实毫秒数；默认 120000，有限且 > 0
  schedule?: readonly EnvironmentTimelineEvent[];
})
```

- 常量导出：`DEFAULT_ENVIRONMENT_DAY_DURATION_MS = 120000`（2 分钟 = 1 游戏日，1 游戏分钟 ≈ 83.33 ms）、`ENVIRONMENT_TIMELINE_MAX_DAYS_PER_TICK = 366`、`ENVIRONMENT_TIMELINE_MAX_EVENTS_PER_TICK = 1000`。
- 类型导出：`EnvironmentTimelineRepeat = 'daily' | 'once'`、`EnvironmentTimelineAction`、`EnvironmentTimelineEvent`、`EnvironmentTimelineOptions`、`EnvironmentTimelineTickResult`。
- 构造校验（全部 `EngineError('INVALID_ARGUMENT')`，带 `details.path` 与 `hint`，失败不改变 `controller` 状态/版本/通知、不冻结或修改输入）：
  - `options` 必须是对象；`options.controller` 必须是 `EnvironmentController` 实例；
  - `options.dayDurationMs` 必须有限且 `> 0`（0、负数、`NaN`、`Infinity`、非数字拒绝，不默认回退）；
  - `options.schedule` 若提供必须是数组，逐项校验（未知字段拒绝）。

### 5.1 内部时钟与控制器同步（整数分钟粒度）

- `totalMinutes` 为自第 1 天 00:00 起的**浮点游戏分钟**，构造时由 `controller.preset.time` 初始化：`(day - 1) * 1440 + hour * 60 + minute`。
- `tick(deltaMs)` 推进 `deltaMinutes = deltaMs * 1440 / dayDurationMs`；`elapsedMs` 累加未暂停时实际处理的 `deltaMs`（暂停期间不计，`tick(0)` 不增加）。
- 派生：
  - `dayIndex = floor(totalMinutes / 1440)`，`day = dayIndex + 1`；
  - `minuteOfDay = totalMinutes - dayIndex * 1440`（`[0, 1440)`），`timeOfDay = minuteOfDay / 1440`（`[0, 1)`，浮点精确）；
  - `hour = floor(minuteOfDay / 60)`、`minute = floor(minuteOfDay % 60)`（向下取整，0..23 / 0..59）。
- `EnvironmentController` / `EnvironmentPreset` 只接受整数 `hour` / `minute`。因此时间线**仅在整数 `day/hour/minute` 变化时**调用一次 `controller.setTime({ hour, minute, day }, { transitionMs: 0 })`：
  - 保留当前目标 `season`（`setTime` 按字段合并）以及 `id` / `name` / 天气 / 光照 / 氛围等其他字段；
  - 分钟未变的 tick 只推进内部浮点 `totalMinutes` / `timeOfDay` 与 `elapsedMs`，**不触碰控制器**（版本/通知不变），返回 `timeChanged: false`、`changed: false`；
  - 默认 `dayDurationMs = 120000` 时每游戏分钟约 83.33 ms；因此 `controller` 目标的 `timeOfDay` 按整数分钟阶跃，而 `timeline.timeOfDay` 为连续浮点值（可用于子分钟级自定义插值）。若需要更细的控制器步进，可缩短 `dayDurationMs` 或由调用方读取 `timeline.timeOfDay`；
  - 仅 `day` 变化（如整 24 小时 tick）且 `timeOfDay` 相同（可见 uniforms 不变）时仍调用 `setTime` 更新目标 `day`，但控制器按既有 no-op 语义不递增 `uniformVersion` / 不通知；时间线的 `timeChanged` / `changed` 仍为 `true`。
- 时间线不持有、不遍历任何场景物体；每次 tick 的工作量只与标量运算、时间变化/事件触发及（上限内的）事件数量相关。

### 5.2 暂停、恢复与时间尺度

- `pause()` / `resume()`：幂等；`paused` 与 `isPaused()` 查询暂停状态。
- 暂停时或 `deltaMs === 0`：先校验 `deltaMs`（必须有限非负），随后**立即返回** no-op：`changed: false`、`timeChanged: false`、`events: []`，不推进 `totalMinutes` / `elapsedMs`、不触发事件、不调用控制器、不递增版本/通知（即使暂停时传入极大 `deltaMs` 也不做天数/事件上限检查）。
- `setDayDurationMs(ms)`：有限且 `> 0`；保持当前 `totalMinutes` / `elapsedMs` / 所有 getter 与控制器状态不变，仅影响后续 tick 的换算率；非法值抛 `INVALID_ARGUMENT`（`details.path = 'dayDurationMs'`）且不改变状态。
- 暂停不清除已触发的 `once` 记录；未提供 `reset()`（需要重置时请重新创建 timeline 或 controller）。

### 5.3 事件调度（`schedule`）

```ts
interface EnvironmentTimelineEvent {
  readonly id: string;                 // 非空、schedule 内唯一
  readonly atTimeOfDay: number;        // [0, 1)：0 = 00:00，0.5 = 12:00；1 等价于次日 0，直接拒绝
  readonly action: {
    readonly weather?: EnvironmentWeather;      // 局部字段；wind 内部同样按字段合并
    readonly lighting?: LightingPresetName;
    readonly atmosphere?: number;               // 雾浓度 0..1
  };
  readonly repeat?: 'daily' | 'once';  // 默认 'daily'
  readonly transitionMs?: number;      // 有限非负；默认 0（立即）；触发时传给 setPreset
}
```

- 校验：`id` 非空且唯一；`atTimeOfDay` 有限且在 `[0, 1)`；`repeat` 只能是 `'daily'` / `'once'`；`transitionMs` 有限非负；`action` 必须是非空对象且至少定义 `weather` / `lighting` / `atmosphere` 之一（未知字段拒绝；提供的 `weather` 与 `weather.wind` 不得为空对象）；`weather` / `lighting` / `atmosphere` 的值按 `normalizeEnvironmentPreset` 规则校验（不静默 clamp / 取整）；错误路径如 `options.schedule[0].action.weather.wind.direction[1]`。
- `schedule` getter：返回深只读规范化副本（默认值已填充：`repeat: 'daily'`、`transitionMs: 0`；`weather.wind.direction` 为单位向量，部分字段保持省略）；构造输入数组/对象不被修改也不被冻结。
- 触发区间：记旧/新累计分钟为 `old` / `new`，事件在绝对分钟 `k * 1440 + atTimeOfDay * 1440`（`k >= 0` 为从第 1 天起的天索引）处发生。仅在 **`(old, new]`** 内触发——旧时刻（含构造时或上次 tick 恰好停在事件时刻）不触发，正好落在 `new` 的事件触发等号。
- `repeat: 'daily'`：每次经过该时刻都触发；单次 tick 跨多天会按天依次全部触发。`repeat: 'once'`：只在首次经过时触发一次，之后记录到 `firedOnceEventIds`（按触发顺序的冻结副本）并永不重复。
- 同一次 tick 内所有事件按**绝对时间升序**触发；绝对时间完全相同的事件按其在 `schedule` 中的原始下标顺序触发。
- 应用顺序与原子性：
  1. 先计算 `new` 时钟与所有待触发事件（含每日跨天展开）；若单次 tick 跨越超过 `366` 天或触发事件总数超过 `1000`，抛 `INVALID_ARGUMENT`（`details.path = 'deltaMs'`，`details.days` / `details.maxDays` 或 `details.maxEvents`），**不推进时间线、不修改控制器、不记录 `once`**；
  2. 若整数时间变化，先调用 `controller.setTime({ hour, minute, day }, { transitionMs: 0 })`；
  3. 顺序构建每个事件的候选完整预设：以「当前目标预设（已含本次新整数时间）」为基线，局部合并事件 `action`（未指定字段保留；`weather.wind` 按 `direction` / `speed` 字段合并），经 `normalizeEnvironmentPreset` 得到完整预设；所有候选预设均先在纯内存中计算成功后再写入控制器；
  4. 每个事件调用一次 `controller.setPreset(candidate, { transitionMs: event.transitionMs })`。后触发事件基于前一事件结果继续合并；`transitionMs > 0` 时启动控制器过渡（由调用方 `controller.update(deltaMs)` 推进，版本/通知遵循控制器规则），默认 `0` 立即生效；
  5. 事件目标与当前可见状态完全相同时仍记入 `events` 且 `changed: true`，但控制器可能不递增版本/不通知（遵循 `setPreset` no-op 语义）。
- 首个 tick 前不会预触发任何事件；`once` 也从时间线构造后的首次经过开始计算。

### 5.4 读取 API 与 `tick` 结果

- getter：`controller`、`dayDurationMs`、`schedule`、`paused`、`isPaused()`、`timeOfDay`、`totalMinutes`、`elapsedMs`、`day`、`hour`、`minute`、`firedOnceEventIds`。
- `tick(deltaMs: number): EnvironmentTimelineTickResult`（返回冻结对象，`events` 为冻结数组）：
  - `timeOfDay`、`hour`、`minute`、`day`、`totalMinutes`、`elapsedMs`：本次 tick 后的内部时钟（`timeOfDay`/`totalMinutes` 为浮点，`hour`/`minute`/`day` 为向下取整后的整数时钟）；
  - `timeChanged`：整数 `day`/`hour`/`minute` 是否变化（等价于是否调用 `setTime`）；
  - `events`：本次触发的事件 id 列表（触发顺序；daily 跨多天可重复出现同一 id）；
  - `changed = timeChanged || events.length > 0`；
  - `uniformVersion`：本次 tick 结束后的 `controller.uniformVersion`（事件启动过渡时该值不立即变化，需调用 `controller.update`）。
- 注意：`changed` / `timeChanged` 反映整数时钟或事件触发，不反映纯子分钟推进；子分钟推进时 `timeOfDay` / `totalMinutes` / `elapsedMs` 仍会更新，但返回 `changed: false` 且不触碰控制器。
- 确定性：没有 wall-clock、定时器、随机数；相同初始状态与 `tick` 序列产生完全相同的时间、事件与控制器状态。事件调度与控制器更新都是纯浮点标量/对象运算，不引用图形、平台或场景对象。

## 6. 环境驱动音频（纯数据计划）

`deriveEnvironmentAudioPlan(uniforms: EnvironmentUniforms): EnvironmentAudioPlan`

- 不依赖 `@ventogame/platform`，不播放声音、不伪造实际音量；只输出供后续音频适配器/crossfade 使用的数据。
- `ENVIRONMENT_AUDIO_LAYER_ORDER = ['clear', 'night', 'rain', 'snow', 'fog', 'wind']`；**始终返回全部 6 层**（固定顺序，增益可为 0，便于 crossfade），每层 `loop: true`；plan / layers / layer 深只读。
- 增益公式（全部钳制到 [0, 1]）：
  - `rain = wetness`
  - `snow = snowAmount`
  - `fog = fogDensity`
  - `wind = clamp01(wind.z / 5)`（`wind.z` 为风速；`ENVIRONMENT_WIND_AUDIO_FULL_SPEED = 5`，speed ≥ 5 时饱和为 1）
  - `clear = clamp01(1 - max(rain, snow, fog))`
  - `night = clamp01((cos(timeOfDay * 2π) + 1) / 2)`（正午 0、午夜 1、6:00/18:00 为 0.5）
  - `masterGain = clamp01(1 - 0.2 * night)`（0.8..1）
- 输入 uniforms 关键数值必须有限，否则 `INVALID_ARGUMENT`。

## 7. 证据等级与未实现范围

**证据等级：纯核心单元测试**（`tests/environment-*.test.ts`：规范化错误矩阵、确定性派生、布局/字节、控制器状态机与订阅、时间线时间推进/暂停/事件调度/上限原子性/静态边界、音频计划公式、静态边界扫描）。不含任何 GPU / 平台 / 浏览器 / 真机 / 渲染验证：

- 未实现环境渲染器、Sky Shader、雨雪雾粒子、材质参数动态更新、RenderGraph/Pass 对 Uniform 块的真实绑定与上传。
- 未做真实 WebGPU UBO 与 WebGL2 uniform block 双后端行为一致性验证（当前只保证同一 96 字节 LE 布局、WGSL 结构与 std140 对齐契约；golden image / 双后端上传测试属后续切片）。
- 未接入 `env/*.env.json` 资源加载与场景引用；未接入音频播放/资源加载（仅纯数据计划）。
- 未做 Profiler 性能实测；“环境变化不每帧遍历物体”由设计保证（`update` 仅标量运算、`timeline.tick` 仅在整数分钟变化或事件触发时调用控制器、渲染层按 `uniformVersion` 变化上传一次）并有静态边界测试支撑，但不是实测性能数据。
- `season` / `day` 目前仅存储与状态透传，不影响派生 uniforms；天气类型只支持四种内置值；无自定义天气扩展/混合天气。
- `EnvironmentTimeline` 的限制：
  - 控制器时间粒度为整数 `hour` / `minute`；时间线内部浮点 `timeOfDay` / `totalMinutes` 不会绕过 schema 推入控制器（默认 `dayDurationMs=120000` 下每游戏分钟约 83.33 ms 阶跃）。需要子分钟级视觉效果时由调用方读取 `timeline.timeOfDay` 或缩短 `dayDurationMs`；
  - 事件只做声明式时间点调度：无自动天气随机/马尔可夫/季节规则，不根据天气自动派生事件，不修改 `season`；`day` / `season` 仍不影响 uniforms；
  - 时间线不自动调用 `controller.update(deltaMs)`，过渡推进仍需调用方每帧驱动控制器；时间线本身不提供 `subscribe`（使用 `tick` 返回的 `events` / `changed` 与控制器订阅）；
  - 不提供 `reset()` / 存档序列化；`once` 记录仅在当前实例内存中；
  - 时间线假定由其管理时间推进：外部直接调用 `controller.setTime` 不会回写内部 `totalMinutes`，后续 tick 的 `setTime`/事件候选预设会覆盖外部时间修改；外部对天气/光照/氛围目标的修改会作为下一 tick 事件局部合并的基线保留，但时间变化本身不会重置它们；外部改变 `controller` 预设的 `season` 会被保留；
  - 单次 `tick` 上限固定为 366 天 / 1000 个事件触发（不可配置），超限整体拒绝且不产生部分状态；
  - 时间累计与事件时刻比较使用 IEEE-754 浮点分钟；将 `dayDurationMs` 设为 24 小时真实毫秒时，分钟边界处可能存在浮点末位误差（测试用二进制精确或整数分钟值验证）；
  - `schedule` getter 返回规范化深冻结副本（默认值已填充、风向单位化），不是原始输入对象引用。
- Studio / 编辑器集成与平台音频适配器接线不在本包范围。
