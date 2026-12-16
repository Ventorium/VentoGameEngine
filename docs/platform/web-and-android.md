# H5 / PC Web / Android WebView 平台约束

> 状态：部分已核验 ｜ 更新日期：2026-12-16
> ⚠️ 标注"待核验 / 待实测"的条目需实测确认。
> 相关决策：[ADR-0007](../adr/0007-unified-renderer-multi-backend.md)、[ADR-0011](../adr/0011-android-native-render-escalation.md)

## 1. WebGPU 支持矩阵（核验日期 2026-12-15）

| 平台 | 状态 | 备注 |
|---|---|---|
| Chrome / Edge（Windows / macOS / ChromeOS） | **默认开启，113+** | 最早最成熟 |
| Chrome / Edge on ARM64（Windows） | 需开启 flag | — |
| **Chrome Android** | **默认开启，121+**（Android 12+，Qualcomm / ARM GPU） | Imagination GPU 需 Android 16 + Chrome 139；Samsung Xclipse 仍待定 |
| **Android WebView** | **121+**（browser-compat-data 推导） | ⚠️ **必须真机实测确认** |
| Chrome Linux | 部分：Intel Gen12+ 自 144；NVIDIA（驱动 535.183.01+，Wayland）自 147；其他需 flag | Linux 必须有 WebGL2 兜底 |
| Safari 26（macOS Tahoe / iOS 26 / iPadOS 26 / visionOS） | **默认开启** | 依赖 OS 版本：iPhone 上所有浏览器都用 WebKit，所以 iOS 上是否可用取决于系统版本能否升到 26 |
| Firefox（Windows） | 默认开启，141+ | — |
| Firefox（macOS） | Apple Silicon 自 145（macOS 26）；全部 macOS 自 147 | Intel Mac 仅 Nightly |
| Firefox（Linux） | 仅 Nightly | — |
| **Firefox Android** | **不支持**（Beta/Nightly 有 pref） | 必须有 WebGL2 兜底 |
| Samsung Internet | 25.0+ | 继承 Chromium，各家自定节奏 |
| **WebGPU Compatibility Mode** | Chrome Android 自 2026-02 起提供 | 映射到 OpenGL ES 3.1，让 compute shader 覆盖多数手机；与 core WebGPU 前向兼容 |

**结论：**

- 桌面端可以假定 WebGPU；**移动端与 Linux 必须有 WebGL2 兜底**。
- **L0 Feature Level 必须能在 WebGL2 上完整运行**（见 [ADR-0007](../adr/0007-unified-renderer-multi-backend.md)）。
- WebGPU 需要 **secure context**（`127.0.0.1` / `localhost` / HTTPS）。

## 2. Browser（H5 / PC Web）

| 能力 | 说明 |
|---|---|
| Canvas | DOM `document.createElement('canvas')` 或 `OffscreenCanvas` |
| **WebGPU** | `navigator.gpu` → `requestAdapter` → `requestDevice` → `context.configure`；失败降级 WebGL2 |
| WebGL2 | `canvas.getContext('webgl2')`；现代浏览器普遍支持 |
| WASM | `WebAssembly.instantiateStreaming(fetch(url), imports)`；需正确 MIME（`application/wasm`） |
| 网络 | `fetch` |
| 文件 | 无直接文件访问；资源走 HTTP |
| 存储 | `localStorage` / `IndexedDB` |
| 音频 | Web Audio API（`AudioContext`）；浏览器自动播放策略要求用户手势后 `resume()` |
| 帧调度 | `requestAnimationFrame`；页面后台时自动暂停 |
| 生命周期 | `visibilitychange` / `pagehide` / `pageshow` |
| 模块格式 | ESM |

约束：

- **自动播放策略**：AudioContext 必须在用户手势后 `resume()`，否则静音。
- **后台节流**：标签页切后台时 rAF 暂停、定时器降频 → 主循环需要最大帧间隔钳制。
- **Safari**：WebGL2 从 Safari 15 起支持；`EXT_color_buffer_float` 支持情况需实测。WebGPU 需 Safari 26 / iOS 26。
- **CORS**：WASM 与资源跨域需正确响应头。
- **WebGPU 需要 secure context**。

### 平台服务（Web）

| 服务 | 状态 |
|---|---|
| account | **无平台能力**，需自建账号体系 + OAuth（引擎只留接口） |
| ads | **无平台广告能力** → Capability `false` 或自接广告 SDK |
| commerce | 需自接支付渠道 |
| update | 无平台机制；刷新即最新，可用 Service Worker 管理缓存版本 |
| remote-assets | 可用（fetch + IndexedDB 缓存） |
| compliance | 需自建（隐私政策同意、适龄提示） |
| social | 需自接分享 SDK |

## 3. Android WebView（第一阶段方案）

**第一阶段：WebView + WebGPU（优先）/ WebGL2（降级），与 Web 端完全同构，不引入任何原生渲染代码。**

Kotlin 负责：应用生命周期、全屏、屏幕方向、原生文件访问、本地缓存、JS Bridge。

| 能力 | 说明 |
|---|---|
| **WebGPU** | WebView 121+ 支持（Android 12+）；⚠️ **必须真机实测确认可用率与最低版本** |
| WebGL2 | 取决于 WebView 版本与设备 GPU；**待实测** |
| WASM | 取决于 Chromium 版本；**待实测** |
| 网络 | `fetch`；可由原生层拦截实现离线包 |
| 文件 | 通过 JS Bridge 访问原生文件系统 |
| 存储 | `localStorage` / `IndexedDB`；WebView 缓存目录 |
| 音频 | Web Audio API；需处理与原生音频焦点冲突 |
| 生命周期 | 由原生层通过 JS Bridge 转发（`onPause` / `onResume`） |
| 帧调度 | `requestAnimationFrame` |
| 更新 | Google Play In-App Updates（`com.google.android.play:app-update:2.1.0`）：`IMMEDIATE` / `FLEXIBLE`；`updatePriority()` 0–5；`clientVersionStalenessDays()`；`onResume` 需检查 `DEVELOPER_TRIGGERED_UPDATE_IN_PROGRESS` 与 `DOWNLOADED` |

约束：

- **WebView 版本碎片化严重**，必须明确最低 WebView 版本要求。
- 低端 Android 设备 GPU 能力差异大 → Quality Controller 必须生效。
- 离线运行：资源可预置在 APK assets 中，通过 WebView 的资源拦截映射为本地 URL。
- JS Bridge 通信有开销，避免高频调用。

### 升级路径（仅在实测证明必要时启用）

见 [ADR-0011](../adr/0011-android-native-render-escalation.md)：

- 触发条件：WebView 路径实测帧时间不达标 + 已排除引擎侧与 WebView 配置因素 + 接受原生工具链成本。
- 方案：JS 侧逻辑 + RenderGraph 构建 → **可序列化命令流（批量字节流）** → Native **wgpu**（Vulkan 优先 → GLES 3.x 降级）；Pass 编排留在 JS 侧（ADR-0015）。
- **架构上现在就必须留的口子**：Renderer API 命令式、可序列化、无回调；命令流中的资源与 RenderTarget 用句柄 / ID 引用。
- **Skia 不作为引擎渲染后端**（定位不匹配 / 体积与轻量冲突 / 官方承认驱动 bug / 不解决真瓶颈）；只可能作为文字与矢量光栅化源，且需单独评估体积。

### 待实测清单

- [ ] **Android WebView WebGPU 真机可用率与最低版本**
- [ ] 目标最低 WebView 版本的 WebGL2 支持率
- [ ] `EXT_color_buffer_float` / 深度纹理 / MSAA / MRT 可用性
- [ ] WASM 加载与内存表现
- [ ] 低端机（2GB RAM）内存压力表现
- [ ] JS Bridge 文件读写性能
- [ ] 音频焦点与后台恢复
- [ ] **WebView 路径的 P95/P99 帧时间基线**（作为是否需要原生后端的判断依据）
- [ ] Play In-App Update 全流程（IMMEDIATE / FLEXIBLE）

## 4. 三端共性约束

- 三端都**没有统一的 GPU 内存查询能力** → 内存统计以估算为主，`source` 字段区分实测与估算（见 [architecture/04](../architecture/04-asset-lifecycle.md)）。
- 三端的屏幕尺寸、DPR、安全区差异大 → `ScreenInfo` 统一抽象，UI 布局必须自适应。
- 三端输入方式不同（鼠标键盘 / 触摸）→ 输入抽象为 Pointer 语义，不暴露设备细节。
- **Web 端没有平台级账号 / 支付 / 广告**，这些能力必须自建或显式声明为不可用（[ADR-0009](../adr/0009-platform-services-layer.md)）。

### WebGL2 验证证据等级（2026-12-15 初版；2026-12-16 limits/stride）

1. **Null 逻辑测试**：只证明命令流 / 状态机契约，不证明真实 GPU 行为；
2. **单测 fake GL**：只证明 WebGL2 后端的调用序列；
3. **本机 headless Chromium WebGL2**：可证明真实浏览器路径可用；GPU 驱动证据仅限使用宿主 GPU 的任务（SwiftShader 只证明软件语义），CI 模拟**不等于真机**；
4. **目标真机 / Android WebView / iOS Safari / 微信小游戏真机**：最终验收。

> 本机 spike 见 [tools/spikes/webgl2-smoke/README.md](../../tools/spikes/webgl2-smoke/README.md)（2026-12-15 实测：Chrome 159 headless，WebGL2 context 可用、naga 生成的 vertex/fragment GLSL 编译链接通过、clear + `readPixels` 精确通过；2026-12-16 增加可复现的 limits / caps / stride JSON 探测）。SwiftShader 只能作为软件语义证据，不能作为性能或驱动证据。

#### WebGL2 已核验硬限制（2026-12-16）

- vertex attribute stride 上限 **255 字节**（引擎要求 4 字节对齐后有效上限 **252**）；`MAX_VERTEX_ATTRIB_STRIDE`（0x82E5）不是 WebGL2 可查询参数，查询会产生 `INVALID_ENUM`。
  - 来源：[Khronos WebGL 2.0 spec §Vertex Attribute Data Stride](https://registry.khronos.org/webgl/specs/latest/2.0/#VERTEX_STRIDE) 及 [WebGL Buffer Offset and Stride Requirements](https://registry.khronos.org/webgl/specs/latest/1.0/#BUFFER_OFFSET_AND_STRIDE)（stride 必须是数据类型大小的倍数）。
  - 本机 Chrome 159 headless（ANGLE Metal 与 SwiftShader）实测：`gl.MAX_VERTEX_ATTRIB_STRIDE === undefined`；`vertexAttribPointer(0, 4, FLOAT, false, stride, 0)` 的 `stride=252` → `NO_ERROR`、`stride=255` → **`INVALID_OPERATION`**（255 虽不超过上限，但不是 4 字节数据类型的倍数）、`stride=256` → `INVALID_VALUE`；`getParameter(0x82E5)` 返回 null 并产生 `INVALID_ENUM`。因此引擎的 4 字节对齐限制与 252 有效上限是必要约束，不是保守取整。

## 5. 最低支持基线（待确认）

| 平台 | 最低版本 | 依据 |
|---|---|---|
| Chrome / Edge（桌面） | 待定（WebGPU 113+；WebGL2 更早） | 需结合 WebGL2 与 L0 要求确定 |
| Chrome Android | 待定 | WebGPU 121+（Android 12+）；WebGL2 更早 |
| Android WebView | **待实测** | WebGPU 121+ 需实测确认 |
| Firefox | 待定 | WebGPU 141+（Win）/ 145+（macOS）；Android 无 WebGPU |
| Safari / iOS Safari | 待定 | WebGL2 15+；WebGPU 需 Safari 26 / iOS 26 |
| 微信小游戏基础库 | ≥ 2.13.0（WASM），建议 ≥ 3.4.9（分包预下载）；WebGPU 需 ≥ 3.17.3 | 官方文档 |
| 抖音小游戏 | 待核验 | — |

## Android WebView 容器与 Platform Adapter 状态（2026-12-16，ADR-0036）

- `@ventogame/platform-android-webview`：注入式 `AndroidWebViewRuntime = { bridge?, page? }` 的 Platform 实现（`type:'android-webview'`）；上屏 Canvas 唯一缓存、WebGPU 优先/WebGL2 按 `preferred` 不自动降级（上层按 ADR-0011 顺序探测；同 Canvas 上下文 kind 互斥）、safeArea/insets 逻辑像素、rAF/生命周期（onBack/exitApp）/JSON 存储/私有目录文件/HTTP/输入/音频能力按注入方法存在性如实声明；86 项 fake/静态测试，**等级 1**，未真机。
- `platforms/android-webview/`：Kotlin 容器骨架（`MainActivity`/`VentoBridge` 13 个 `@JavascriptInterface` 方法、安全 WebView 设置、Manifest 仅 INTERNET 权限/禁用明文、Gradle 声明 AGP 8.7.3/Kotlin 2.0.21/SDK 35/minSdk 26、占位 `index.html`）；**等级 0：本机无 gradle/ANDROID_HOME，未编译、未生成 APK、未运行模拟器/真机**；页面胶水层未实现。真机需核验 WebView WebGPU 可用率、Canvas 降级重建、生命周期/音频/文件桥、性能 P95/P99 基线、`@JavascriptInterface` 异常透传等。

