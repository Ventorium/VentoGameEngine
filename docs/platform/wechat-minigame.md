# 微信小游戏平台约束

> 状态：已核验（官方文档） ｜ 核验日期：2026-12-15（WebGPU / 广告 / 更新 / 合规为本次新增核验）
> 来源：https://developers.weixin.qq.com/minigame/dev/guide/
> ⚠️ 平台能力会变化。实现前请复核，**真机验证不可替代**。

## 1. 运行时

| 事实 | 约束 |
|---|---|
| iOS = JavaScriptCore，Android = V8 | **无 BOM / DOM**，无全局 `document` / `window` |
| 基础库提供 `wx.*` API 及 `setTimeout` / `setInterval` / `requestAnimationFrame` 等常用 JS 方法 | 帧调度仍需抽象（`FramePlatform`） |
| `weapp-adapter` **不是基础库的一部分**，是第三方库，模拟远不完整 | **不依赖它**，自写 Adapter |

## 2. Canvas

| 事实 | 约束 |
|---|---|
| `wx.createCanvas()` **首次调用创建上屏画布，之后调用创建的都是离屏画布** | 上屏 Canvas 必须由 Adapter 创建一次并缓存；离屏 Canvas 2D 用于光栅化 |
| `Canvas.getContext(contextType)` 支持 `2d` / `webgl` / `webgl2` / **`webgpu`** | 后端选择见 §3 |
| `Canvas.createImage()` 在 2D 和 WebGL Canvas 下可用，但**不支持混用** 2D 和 WebGL 的方法 | 图片创建归属明确的上下文类型 |
| `Canvas.createImageData()` **仅支持 2D Canvas** | 像素操作只在 Canvas 2D 上做 |
| `Canvas.requestAnimationFrame` / `cancelAnimationFrame` 是 Canvas 实例方法 | 走 `FramePlatform` 抽象 |
| `Canvas.toDataURL(type, encoderOptions)` 可用 | 屏幕目标截图走这里 |
| Canvas 对象基础库 2.7.0 起支持 | 低版本需兼容处理 |

> **离屏渲染一律走 `TextureRenderTarget`（FBO / GPUTexture），不使用离屏 Canvas 承载渲染中间结果。** 见 [architecture/01-render-target.md](../architecture/01-render-target.md)。

## 3. WebGPU（本次新增核验）

来源：https://developers.weixin.qq.com/minigame/dev/guide/performance/WebGPU.html

| 事实 | 约束 |
|---|---|
| 通过 `wx.getGPU()` 获取 GPU 对象（等价 `navigator.gpu`），不支持时返回 `undefined` | 探测后降级 WebGL2 |
| 要求：微信 **≥ 8.0.79**、基础库 **≥ 3.17.3**、Android **≥ 10.0** | 版本探测 + 降级 |
| **目前仅支持 Android**，iOS 与鸿蒙"建设中" | iOS 走 WebGL2；不要把 WebGPU 当作全平台能力 |
| 官方提示"建议游戏充分验证后再进行发布" | **第一阶段默认 WebGL2，WebGPU 作为实验开关** |
| 着色语言**仅支持 WGSL**，不支持 SPIR-V / GLSL | 与 [ADR-0008](../adr/0008-wgsl-single-source.md) 的 WGSL 单一来源一致 |
| **不支持 MRT**：只有 `colorAttachments[0]` 生效 | Capability `mrt = 1`；延迟管线必须降级 |
| 不支持 `createRenderPipelineAsync` / `createComputePipelineAsync` | 管线编译同步进行，注意首帧卡顿 |
| 不支持 `importExternalTexture` / `timestampWrites` | GPU 计时不可用（用 CPU 侧计时近似） |
| **只支持单个 device** | 不做多 device 设计 |
| `requiredFeatures` / `requiredLimits` **当前无效** | 不能靠它申请能力，只能读 `adapter.features` / `adapter.limits` |
| `popErrorScope` **恒返回 `null`** | 错误监控只能用 `device.addEventListener('uncapturederror')`（注册有性能开销，建议仅调试期） |
| device 必须先 `context.configure({ device })` 才能使用，**在此之前不得创建资源** | 初始化顺序固定 |
| 同一 Canvas 上 `getContext('webgpu')` 与 `getContext('webgl')` **不能共存**（同时用会返回 null） | 后端降级必须**重建上下文 + 重建全部 GPU 资源** |
| 官方性能收益：帧耗时降低 **5%–20%**（视游戏复杂度） | 收益有限，**不要作为立项理由**；LayaAir 公开数据称复杂场景可达 1.5×（第三方，非官方） |
| Error 对象不支持 `instanceof` | 错误处理用 `error.name` 判断，不用类型判断 |
| **官方 Q&A 明确**：WebGPU 主要降低 **CPU 侧渲染提交开销**，**不保证所有场景都优于 WebGL** | 收益与用法强相关，见下方"何时不要用 WebGPU" |
| 官方排查建议：复用 Pipeline / BindGroup，避免每帧重复创建；**发布时关闭 `uncapturederror`** | 资源复用是 WebGPU 后端的基本要求；错误回调仅调试期注册 |
| **C++ 项目可使用官方 wxWebGPU C++ SDK，在 WASM 内直接编码渲染指令，官方称性能优于 JS 调用** | 这是一条"渲染指令下沉到 WASM"的可选路径，**不是第一阶段方案**；若将来考虑，须先有性能证据（AGENTS.md 红线第 7 条） |

**何时不要用 WebGPU（官方原话归纳）：**

- **GPU Bound 时收益有限**——CPU 侧优化解决不了 GPU 负载，应先排查分辨率、Overdraw、Shader 复杂度、后处理。
- **中低端设备收益不明显**，越高端的设备表现越好。
- 用法不当时可能**更慢**（每帧创建资源、注册错误回调）。
- 渲染异常时，官方建议"先在浏览器环境验证渲染表现是否正常"，浏览器正常而小游戏异常再联系官方。

> 结论：WebGPU 是**可选加速路径**，不是基线。Feature Level 必须由 Capability 集合推导（[ADR-0007](../adr/0007-unified-renderer-multi-backend.md)），第一阶段以 WebGL2 为默认后端。

## 4. WASM（WXWebAssembly）

| 事实 | 约束 |
|---|---|
| 基础库 **≥ 2.13.0** 全局可用 `WXWebAssembly` | 版本探测 + 回退 TS 实现 |
| `WXWebAssembly.instantiate(path, imports)` 与标准类似，**第一个参数只接受字符串类型的代码包路径**（支持 `.wasm` 和 `.wasm.br`） | **禁止运行时从字节码编译**；模块必须预编译为包内文件 |
| 社区反馈确认**不支持 `compile` / `validate`** | 加载器不依赖这两个 API |
| 支持 `Memory` / `Table` / `Global` export，但 **iOS 平台暂不支持 Global** | **禁止导出 `WebAssembly.Global`**（[ADR-0003](../adr/0003-rust-wasm-handwritten-c-abi.md)） |
| 基础库 ≥ 2.14.0 支持 `.wasm.br`（brotli） | 产物同时产出 `.wasm` 与 `.wasm.br` |
| 基础库 ≥ 2.15.0 支持在 Worker 内使用 | Worker 内 `.wasm` **必须放在 worker 目录外**（worker 目录只打包 `.js`） |
| 小游戏插件从基础库 ≥ 2.18.1 支持 | — |
| 微信 8.0.25 起支持 SIMD | **不默认依赖 SIMD** |
| 官方建议的体积超标方案：拆分为多个 wasm + 分包加载；或 brotli 压缩 | 纳入构建策略 |

> **对渲染后端选型的影响**：WASM 只支持 `instantiate(path)`，因此**任何依赖 wasm-bindgen 的方案（例如把 wgpu 编译进 WASM）在小游戏的 WebGL2 路径上都不可行**。渲染后端必须直接构建在平台自身的 JS 图形 API 上（WebGPU / WebGL2）。

## 5. 包体与分包

| 限制 | 数值 |
|---|---|
| 主包 | **≤ 4MB** |
| 单个普通分包 | 不限制 |
| 单个独立分包 | ≤ 4MB |
| 主包 + 所有分包 | **≤ 30MB** |

| 事实 | 约束 |
|---|---|
| `game.json` 的 `subpackages`（或 `subPackages`）声明分包结构，`root` 可指向目录或单个 JS 文件 | 分包配置由 `game-builder` 从项目 `bundles/` 生成 |
| 未配置在 `subpackages` 中的目录/js 会被打进主包 | 主包只放启动代码与首屏轻资源 |
| `wx.loadSubpackage({name, success, fail})` 下载**并执行**；返回 `LoadSubpackageTask`，可 `onProgressUpdate` | 运行时按需加载 |
| `wx.preDownloadSubpackage`（基础库 **≥ 3.4.9**）**只下载不执行**，之后仍需 `loadSubpackage` | 预加载与执行分离 |
| 基础库 < 2.1.0 无 `loadSubpackage`，需 `require('stage1/game.js')` 触发 | 目标基础库下限需明确 |
| 开放数据域目录（`openDataContext`）**不可设为分包或置于分包下** | 关系链功能要单独规划目录 |
| `parallelPreloadSubpackages` 支持并行下载 | 启动优化可考虑 |
| **Worker 代码可打包为一个分包**（基础库 **≥ 2.27.3**，需较新的开发者工具） | Worker 不占首包体积；配合 [ADR-0006](../adr/0006-headless-logic-simulation.md) 的后台计算需求 |
| 独立分包**不能依赖主包和其他分包**的内容（js 与资源文件都不行） | 独立分包只用于真正自包含的入口 |
| 微信客户端 < 7.0.13 不支持独立分包，默认用主包启动 | 独立分包是可选优化，不是必需 |

> 4MB / 30MB 的限制决定了**大量资源必须远程化 + 按需加载**（见 [architecture/08-platform-services.md](../architecture/08-platform-services.md) §3.5）。

## 6. 文件系统

| 事实 | 约束 |
|---|---|
| 代码包文件**只读**，运行后无法修改或删除 | 资源更新只能靠重新发布或下载到本地 |
| 代码包路径**从项目根目录写起，不支持相对路径**（`/a/b/c`、`a/b/c` 合法，`./a/b/c` 不合法） | 路径规范化在适配层统一处理 |
| 本地用户文件目录 `wx.env.USER_DATA_PATH`，完全自由读写 | 存档与缓存写这里 |
| 本地缓存 + 本地用户文件合计 **≤ 200MB**（满足条件可申请提升至 1G） | Storage Budget 独立管理 |
| 本地临时文件仅当前生命周期有效，重启后不保证可用 | **不可持久化临时文件路径**；需 `saveFile` / `copyFile` 转存 |
| 路径协议：iOS/Android 为 `wxfile://`，开发者工具为 `http://` | **禁止硬编码完整路径**，用 `userDataPath` 拼接 |

## 7. 音频

两套 API，能力与代价不同：

| API | 特点 | 适用 |
|---|---|---|
| `InnerAudioContext`（`wx.createInnerAudioContext`） | 简便、支持流式播放，**性能较低** | BGM / 大音频 |
| `WebAudioContext`（`wx.createWebAudioContext`，或 `useWebAudioImplement: true`） | 性能好、能力丰富，**占用内存较大** | 短音效、频繁播放 |

约束：

- **Android 最多同时播放 10 个音频**，超出部分有损处理（开发者不感知）→ 引擎侧 voice 池 + 优先级抢占。
- **iOS 高性能模式不支持 `useWebAudioImplement`** → 探测后降级（适配器构造期探测 `createWebAudioContext()`，抛错/缺方法时能力降级为不可用）。
- **iOS 长音频不支持设置 `playbackRate`**。
- 最佳实践：相同音效**复用实例**；不再使用的实例调用 `destroy()` 释放。
- WebAudio 在 iOS 高性能模式的特殊情况：
  - iOS 系统 17.5 以上，小游戏退后台后**无法恢复音频播放，需销毁后重新创建**。
  - 旧版微信客户端基础库 ≥ 2.25.3，`createWebAudioContext` 之后需**主动调用一次 `resume()`**。
- `wx.onAudioInterruptionEnd`（如电话打断结束）需恢复播放。
- 音频格式在 iOS / Android 支持有差异 → 导入时按平台校验。

## 8. iOS 高性能 / 高性能+ 模式

| 事实 | 约束 |
|---|---|
| 高性能模式需在 MP 后台开通；`game.json` 的 `iOSHighPerformance: true` | 需申请 |
| 高性能+ 需先开通高性能模式，再配 `iOSHighPerformance+: true` | 需申请 |
| 高性能+ 要求微信 **≥ 8.0.45**、iOS **≥ 14**；低版本降级为高性能模式 | — |
| 高性能+ 把渲染挪回微信进程：GPU 使用率**降低约 30%**、进程内存**降低 100~150MB**、**WebGL2 iOS 全版本支持** | iOS 侧 WebGL2 覆盖依赖此模式 |
| 普通高性能模式下 **iOS 15 才开始支持 WebGL2** | iOS 14 及以下在普通高性能模式下无 WebGL2 |
| iOS 14 下低版本客户端有点击卡顿问题，平台限定 iOS 14 从 **8.0.49** 起才支持高性能+ | — |
| 高性能+ 模式下 `texImage2D` 的 `internalformat` / `format` 对 RGB 支持有 bug，**建议统一使用 RGBA**，否则首屏花屏 | 写入 Texture 上传层 |
| 官方说明：对 Unity 快适配 / Cocos / LayaAir 适配较好，**其他引擎建议充分验证后发布** | 自研引擎必须真机充分验证 |
| 运行时可用 `GameGlobal.isIOSHighPerformanceModePlus` 判断（安卓无此属性） | 用于针对性适配 |

> **iOS 侧目前没有 WebGPU**（官方称"建设中"），所以 iOS 只能走 WebGL2。L0 Feature Level 必须能在 WebGL2 上完整运行（[ADR-0007](../adr/0007-unified-renderer-multi-backend.md)）。

## 9. 平台服务（本次新增核验）

### 9.1 广告

> 以下事实于 2026-12-16 按本地官方文档镜像 `docs/vendor/wechat-minigame/`（`_manifest.json` 抓取时间 2026-12-15T03:15:18.570Z）复核；**镜像会过期，接入/真机验证前必须回官方站点复核**。此前版本中插屏参数/实例语义、启动拦截错误码等记录与镜像不一致，已据镜像更正（详见 `packages/channel-wechat/README.md`）。

| 事实 | 约束 | 来源（镜像路径） |
|---|---|---|
| `wx.createRewardedVideoAd({ adUnitId, multiton? })` | **小游戏端为全局单例**；创建后自动拉取，关闭后拉取下一条；基础库 3.7.7+ 拉取失败 1004 时默认生成兜底分享页（`onLoad` 带 `useFallbackSharePage:true`，`onError` 不触发；可用 `multiton`/配置关闭） | `minigame/dev/api/ad/wx.createRewardedVideoAd.md`、`dev/guide/open-ability/ad/rewarded-video-ad.md` |
| `RewardedVideoAd.onClose(res)` 的 `res.isEnded` | **是否完整观看**——奖励发放以此为准；缺失/非 true 保守不发奖；`onError` 错误码 1004 = 无合适广告（正常情况，需兼容） | `minigame/dev/api/ad/RewardedVideoAd.onClose.md`、`RewardedVideoAd.onError.md` |
| `RewardedVideoAd.setServerSideVerificationData`（基础库 3.10.3+） | 仅向开发者服务端**透传**自定义字段；客户端仍只有 `onClose`/`isEnded`，**无客户端可验证回执**，`serverVerifiedReward` 仍为不可用 | `minigame/dev/api/ad/RewardedVideoAd.setServerSideVerificationData.md` |
| `wx.createInterstitialAd({ adUnitId })` | 仅 `adUnitId` 参数；**每次调用返回全新实例**（镜像未见 `isRewarded`/`rewardLabel`/`rewardAmount`，亦未见"普通/激励插屏两个独立单例"表述） | `minigame/dev/api/ad/wx.createInterstitialAd.md` |
| `InterstitialAd.show()` 错误码 | **2001** 启动一定时间内不允许展示插屏；2002 距上次广告间隔不足；2003 正在播放其他广告；2004 渲染失败；2005 调用异常；`onError` 1004 为无合适广告（不是启动拦截） | `minigame/dev/api/ad/InterstitialAd.show.md`、`InterstitialAd.onError.md` |
| `wx.createBannerAd({ adUnitId, style })` | **每次调用返回新实例**；按设定宽度等比缩放，实际尺寸由 `onResize` 给出；**基础库 3.5.5+ 接口停止维护，官方建议改用 `wx.createCustomAd`** | `minigame/dev/api/ad/wx.createBannerAd.md`、`BannerAd.onResize.md` |
| 广告为原生组件，层级高于 Canvas，覆盖在整个小游戏 Canvas 之上 | **播放期间 JS 逻辑与渲染被暂停**，用户不能操作小游戏 | `minigame/dev/guide/open-ability/ad/rewarded-video-ad.md` 等 |
| 每个用户每天可观看激励视频的次数有限 | 展示前先判断是否拉取成功；必须注册 `onError` | `minigame/dev/guide/open-ability/ad/rewarded-video-ad.md` |

> 完整限制（每日次数、层级、尺寸、完整错误码表）**仍待逐项核验**；当前 `@ventogame/channel-wechat` 错误码映射以镜像为准，真机验证前需复核。广告点位必须数据化声明，见 [architecture/08-platform-services.md](../architecture/08-platform-services.md) §3.2；`services/ads.json` Schema 见 `specs/ads.schema.json`。
### 9.2 登录与账号

| 事实 | 约束 |
|---|---|
| `wx.login()` 返回临时 `code` | **code 换 session 必须在服务端完成**，客户端不持有长期凭证 |
| 关系链数据（好友、排行榜）必须在**开放数据域**（`openDataContext`）中处理 | 主域读不到；开放数据域目录不可设为分包或置于分包下 |
| 开放数据域产物通过 `sharedCanvas` 合成 | 属于**平台原生画布叠加层**，不走引擎 RenderGraph |

### 9.3 更新

| 事实 | 约束 |
|---|---|
| 后台发布新版本后**无法立刻影响所有用户**，最差 24h 内下发 | 迭代节奏按版本审核规划 |
| 冷启动时**异步下载新版本，同时用本地旧包启动** | 新版本下次冷启动才生效 |
| `wx.getUpdateManager()`：`onCheckForUpdate` / `onUpdateReady` / `onUpdateFailed` / `applyUpdate()` | 强制更新需 `applyUpdate()` 重启 |
| 开发者工具可"模拟更新"调试，**真机无法调试**；开发版/体验版无版本概念 | 更新流程必须靠 CI 与灰度验证 |
| **不存在代码热更** | 代码变更走版本审核；资源增量靠远程资源包 |

### 9.4 合规（实名 / 防沉迷 / 适龄）

| 事实 | 约束 |
|---|---|
| 小游戏已全面接入腾讯健康系统，平台**统一实现**实名认证与防沉迷 | **开发者无需接入**；引擎只做展示与状态透传 |
| 未实名用户无法进入游戏 | — |
| 未成年人限制：每日 **22:00–次日 8:00** 不可用；法定节假日 ≤ **3h/日**，其他时间 ≤ **1.5h/日** | 判定权威在平台，**禁止客户端自行判定** |
| 付费限额：< 8 岁不可付费；8–16 岁单次 ≤ 50 元 / 月 ≤ 200 元；16–18 岁单次 ≤ 100 元 / 月 ≤ 400 元 | 同上 |
| 开通虚拟支付需接入中宣部实名认证系统（渠道绑定 + 信息同步，**平台配置，无需接口开发**） | 支付相关项目需提前走流程 |
| 不开通虚拟支付时，平台已统一协助接入中宣部实名系统 | — |

## 10. game.json 关键字段

| 字段 | 说明 |
|---|---|
| `deviceOrientation` | `portrait` / `landscape` / `landscapeLeft` / `landscapeRight` |
| `desktopDeviceOrientation` | Windows/Mac 端朝向 |
| `showStatusBar` | 是否显示状态栏 |
| `networkTimeout` | `request` / `connectSocket` / `uploadFile` / `downloadFile` 超时 |
| `workers` | Worker 代码目录 |
| `subpackages` | 分包结构 |
| `parallelPreloadSubpackages` | 并行下载 |
| `resizable` | 大屏支持（PC 拖动窗口、iPad 旋转） |
| `displayMode` | `mobile`(736x414) / `pad`(1024x768) / `desktop`(1024x768，可等比拉伸) |
| `openDataContext` | 开放数据域目录 |
| `iOSHighPerformance` / `iOSHighPerformance+` | iOS 高性能模式 |
| `plugins` | 小游戏插件 |
| `lockStepOptions` | 帧同步 |
| `permission` | 接口权限声明 |

## 11. 项目结构

```text
├── game.js                    游戏主入口
├── game.json                  运行时配置
├── project.config.json        项目配置
└── project.private.config.json
```

若 `project.config.json` 配了 `miniprogramRoot`，`game.js` / `game.json` 可与它不同级。

## 12. 待真机验证清单

- [ ] WebGL2 上下文创建成功率（Android / iOS，含高性能+ 模式）
- [ ] **WebGPU 可用率与限制实测**（Android，微信 ≥ 8.0.79 / 基础库 ≥ 3.17.3）：MRT 缺失、异步管线编译不可用、`popErrorScope` 恒 null、`uncapturederror` 行为
- [ ] **WebGPU → WebGL2 降级路径**（重建上下文 + 重建 GPU 资源）
- [ ] `WXWebAssembly.instantiate(path)` 加载 Rust 产物（Android V8 / iOS JavaScriptCore）
- [ ] `.wasm.br` 加载与体积收益
- [ ] 无 Global export 的确认
- [ ] WASM 线性内存增长在小游戏内存限制下的表现
- [ ] 上屏 Canvas 唯一性行为
- [ ] 音频双轨在 iOS 高性能模式下的降级与恢复
- [ ] 分包加载与预下载（基础库 3.4.9+）
- [ ] `texImage2D` RGBA 约束（高性能+ 模式）
- [ ] 广告：激励视频 `isEnded` 行为、插屏启动期拦截（errCode 1004）、广告期间主循环挂起与恢复
- [ ] 更新流程：`getUpdateManager` 全流程（需 CI + 灰度，真机无法调试）
- [ ] 远程资源包下载 + 校验 + 原子替换
- [ ] 主包体积实测（目标远低于 4MB）

## 13. 官方引擎适配方案（本轮新增核验）

来源：`guide/game-engine/`（本地镜像 `docs/vendor/wechat-minigame/minigame/dev/guide/game-engine/`）

### 13.1 平台定位：引擎无关

官方原话：**"微信小游戏平台是一个引擎无关的运行环境"**，平台本身不绑定任何特定引擎，提供底层渲染（WebGL/WebGL2/WebGPU）、音频、网络、文件系统等基础能力。

> 这条对 VentoGame 是好消息：**自研引擎是被官方承认的一等路径**，不需要"伪装成某个已有引擎"。

官方给出两条适配方式：

| 方式 | 适用 | 做法 |
|---|---|---|
| **JavaScript 引擎适配** | HTML5 引擎（产物是 JS） | ① 引擎官方内置导出选项；② 引入 Adapter 层，用 `wx` API 模拟 `window` / `document` |
| **WebAssembly 引擎适配** | 原生引擎（产物是机器码/中间码） | Emscripten 编译 → 转换插件 + SDK 对接渲染/音频/输入/网络 |

### 13.2 通用引擎适配方案（官方明确支持"自研引擎"）

**适用对象：WASM + WebGL 技术栈的 H5 游戏包。** 官方文档明确列出支持范围为"Unity 以及 Unity 之外的引擎（UE、Cocos2d-x、**自研引擎**等）"。

方案提供：转换工具（v1.0.35）+ 能力 SDK（v1.0.3），能力包括 TCP/UDP Socket、WebSocket、HTTP 客户端适配、标准 C 文件 API（`/CustomWritablePath/` 前缀映射到小游戏文件系统，支持持久化）、虚拟键盘、SDL 音频自动适配（走 WebAudioContext）、触摸事件自动转鼠标/触摸、一键集成微信登录/分享/支付/广告。

**对 VentoGame 的判断：主流程不适用。**

| 原因 | 说明 |
|---|---|
| 技术栈不匹配 | 该方案面向"整个引擎是 C/C++ 编译成 WASM"。VentoGame 是 **TypeScript 主体 + 少量可选 Rust WASM 模块**（[ADR-0003](../adr/0003-rust-wasm-handwritten-c-abi.md)），走的是 JavaScript 引擎适配路线 |
| 强制绑定分包插件 | 使用通用适配方案导出的小游戏**必须搭配 Wasm 代码分包 V2**，不能混用 Unity 专用线的 `wasmCodeSplit` |
| 工具链引入 | 推荐 Emscripten 3.1.51；引入即多一条工具链，与"第三方依赖尽量少"冲突 |

**但其中三条经验直接可用：**

1. **`game.js` 主包 JS 有 2MB 硬上限**（官方原话："微信小游戏对主包 JS 文件有严格的大小限制"，超出需改用 `-Oz` + `-flto`）。这是**主包 4MB 之外的更严约束**——VentoGame 的运行时基础包体必须远低于此。
2. **WASM 内存不建议动态增长。** 官方示例用 `-s ALLOW_MEMORY_GROWTH=0` + 固定 `INITIAL_MEMORY`。这与需求 §3.2 第 5 条"WASM 必须支持内存容量管理"一致：**线性内存要预先规划，不能靠 grow 兜底**。
3. **pthreads 暂不支持**——再次印证"不默认依赖多线程"。

### 13.3 Wasm 代码分包 V2（PGO 按函数粒度拆分）

来源：`guide/game-engine/WasmSplitV2.md`

官方数据：一般小游戏 wasm 约 **30MB，brotli 后约 6MB**。启动阶段要下载完整个 wasm 再编译，**占用较高的内存和启动时间**。

方案：用 **Profile Guided Optimization**，运行时收集信息，**按函数粒度**把 wasm 拆成主包（启动加载）+ 子包（延迟加载）：

- 大幅降低下载时间与编译耗时。
- **iOS 高性能模式下子包转为按函数粒度按需加载，大幅减少内存压力、降低崩溃。**
- 开发者需在真机上覆盖启动后最先进入的场景（新手教学、最初关卡）来收集信息；覆盖率越高，首包能覆盖的前几分钟进程越多。
- 增量分包依赖 symbol 文件（`*.symbols.json`，格式 `{ 函数索引: 函数名 }`）。

**对 VentoGame 的意义：** 我们的 WASM 模块是**可选、独立的**（每个模块单独编译加载），本身不会形成 30MB 的单体。但"按函数粒度拆分 + PGO"这个思路在某个模块真的变大时同样适用。**现在不需要做，但要避免写出"所有模块打进一个 wasm"的产物。** 这与 [03-wasm-boundary.md](../architecture/03-wasm-boundary.md) 的"每个模块独立编译和加载"是同一条要求。

### 13.4 WebGPU 的 C++ SDK

官方提供 `wxWebGPU C++ SDK`，支持**在 WASM 内直接编码渲染指令**，官方称性能优于 JS 调用方式（示例含三角形、纹理、阴影、Compute 粒子、压缩纹理）。

**判断：第一阶段不采用。** 这条路径与 [ADR-0011](../adr/0011-android-native-render-escalation.md) 的"渲染指令可序列化"思路同源（指令下沉到原生/WASM 侧），但它要求渲染层用 C++ 重写，且违反"没有性能证据不得迁移到 WASM"的红线。**记录在此作为长期备选。**

## 14. 本地文档镜像

微信小游戏文档已全量抓取到本地，作为参考依据：

```text
docs/vendor/wechat-minigame/
├── README.md            用途、纪律、更新方式、重点路径索引
├── _manifest.json       URL ↔ 本地文件对应关系
└── minigame/dev/…       1849 个页面的官方 Markdown
```

- 抓取的是官方 **Markdown 端点**（每个页面右上角"查看 Markdown"），不是 HTML 解析，产物干净。
- 抓取工具：`tools/fetch-wechat-docs.ts`（增量 / `--force` 全量 / `--dry-run` 只看目录）。
- **性质是快照，会过期。** 本文（`wechat-minigame.md`）是结论，本地镜像是原始依据；引用数字前必须回官方站点复核。


### 9.1.1 Platform Adapter 实现状态（2026-12-16，ADR-0035）

- `@ventogame/platform-wechat` 已实现注入式 `WeChatRuntime` 边界（不直接访问全局 `wx`/DOM/Node；真实胶水层需入口提供）：唯一上屏 Canvas 缓存；**WebGL2 默认** / **WebGPU 显式实验开关**（默认关；开启时 `probeGPU` + `getContext('webgpu')` raw，不创建/不 configure 设备，不自动降级，同 Canvas 上下文 kind 互斥）；`getWindowInfo` 优先 + `safeArea` 内边距逻辑像素映射；帧/生命周期/存储/文件/网络/触摸/音频/分包能力如实、显式 `dispose`。
- 证据等级 1（fake runtime 65 项）；**未在微信开发者工具或真机验证**；真实胶水层、rAF/锁帧、横竖屏 safeArea、触摸 DPR、InnerAudio/WebAudio 错误码与 iOS 高性能模式、Android WebGPU 初始化顺序等按上文核验项仍待真机确认。
- `preDownloadPackage` 未实现（当前镜像记录预下载仅支持 workers 分包）；Banner `createBannerAd` 停止维护提示见 §9.1；`@ventogame/channel-wechat` 适配器状态见 ADR-0033。
