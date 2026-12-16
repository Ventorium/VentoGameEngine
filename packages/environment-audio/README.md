# `@ventogame/environment-audio`

VentoGame P3 **环境驱动音频导演**：把 `@ventogame/environment` 的环境音频计划同步到 `@ventogame/platform` 的 `AudioPlatform` 流式播放器（`AudioStreamPlayer`）。按环境版本变化更新，不逐帧遍历、不逐帧操作播放器；懒创建播放器、0 增益停止并复用、`dispose()` 显式释放。

- **依赖方向**：只依赖 `@ventogame/core`（`EngineError`）、`@ventogame/environment`（`EnvironmentController` / `deriveEnvironmentAudioPlan`）、`@ventogame/platform`（`AudioPlatform` / `AudioStreamPlayer` 类型与接口）；零第三方依赖。
- **不实现音频后端**：不加载音频文件、不解码、不触碰平台原生音频 API；所有播放都经由 `AudioPlatform` / `AudioStreamPlayer` 接口。无 DOM / Node / 渠道名 / 后端名分支。
- **确定性**：不读系统时钟、不使用定时器或随机数；只响应 `controller.uniformVersion` 变化与显式调用。
- 对应文档：[01-render-target.md](../../docs/architecture/01-render-target.md) §6、[roadmap.md](../../docs/roadmap.md) P3「环境驱动的音频」、[`packages/environment/README.md`](../environment/README.md) §5、[`packages/platform/src/types.ts`](../platform/src/types.ts) §AudioPlatform。

## 文件组织

| 文件 | 职责 |
|---|---|
| `src/types.ts` | 公共类型（选项、层状态、同步结果、错误事件） |
| `src/director.ts` | `EnvironmentAudioDirector`、选项校验、懒创建 / 版本缓存 / 错误隔离 / 订阅与释放 |
| `src/index.ts` | 公共导出 |

## 快速用法

```ts
import { EnvironmentController } from '@ventogame/environment';
import { EnvironmentAudioDirector } from '@ventogame/environment-audio';
import type { AudioPlatform } from '@ventogame/platform';

const controller = new EnvironmentController({ transitionMs: 1000 });
const audio: AudioPlatform = platform.audio; // 需 capabilities.streamPlayback === true

const director = new EnvironmentAudioDirector({
  controller,
  audio,
  sources: {
    clear: 'audio/env/clear.ogg',
    rain: 'audio/env/rain.ogg',
    snow: 'audio/env/snow.ogg',
    fog: 'audio/env/fog.ogg',
    wind: 'audio/env/wind.ogg',
    night: 'audio/env/night.ogg',
  },
  masterGain: 0.8,
  onError: (event) => {
    // event.layer / event.operation / event.error（EngineError）
  },
});

// 每帧由游戏循环推进 controller；版本变化时 controller 同步通知，导演自动同步播放器。
// 不需要每帧调用 director.sync()；无环境变化时导演不做任何事。
controller.setWeather({ type: 'rain', intensity: 0.6 }, { transitionMs: 1000 });
controller.update(16); // 版本变化 -> 订阅回调 -> 仅更新受影响层的 volume（不重建 player）

// 退出场景时显式释放（不依赖 GC）：
director.dispose();
```

手动模式（调用方自行决定何时 `sync()`，版本未变时零操作）：

```ts
const director = new EnvironmentAudioDirector({
  controller,
  audio,
  sources: { rain: 'audio/env/rain.ogg' },
  autoSync: false,
});
const result = director.sync(); // changed: true，创建/更新播放器
director.sync(); // changed: false，复用缓存结果，0 次播放器调用
```

## 1. 导出 API

### 1.1 类型（`src/types.ts`）

- `EnvironmentAudioDirectorOptions`
- `EnvironmentAudioSourceMap = Partial<Record<EnvironmentAudioLayerId, string>>`
- `EnvironmentAudioLayerSource = { layer: EnvironmentAudioLayerId; src: string }`
- `EnvironmentAudioErrorOperation = 'create-player' | 'set-loop' | 'set-volume' | 'play' | 'stop' | 'dispose-player' | 'subscribe' | 'unsubscribe' | 'sync'`
- `EnvironmentAudioErrorEvent = { layer: EnvironmentAudioLayerId | null; operation; error: EngineError }`
- `EnvironmentAudioLayerError`（`layer` 非空的错误事件）
- `EnvironmentAudioLayerState`：`{ id, gain, volume, configured, active, playerCreated, playerState }`
- `EnvironmentAudioSyncResult`：`{ changed, uniformVersion, layers, activeLayers, unconfiguredLayers, createdPlayers, volumeUpdates, playCalls, stopCalls, playErrors, layerErrors }`

### 1.2 常量与类（`src/director.ts`）

- `ENVIRONMENT_AUDIO_LAYER_PRIORITY = ['rain', 'snow', 'fog', 'wind', 'night', 'clear']`：`maxActiveLayers` 截断时的平局优先级。
- `class EnvironmentAudioDirector`
  - `constructor(options: EnvironmentAudioDirectorOptions)`
  - `sync(): EnvironmentAudioSyncResult`
  - `setMasterGain(gain: number): EnvironmentAudioSyncResult`
  - `dispose(): void`
  - 只读 getter：`disposed`、`masterGain`（选项乘数，0..1）、`lastError`（最近错误，`EngineError | null`，不自动清空）、`lastSyncResult`（最近一次 `changed: true` 的快照；未同步或已 dispose 为 `null`）

### 1.3 选项

| 选项 | 规则 | 缺省 |
|---|---|---|
| `controller` | 必须是 `EnvironmentController` 形状（`subscribe` / `uniformVersion` / `uniforms`）；导演不拥有、不推进、不销毁 controller | 必填 |
| `audio` | 必须是 `AudioPlatform` 形状（`capabilities.streamPlayback` 为 boolean、`createStreamPlayer` 为函数） | 必填 |
| `sources` | `Partial<Record<EnvironmentAudioLayerId, string>>`；键必须是 `clear/night/rain/snow/fog/wind` 之一；值为非空且非纯空白字符串；值为 `undefined` 视为未配置；与 `layers` 互斥 | 全部未配置 |
| `layers` | `readonly { layer, src }[]`；层合法、src 非空、不允许重复层；与 `sources` 互斥 | 无 |
| `maxActiveLayers` | 可选整数 ≥ 1；应用层同时活动层上限（见 §4） | `6`（不额外限制） |
| `masterGain` | 有限数 `[0, 1]`，不静默 clamp | `1` |
| `autoSync` | boolean；`true` 构造即同步并订阅，`false` 纯手动 | `true` |
| `createPlayer` | `() => AudioStreamPlayer`；省略时用 `audio.createStreamPlayer()` | 默认工厂 |
| `onError` | `(event: EnvironmentAudioErrorEvent) => void`；回调抛错被隔离 | 无 |

校验失败一律 `EngineError('INVALID_ARGUMENT')`，带 `details.path` 与 `hint`（例如 `sources.rain`、`layers[0].layer`、`masterGain`、`maxActiveLayers`）。

### 1.4 能力检查

构造时若 `audio.capabilities.streamPlayback === false`，**立即抛** `EngineError('CAPABILITY_UNAVAILABLE')`（带 `details.capability = 'audio.streamPlayback'` 与 `hint`），不创建播放器、不静默 no-op、不伪造播放器；即使 `sources` 为空或当前环境没有活动层也一样。`HeadlessAudioPlatform` 即会触发此错误。

`AudioPlatform.maxConcurrentVoices` 是**缓冲 voice 预算**；流式播放器独立于该预算。导演**不读取、不比较** `maxConcurrentVoices`：`streamPlayback === true` 且 `maxConcurrentVoices === 0` 时仍可正常工作。

## 2. 同步语义

### 2.1 版本缓存（不逐帧操作）

- `sync()` 读取 `controller.uniformVersion` 并维护 `lastSyncedVersion`。
- 版本未变且上次同步成功：返回缓存的未变化结果（`changed: false`，全部计数字段为 `0`，`layers`/`activeLayers`/`unconfiguredLayers`/`playErrors`/`layerErrors` 与上次实际同步相同），**不调用任何播放器方法、不重建状态、复用同一冻结对象**。
- 版本变化、首次同步或 `setMasterGain()` 真正改变乘数时：调用 `deriveEnvironmentAudioPlan(controller.uniforms)` 计算计划并同步。
- 层固定 6 个，复杂度 O(层数)；不遍历场景物体；不做任何每帧无条件工作。

### 2.2 音源与懒创建

- 只为**配置了非空 src** 的层创建播放器；未配置 src 的层永远不创建播放器、不播放、不伪造。
- 只有计划增益 **严格 > 0** 且位于活动层上限内的已配置层才需要播放；**增益 === 0 的静音层不创建播放器**（避免无谓资源与声音）。没有额外活动阈值，不隐藏微小增益。
- 播放器在首次需要播放时由 `createPlayer()` / `audio.createStreamPlayer()` **懒创建**；创建时依次调用：
  1. `setLoop(true)`
  2. `setVolume(volume)`
  3. `play(src)`
- 当前环境版本不需要某层（增益 0 或被 `maxActiveLayers` 截断）时，不创建播放器。
- `unconfiguredLayers` 列出**计划增益 > 0 但未配置 src** 的层（固定顺序）；这不算错误，也不创建播放器。配置了 src 但增益为 0 的层不在其中。

### 2.3 音量和增益公式

- 最终音量 = `plan.masterGain * layer.gain * masterGain`（`plan.masterGain` 来自 `deriveEnvironmentAudioPlan`，选项/运行时 `masterGain` 默认 1）。
- 三个因子都在 `[0, 1]`，乘积合法有限且在 `[0, 1]`；输入越界在构造 / `setMasterGain` 时以 `INVALID_ARGUMENT` 拒绝，不静默 clamp。
- 层状态中的 `volume` 始终是该层有效目标音量（即使未配置或未活动）；`gain` 为计划增益。

### 2.4 播放器状态转换

对每个已配置层（按 `ENVIRONMENT_AUDIO_LAYER_ORDER` 顺序处理）：

| 目标状态 | 当前播放器 | 操作 |
|---|---|---|
| 需播放（增益 > 0、已配置、在上限内） | 不存在 | 创建播放器（`createdPlayers++`）→ `setLoop(true)` → `setVolume(volume)` → `play(src)` |
| 需播放 | `playing` | 仅当 `volume` 与上次成功设置的音量不同才 `setVolume(volume)`；同值则**不调用任何方法**；不重复 `play`、不重建播放器、不打断播放 |
| 需播放 | `idle` / `stopped` / `paused` | `setLoop(true)`（若尚未成功应用）→ `setVolume(volume)` → `play(src)` 重新开始（接口无 resume；`paused` 会从头播放）；保留原播放器复用，不重建 |
| 不需播放（增益 === 0 或被上限截断） | `playing` / `paused` | 调用一次 `stop()`；**保留播放器**供后续复用，直到 `dispose()` 才释放 |
| 不需播放 | `idle` / `stopped` | 不调用方法（不无谓 `stop()`） |
| 任意 | 不存在且未配置 src | 跳过 |

- 导演自行记录每层已应用的音量与循环标志（`AudioStreamPlayer` 不暴露当前 src/volume）；每层 src 在构造时固定，运行期不修改。
- 停止后再次需要播放时仍先 `setVolume(volume)` 再 `play(src)`，不依赖平台保留旧音量。
- `sync()` 不会调用 `controller.update()`，也不拥有 controller。

### 2.5 `play()` 后的异步错误（autoplay 拒绝等）

- `play()` 之后检查 `player.lastError`：若非 `null`，记录到同步结果的 `playErrors[layer] = message`，同时更新导演 `lastError` 并触发 `onError`（`operation: 'play'`），**不抛出同步错误**。
- 已处于 `playing` 的层在版本变化同步时也会检查 `player.lastError`。
- 平台异步失败把状态回退（如 `idle`）后，**下一次版本变化同步**会看到状态非 `playing`，重新 `setVolume` + `play(src)` 重试；版本未变的 `sync()` 不调用播放器、不重试（避免忙循环）。
- `playErrors` 是本次实际同步中观察到的错误映射；缓存未变化结果沿用同一快照。

### 2.6 错误策略

| 错误来源 | 策略 |
|---|---|
| 选项非法 / `sources` 未知层 / 空 src / `masterGain` 越界 / 非法 `autoSync` 等 | 构造或 `setMasterGain` 抛 `EngineError('INVALID_ARGUMENT')`（带 `details.path` 与 `hint`），不改变已有状态（构造不留下已创建播放器） |
| `streamPlayback === false` | 构造立即抛 `EngineError('CAPABILITY_UNAVAILABLE')`（带 hint），不创建播放器 |
| `createStreamPlayer()` / 自定义 `createPlayer()` 同步抛错（含 `CAPABILITY_UNAVAILABLE`） | **原样传播**出 `sync()` / 构造 / `setMasterGain()`；记录到导演 `lastError` 并触发 `onError`（`operation: 'create-player'`）；失败前已创建的播放器在构造失败时全部清理；同步失败不推进缓存，下一次 `sync()` 可重试 |
| 层内 `setLoop` / `setVolume` / `play` / `stop` 同步抛错 | **捕获并记录**到结果 `layerErrors`（含层、操作、归一化 `EngineError`），更新 `lastError`、触发 `onError`；该层本次后续操作中止（如 `setVolume` 失败不 `play`），**继续处理其他层**，不抛出 |
| `play()` 后 `player.lastError !== null` | 记录 `playErrors` + `lastError` + `onError('play')`，不抛出（见 §2.5） |
| `onError` 回调自身抛错 | 捕获隔离，不影响同步、其他层或 controller 订阅 |
| `dispose()` 时某播放器 `dispose()` 抛错 | 捕获记录（无同步结果返回；更新导演 `lastError`、触发 `onError`，`operation: 'dispose-player'`），继续释放其余播放器，不抛出 |
| 自动同步订阅回调内同步失败（如播放器工厂抛错） | 回调内部 try/catch，记录 `lastError` + `onError`（`operation: 'sync'`，`layer: null`），**不向 controller 抛出**，不破坏其他订阅者或 controller；下次版本变化/手动 `sync()` 可重试 |

- `layerErrors` 只记录同步抛出的层错误；`playErrors` 记录 `player.lastError`。
- 错误只影响相关层；一个层失败不阻止其他层创建/更新/停止。

## 3. 自动同步与生命周期

- `autoSync: true`（默认）：
  - 构造时立即执行一次 `sync()`（当前环境立即生效；按 §2 规则懒创建有增益层的播放器；若初始环境没有任何已配置增益层，不创建任何播放器）。
  - 随后 `controller.subscribe(...)`；controller 仅在 uniforms/version 实际变化时通知，因此过渡期间每次版本变化同步一次音量，空闲帧无通知、导演无动作。
  - 构造初始同步或订阅失败时，清理已创建播放器（逐个 `dispose()`，隔离清理错误）并重新抛出原错误，不留下悬挂订阅。
- `autoSync: false`：构造不创建播放器、不订阅；仅显式 `sync()`（可每帧调用，版本未变时零操作）或 `setMasterGain()` 驱动。
- `setMasterGain(gain)`：校验有限 `[0, 1]`；值变化时更新乘数并强制重新同步（即使 `uniformVersion` 未变，`changed: true`）；值未变时按普通 `sync()`（版本未变则返回缓存未变化结果）；dispose 后抛 `INVALID_STATE`。
- `dispose()`：
  - 幂等；标记已释放、调用取消订阅、对每个已创建播放器调用一次 `dispose()`（错误隔离并继续），清空结果缓存。
  - 不销毁 controller、不调用 `controller.dispose()`；controller 仍可继续 `update` / 变更，其他订阅者不受影响。
  - dispose 后 `sync()` / `setMasterGain()` 抛 `EngineError('INVALID_STATE')`（带 hint）；`dispose()` 再次调用无害。

## 4. `maxActiveLayers` 语义（应用层策略，非平台硬上限）

- 可选整数 ≥ 1，默认 6（即不额外限制，因为环境音频固定只有 6 层）。
- 候选层 = 已配置 src 且计划增益 > 0 的层。若候选数超过上限：先按**计划增益降序**，增益完全相等时按 `ENVIRONMENT_AUDIO_LAYER_PRIORITY`（`rain, snow, fog, wind, night, clear`）打破平局，取前 `maxActiveLayers` 个作为活动层。
- 未被选中的候选层不创建播放器；若之前已创建且处于 `playing` / `paused`，本次同步停止它（保留播放器复用）。
- 这不是平台限制：导演不读取 `AudioPlatform.maxConcurrentVoices`（流式播放器不占缓冲 voice 预算）；不做抢占、淡出或额外 voice 限流。
- 该上限改变了哪些层会播放，**不修改**计划增益与层状态中的 `gain` / `volume`（例如被截断层仍显示真实 `gain`/`volume`，但 `active: false`）。

## 5. 结果快照

`EnvironmentAudioSyncResult` 与其中 `layers` 均冻结、确定性，`layers` 固定按 `ENVIRONMENT_AUDIO_LAYER_ORDER = ['clear', 'night', 'rain', 'snow', 'fog', 'wind']` 排列：

- `changed`：本次是否实际执行同步（版本变化 / 首次 / `masterGain` 改变）。
- `uniformVersion`：本次对应的 `controller.uniformVersion`。
- `layers[]`：`{ id, gain, volume, configured, active, playerCreated, playerState }`；`active = playerState === 'playing'`；未创建播放器时 `playerState = null`。
- `activeLayers`：同步结束时 `playing` 的层（固定顺序）。
- `unconfiguredLayers`：计划增益 > 0 但未配置 src 的层（固定顺序）。
- `createdPlayers` / `volumeUpdates` / `playCalls` / `stopCalls`：本次同步的调用计数（`createdPlayers` 为成功创建数；`volumeUpdates`/`playCalls`/`stopCalls` 为尝试调用次数，含抛错尝试）；版本未变的缓存结果全部为 0。
- `playErrors`：层 -> `player.lastError.message`。
- `layerErrors`：本次同步捕获的层同步抛错事件数组。

## 6. 证据等级与未实现范围

**证据等级：fake `AudioPlatform` 单元测试等级 1**（`tests/environment-audio-director.test.ts` + `tests/environment-audio-boundary-static.test.ts`；使用记录调用/状态转换/错误注入的 fake `AudioStreamPlayer`）。**不是真机发声验证**，也不声称任何真实音频已播放/可听：

- 未接入真实音频文件 / 资源加载 / 解码 / 缓存；`src` 完全由调用方提供，导演不解析也不获取资源。
- 未在浏览器或移动端真机验证流式播放、autoplay 策略、后台/前台切换、音频焦点或与 `BrowserPlatform` 的端到端集成；同步返回后才落地的异步 autoplay 失败不会在本次同步内轮询：后续版本变化同步会看到状态非 `playing` 并尝试 `setVolume` + `play(src)` 重试，若重试后 `lastError` 仍非空则记录到该次结果的 `playErrors` 与 `onError`；调用方也可自行检查播放器状态（版本未变时导演不重试，避免忙循环）。
- 未实现连续 crossfade / 音量斜坡（每次环境版本变化直接 `setVolume` 目标音量，过渡平滑性由 `EnvironmentController` 的插值版本序列提供）。
- 未实现 `pause()` / `resume()` 恢复语义（`paused`/`stopped` 层重新播放时调用 `play(src)` 从头开始）；不支持运行期更换某层 `src`；外部擅自 `dispose()` 已交给导演的播放器属于误用，导演会在后续操作捕获 `INVALID_STATE` 并记录。
- 不管理平台 voice 预算、优先级抢占或缓冲音效；`maxActiveLayers` 仅为可选的应用层同时活动层上限（非平台硬上限）。
- 未提供真实性能实测数据；“版本未变零操作、不逐帧遍历”由版本缓存设计、固定 6 层循环与 fake 调用计数测试支撑，不等同于真机 Profiler 数据。
- 导演不拥有 controller：不推进时间、不调用 `controller.update()`、不调用 `controller.dispose()`；环境音频资源加载、场景接线与 Demo 集成属于后续切片。
