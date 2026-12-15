# 第三轮方案审视 — Web 广告 / 文档基建 / Android 路线

> 日期：2026-12-15 ｜ 触发：用户三条意见
> 关联：[web-advertising.md](../platform/web-advertising.md)、[ADR-0012](../adr/0012-distribution-channel.md)、[ADR-0011](../adr/0011-android-native-render-escalation.md)

## 1. 用户意见与结论

| # | 意见 | 结论 |
|---|---|---|
| 1 | "Web 端就没法做广告么？Web 不可以插入广告么？你再调研下" | **我之前的结论是错的。** Web 端完全可以投广告，且能力比小游戏更完整（横幅/插屏/激励/preroll 都有）。真正的问题是**形态不同**，不是"不能做"。见 §2 |
| 2 | "微信小游戏的文档特别多，之前给你的只是入口，里面所有的最好下载下来，后期作为参考依据" | **已全量下载**：1849 页 / 5.76 MB，抓官方 Markdown 端点，0 失败。见 §3 |
| 3 | "Android 先用 WebView 实现吧，后续再考虑原生支持" | **采纳并收紧**：WebView 成为 Android 唯一排期路线；原生后端从"P5+ 可选项"降为**不排期的长期备选**。见 §4 |

## 2. Web 广告：纠正一个错误结论

### 2.1 错在哪

`08-platform-services.md` 初版写着"**Web / Android 无平台广告能力** → Capability false"。

这个判断的**推理过程**是对的（Web 确实没有"平台广告"），但**结论是错的**——它把"没有平台广告"等同于"没有广告"，导致 Web 端商业化路径在文档里被判定为不可行。

### 2.2 实际情况：三类来源

| 来源 | 代表 | 谁决定是否展示 |
|---|---|---|
| 自有站点变现 | Google AdSense H5 Games Ads（Ad Placement API） | **平台决定**（控制反转） |
| 游戏门户发行渠道 | Poki / CrazyGames / GameDistribution / Yandex / Y8 / Playgama / 国内聚合（U8SDK / Miracle / qttGame / Adgo） | 游戏请求，门户决定填充 |
| App 内 WebView | AdMob（经 Ad Placement API 桥接 GMA SDK） | 同第一类 |

准入门槛：AdSense H5 Games Ads 是**申请制**，需已获批 AdSense 账号，不保证通过；获批仅获得"有限范围内使用全屏广告"的授权。

国内 Web 端**没有官方统一的游戏广告 API**——百度联盟 Web 端是内容站 JS 标签（无游戏激励 API），穿山甲/优量汇以原生 SDK 为主。实际路径是聚合平台 JS SDK 或原生容器。

### 2.3 由此暴露的结构性错误（比结论本身更重要）

**同一个 `browser` 平台下有十几种广告/账号/存储实现**，而这些差异是**发行渠道**造成的，不是运行平台造成的。反过来，"广告期间谁负责暂停"这类语义也是渠道语义（微信平台强制、GameDistribution 平台主动、AdSense/Poki/CrazyGames 要游戏自己）。

**更严重的是：渠道会接管存储**（Playgama / CrazyGames 禁用 `localStorage`）——这已经侵入 `Platform Adapter` 层，说明影响面不止商业化。

结论：**"运行平台"与"发行渠道"是两个正交维度，原设计把它们压成了一个。** 这是本轮最重要的架构修正，见 [ADR-0012](../adr/0012-distribution-channel.md)。

### 2.4 六条会咬人的差异

1. **控制反转 vs 请求-展示**：AdSense 的 `adBreak()` 可能完全不展示，且**无广告时除 `adBreakDone()` 外所有回调都不调用**。所以广告结果必须是四态（`viewed` / `dismissed` / `not_shown` / `error`），`not_shown` 不是错误。
2. **谁负责暂停各家不同**：引擎必须自己实现广告态且**幂等**，要能承受"平台已经把我暂停了"的叠加。
3. **激励是三段式**：AdSense 的 `beforeReward(showAdFn)` 把"是否展示奖励提示"交给游戏 → 奖励确认 UI 必须是引擎能力。
4. **Web 侧全部只有客户端回调**：无服务端奖励校验 → 必须有频次上限 + 幂等 token + 异常告警；高价值奖励做不到就不要设计。
5. **环境/域名锁**：CrazyGames 非门户域名 `disabled` 且调用抛错、Yandex 仅框架内生效、AdSense 需真实域名 → **Headless 必须有可脚本化的 `mock` 渠道**，否则 AI 无法验证任何带广告的玩法。
6. **渠道接管存储与生命周期**：`StoragePlatform` 必须按渠道适配；`gameplayStart/Stop`、`loadingStart/Stop`、`happytime` 是渠道通用生命周期语义，**不是广告 API**，应独立成 `gameplay-state` 服务。

### 2.5 一个文档层面的发现

Google 官方 Ad Placement API 文档**自身存在参数名不一致**：签名里写 `preloadAdBreaks: 'on|auto'`，后文却写 `adConfig(preloadAds: 'on')`。已标注为待验证项——实现时以实际行为为准，不要照抄任一处。

## 3. 微信文档全量镜像

### 3.1 做法

发现文档站是 SSR 的，且**每个页面都提供 Markdown 端点**（右上角"查看 Markdown"）。因此直接抓 `.md`，不解析 HTML，产物干净、体积小。

工具：`tools/fetch-wechat-docs.ts`（增量 / `--force` 全量 / `--dry-run` 只看目录；并发 8、3 次重试、指数退避、写 `_manifest.json` 与 `README.md`）。

结果：**1849 页 / 0 失败 / 5.76 MB** → `docs/vendor/wechat-minigame/`。

### 3.2 从全量文档里挖出的、之前不知道的事实

| 事实 | 价值 |
|---|---|
| 官方**明确定位为"引擎无关的运行环境"** | 自研引擎是官方承认的一等路径 |
| 官方**通用引擎适配方案明确支持"自研引擎"**（WASM + WebGL 技术栈） | 但 VentoGame 是 TS 主体，**主流程不适用**；其三条约束直接适用（见下） |
| **`game.js` 主包 JS ≤ 2MB** | 比"主包 4MB"更严的约束，运行时基础包体必须远低于此 |
| **WASM 内存不建议动态增长**（官方示例 `ALLOW_MEMORY_GROWTH=0` + 固定 `INITIAL_MEMORY`） | 与需求 §3.2 第 5 条一致：线性内存要预先规划 |
| **pthreads 暂不支持** | 再次印证"不默认依赖多线程" |
| **Wasm 代码分包 V2**：PGO 按函数粒度拆分；官方数据 wasm 约 30MB→brotli 6MB；**iOS 高性能模式下子包按函数粒度按需加载，大幅降内存降崩溃** | 印证"每个模块独立编译加载"，避免写出单体 wasm |
| WebGPU **官方 Q&A**：主要降低 **CPU 侧渲染提交开销**，**不保证所有场景优于 WebGL**；GPU Bound 时收益有限；中低端设备收益不明显；发布时关闭 `uncapturederror` | 强化"WebGPU 是可选加速路径，不是基线" |
| 官方提供 **wxWebGPU C++ SDK**，可在 WASM 内直接编码渲染指令，官方称性能优于 JS 调用 | 与 ADR-0011 的"指令下沉"思路同源，但要求渲染层用 C++ 重写 → 记录为长期备选，不采用 |
| Worker 代码可打包为分包（基础库 ≥ 2.27.3）；独立分包不能依赖主包与其他分包 | 分包规划 |

### 3.3 纪律

`vendor/` 是**第三方快照，会过期**。`docs/platform/*.md` 是结论，`vendor/` 是原始依据；引用数字前必须回官方站点复核。已在 `docs/README.md` 与 `AGENTS.md` §0 写明。

## 4. Android：WebView 为唯一排期路线

### 4.1 变化

| 项 | 原决策 | 现决策 |
|---|---|---|
| WebView | 第一阶段 | **第一阶段，也是当前唯一排期路线** |
| 原生后端（wgpu） | P5+ 可选项，条件触发 | **不排期，不占用任何里程碑**；触发条件全部满足时**重新评估是否启动**，且需单独决策 |
| Skia | 不作为引擎渲染后端 | 结论不变 |

### 4.2 一个新发现的收益

**WebView 路线让 Android 的广告能力与 Web 端同构**：Ad Placement API 会探测运行环境，检测到应用内环境时与 GMA SDK 通信，请求并展示 AdMob 广告（前提是宿主集成 GMA SDK 并注册该 WebView，AdSense 代码附加 `data-admob-interstitial-slot` / `data-admob-rewarded-slot`）。

**不需要额外写一套原生广告桥。** 这是选 WebView 的又一条实际收益。

### 4.3 现在唯一要做的动作

不是"做原生后端"，而是"**不写错**"：渲染指令命令式、可序列化、无回调，资源用句柄，RenderGraph 是纯数据。这样将来真要走原生路线不用整体重写。

同时明确接受的代价：**WebView 路线意味着 Android 的性能上限受 WebView 约束。** 换来的是零额外工具链与零额外风险。

## 5. 本轮落地文件

| 类型 | 文件 |
|---|---|
| 新增 ADR | `docs/adr/0012-distribution-channel.md` |
| 新增平台文档 | `docs/platform/web-advertising.md` |
| 新增工具 | `tools/fetch-wechat-docs.ts` |
| 新增镜像 | `docs/vendor/wechat-minigame/`（1849 页 + `_manifest.json` + `README.md`） |
| 修订 | `docs/adr/0011-android-native-render-escalation.md`（原生后端不排期 + WebView 广告同构收益） |
| 修订 | `docs/architecture/08-platform-services.md`（按渠道适配、广告四态、广告态、奖励风控、`gameplay-state`、存储接管、错误码） |
| 修订 | `docs/platform/wechat-minigame.md`（§3 WebGPU Q&A + C++ SDK、§5 workers/独立分包、新增 §13 官方引擎适配方案、§14 文档镜像） |
| 修订 | `AGENTS.md`（红线 17–23、§0 镜像提示、§5 技术栈、§6 平台纪律重构为 6.1–6.4） |
| 修订 | `docs/README.md`（0.4.0、ADR 0012、`vendor/` 说明） |
| 修订 | `docs/roadmap.md`（P0 增加 Channel + mock + AdState + 奖励风控 + gameplay-state；P5 增加渠道适配与构建变体；"P5+ 原生后端"改为"不排期"；阻塞项与已完成） |

## 6. 仍然待验证

- Ad Placement API 的完整 `type` 取值（该页只出现 `preroll` / `start` / `reward`；第三方资料提到 `next` / `pause` / `browse`，需以官方页复核）。
- `adConfig` 参数名的官方不一致（`preloadAdBreaks` vs `preloadAds`）的实际行为。
- AdSense H5 Games Ads 申请的实际通过条件与周期。
- 国内聚合 H5 SDK（U8SDK / Miracle / qttGame / Adgo）的资质、结算与合规性——**都是第三方，必须逐一审查**。
- 各 Web 门户审核规范的具体条款（逐渠道核验后写入 `docs/platform/`）。
- Android WebView + GMA SDK 注册路径的实测。
- Playgama Bridge 是否可作为 Web 渠道层的现成基础（需评估许可证与依赖范围）。
