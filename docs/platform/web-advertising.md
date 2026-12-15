# Web 端广告能力

> 状态：已核验（官方文档 + 各门户开发者文档） ｜ 核验日期：2026-12-15
> 关联：[08-platform-services.md](../architecture/08-platform-services.md)、[ADR-0009](../adr/0009-platform-services-layer.md)、[ADR-0012](../adr/0012-distribution-channel.md)

## 0. 先纠正一个错误结论

`08-platform-services.md` 初版写着"**Web / Android 无平台广告能力** → Capability false"。

**这是错的。** Web 端完全可以投放广告，包括激励视频。准确的说法是：

> Web 端**没有"平台广告"**（没有像微信/抖音那样由运行平台统一提供、开发者只需开通流量主的广告系统），
> 但 Web 端有**三类成熟的广告来源**，且其中两类的能力比小游戏更完整（支持横幅、插屏、激励、preroll）。

问题不在"能不能做"，而在**形态完全不同**——这直接决定了抽象方式。见 §5。

## 1. 三类来源

| # | 来源 | 谁提供广告 | 谁控制展示时机 | 典型场景 |
|---|---|---|---|---|
| **A** | **自有站点变现** | Google AdSense H5 Games Ads | **平台决定**（控制反转） | 自己官网 / 自有域名 H5 |
| **B** | **游戏门户发行渠道** | 门户自己的广告网络 | 游戏请求，门户决定是否填充 | Poki / CrazyGames / GameDistribution / Yandex / Y8 等 |
| **C** | **App 内 WebView** | AdMob（经 Ad Placement API 桥接 GMA SDK） | 同 A | Android WebView 容器 |

三类可以叠加：同一个 Web 包在自家站点走 A，投到门户走 B，套进 Android WebView 走 C。

### 1.1 A — Google AdSense H5 Games Ads（Ad Placement API）

**准入（硬门槛）：**
- **申请制**，需填写表单申请；不保证通过，取决于合作伙伴资格。
- 必须**已有一个获批的 AdSense 账号**。
- 获批即视为确认：Ad Placement API **仅提供"有限范围内使用全屏广告"的授权**（政策豁免，非全面放开）。
- 需遵守 AdSense 计划政策（版权、复制内容、广告占比不得超过发布商内容、广告展示位置、不当内容、虚假陈述）。

**API 面（核验自 `developers.google.com/ad-placement/apis`，2026-12-15）：**

只有两个全局函数：

```js
adBreak({
  type: '<type>',                      // 必填
  name: '<name>',                      // 建议始终填写
  beforeAd: () => {},                  // 同步；准备展示广告——静音 + 暂停游戏
  afterAd: () => {},                   // 恢复游戏 + 取消静音
  beforeReward: (showAdFn) => {},      // 渲染奖励提示；玩家确认后调用 showAdFn()
  adDismissed: () => {},               // 玩家提前关闭 → 不发奖励
  adViewed: () => {},                  // 玩家看完 → 发放奖励
  adBreakDone: (placementInfo) => {},  // 总会调用，即使没有广告展示
});

adConfig({
  preloadAdBreaks: 'on|auto',          // 是否始终预加载
  sound: 'on|off',                     // 游戏当前是否开声
  // 另有 onReady() 回调，用于让游戏逻辑与 API 初始化/预加载对齐
});
```

**已核验的 `type` 取值：`preroll` / `start` / `reward`。**（该页未出现 `next` / `pause` / `browse`；部分第三方资料提到，实现前须以官方页复核，不要凭记忆写。）

> ⚠️ **官方文档自身存在不一致**：同一页签名里写 `preloadAdBreaks: 'on|auto'`，后文却写 `adConfig(preloadAds: 'on')`。实现时以实际行为为准并做真机验证，不要照抄任一处。

**语义要点（这几条最容易踩）：**

1. **控制反转（inversion of control）。** `adBreak()` 声明的是"这里**可能**展示广告"，**是否展示由 API 决定**——取决于点位类型、是否有适合该玩家的广告、玩家近期已看广告数、AdSense 里的频次配置。
2. **没有广告时，除 `adBreakDone()` 外所有回调都不调用。** 所以不能用"回调有没有触发"判断流程结束，**必须以 `adBreakDone()` 为准**。
3. **`adBreak()` 是异步的，立即返回。** 游戏必须自己在 `beforeAd()` 里暂停+静音（`beforeAd()` 是同步的，API 会等它返回才展示广告）。
4. **广告展示期间再调 `adBreak()` 会失败**并在 console 报警告。
5. **`preroll` 特殊**：在游戏 UI 渲染之前调用，**不能传 `beforeAd` / `afterAd`**（传了会失败并报错），用 `adBreakDone()` 启动游戏。preroll 会自动预加载（无需 `adConfig`），且有 **2 秒超时**保证 `adBreakDone()` 及时触发。每次页面加载只能触发一次 preroll。
6. **激励是三段式**：`adBreak({type:'reward'})` → API 同步调 `beforeReward(showAdFn)` → **游戏自己渲染奖励提示** → 玩家点击后调 `showAdFn()` → 才进入 `beforeAd()` → 展示 → `adViewed()` / `adDismissed()`。玩家忽略提示则什么都不发生，直到下次 `adBreak({type:'reward'})` 才重置状态；用上一次 ad break 的 `showAdFn` 无效。
7. **激励奖励政策**：奖励不得有应用外价值、不得有（或易于兑换为）货币价值、不得可售卖或兑换商品与服务、**不得鼓励玩家点击广告**。

**全屏广告政策约束（AdSense H5 游戏广告专属）：**
- 只能在**应用屏幕之间 / 内容页面之间的过渡点**，或**游戏目录与各游戏的过渡点**展示，且**必须通过 `adBreak()`**。
- 禁止：应用/网页打开前展示（preroll 有专门规则）、用户退出后仍展示、用户关闭另一个全屏广告时触发、用户查看内容时意外展示、每次用户互动后触发、**游戏进行中或密集互动期间打断用户**、干扰用户导航与互动。

**接入约束：**
- AdSense 代码与游戏**必须在同一个 HTML document**。用 iframe 嵌入时，代码和所有 API 调用都要在**该 iframe 内**。
- iframe 需加 `allow="autoplay"`，否则部分广告无资格展示。
- 建议在 `beforeAd()` 里静音+暂停，`afterAd()` 里恢复。

### 1.2 C — App 内 WebView（AdMob 桥接）

Ad Placement API 会探测运行环境：在普通浏览器里按 AdSense 请求处理；**检测到应用内环境时，会与 Google 移动广告 SDK（GMA SDK）通信，请求并展示 AdMob 广告。**

前提：
- 宿主 Android 应用已集成 GMA SDK，且**已向 GMA SDK 注册将显示游戏的 WebView**。
- 在 AdSense 代码上附加参数：
  - `data-admob-interstitial-slot` = AdMob 插屏广告单元 ID
  - `data-admob-rewarded-slot` = AdMob 激励广告单元 ID
- 仅 Android。

> **对 VentoGame 的意义**：Android 走 WebView 路线（[ADR-0011](../adr/0011-android-native-render-escalation.md)）时，广告能力与 Web 端**同构**，不需要额外写一套原生广告桥。这是 WebView 路线的又一个实际收益。

### 1.3 B — 游戏门户发行渠道 SDK

Web 游戏的主流变现方式。**各门户 SDK 形态不同，但语义高度重合**——这是能抽象的根本原因。

#### 已核验的渠道 API

| 渠道 | 初始化 | 广告 API | 关键约定 |
|---|---|---|---|
| **Poki** | `PokiSDK.init()`（Promise） | `commercialBreak(cb)` → Promise；`rewardedBreak(cb)` → Promise\<boolean\> | 必须实现 `gameLoadingFinished()`、`gameplayStart()` / `gameplayStop()`；**不是每次 `commercialBreak()` 都出广告**（Poki 决定）；`rewardedBreak` 会重置广告计时器；广告期间须静音 + 禁用键盘输入；须 `preventDefault` 空格/方向键/wheel 防页面滚动；`shareableURL()` |
| **CrazyGames v3** | **需手动 `await init()`** | `ad.requestAd('midgame' \| 'rewarded', {adStarted, adFinished, adError})`；`banner.requestBanner({id,width,height})` | `SDK.environment` ∈ `local` / `crazygames` / `disabled`；**非门户域名 SDK 调用会抛错**；**自动 sitelock**（默认连自己的域名也拦，需加白名单）；同尺寸 banner 最多 2 个；`ad.hasAdblock()`；**必须在有 adblock 时游戏仍可运行**；**只接受压缩构建（brotli/gzip）**；广告期间须静音+暂停 |
| **GameDistribution** | `GD_OPTIONS` 先置 + 头部脚本 + `SDK_READY` 事件 | `gdsdk.showAd('rewarded' \| 'interstitial')` | **强制 pre-roll + mid-roll**；平台会**主动暂停游戏** |
| **Yandex Games** | 宿主注入 `YaGames`（或从宿主加载 `/sdk.js`） | `ysdk.adv.showFullscreenAdv()`；`ysdk.adv.showRewardedVideo({callbacks:{onRewarded,...}})` | **仅在 Yandex 框架内生效**；`GameplayAPI`（gameplayStart/Stop）；`loadingStart/Stop` 必须调；云存档 `player.getData/setData`；**不提供**社交分享/邀请/成就/统计 |
| **Y8** | `y8sdk.ready` 事件内 init | `showAd({type:'next' \| 'pause' \| 'reward'})`，Promise 化 | 云存档需登录，否则回退本地 |
| **Playgama Bridge** | `initialize()` | `showInterstitial(placement)` / `showRewarded(placement)` | 统一封装 25+ 平台；**`bridge.storage`，禁用 localStorage** |
| **GameMonetize** | `SDK_OPTIONS` 内联自动注入 | `sdk.showBanner()` | **无激励广告** |

#### 国内 Web / H5 侧（聚合与渠道）

国内**没有官方统一的 Web 游戏广告 API**。现状：

| 来源 | 形态 | 要点 |
|---|---|---|
| **U8SDK（H5）** | JS 接口 | `showRewardAd(adId, rewardName, rewardNum, rewardCallback, beforeShowCallback, afterShowCallback)` / `showPopUpAd` / `showBannerAd` / `getChannelID()`；可出"微端包"（原生 WebView 打开 URL） |
| **Miracle Games** | JS 接口 | `ShowAd(jsonParam)`（`adType`：3 Banner / 4 插屏 / 5 对联 / 6 激励视频）；点击事件通过**全局函数 `AdClickEvent(param)`** 回调（需自己实现）；全屏/退屏广告仅改配置 |
| **qttGame（天天趣玩）** | JS 接口 | `showVideo(callback, options)` → `res`：1 播放完成 / 0 填充不足 / 2 提前关闭；`showBanner()` / `hideBanner()`；`showHDAD` / `showHDReward` 互动广告；需 URL 带 `app_id` |
| **Adgo H5** | JS SDK | `loadAd(id, container, cb)`；`loadRewardedAd(id, cb)` → `rewardedAd.show(cb)`，`result.status === 'viewed'` 才算看完；**需把 `ads.txt` 放域名根目录且域名根可访问**；需审核 |
| **百度联盟** | Web 端 JS 标签 | 面向**内容站**（横幅/信息流），**没有游戏激励 API**；视频类广告有资质与流量门槛（ICP 备案、UV/DAU 门槛等） |
| **穿山甲 / 优量汇** | **原生 SDK 为主** | H5 侧需靠原生容器或聚合平台桥接；激励视频有**服务端奖励回调校验**（穿山甲明确提供客户端 + 服务端两种下发校验） |

**结论：国内 Web 端要投广告，实际路径是"聚合平台 JS SDK"或"原生容器里的原生 SDK"，不存在小游戏那样的统一平台能力。**

## 2. 跨渠道共有的语义（可抽象的基础）

把上面所有渠道摊平后，语义集合高度收敛：

| 语义 | 微信/抖音 | AdSense | Poki | CrazyGames | GD | Yandex |
|---|---|---|---|---|---|---|
| 激励视频 | ✅ | ✅ `reward` | ✅ `rewardedBreak` | ✅ `rewarded` | ✅ | ✅ |
| 插屏 | ✅ | ✅ `start` / `preroll` | ✅ `commercialBreak` | ✅ `midgame` | ✅ 强制 | ✅ |
| 横幅 | ✅ | — | — | ✅ | — | ✅ sticky |
| 广告前暂停 | **平台强制** | 游戏自己 `beforeAd` | 游戏自己 | 游戏自己 | **平台主动** | 平台接管 |
| 加载开始/结束 | — | `adConfig.onReady` | `gameLoadingFinished` | `loadingStart/Stop` | — | `loadingStart/Stop` |
| 游玩开始/停止 | — | — | `gameplayStart/Stop` | ✅ | — | `GameplayAPI` |
| 奖励发放依据 | `onClose(res.isEnded)` | `adViewed()` | Promise\<boolean\> | `adFinished` | 回调 | `onRewarded` |
| 服务端奖励校验 | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ |
| 环境/域名锁 | — | 需自有域名 + AdSense 审核 | localhost 出测试广告 | `local`/`crazygames`/`disabled` + sitelock | — | 仅框架内生效 |
| 存储接管 | — | — | — | data 模块 | — | 云存档 |
| 强制压缩构建 | — | — | — | ✅ brotli/gzip | — | — |

## 3. 六条会直接影响架构的差异

### 3.1 控制反转 vs 请求-展示

AdSense 的 `adBreak()` 是"声明机会"，**可能完全不展示**；微信/Poki/CrazyGames 是"请求 → 展示 → 回调"。

**所以统一接口必须把"未展示"作为一等结果**，而不是异常：

```ts
type AdOutcome = 'viewed' | 'dismissed' | 'not_shown' | 'error';
```

`not_shown` 必须能区分"没有广告可投"（正常，不给奖励）与"调用失败"（异常）。

### 3.2 谁负责暂停，各家不同

| 谁暂停 | 渠道 |
|---|---|
| 平台强制暂停 JS 与渲染 | 微信、抖音 |
| 平台主动暂停游戏 | GameDistribution、YouTube Playables |
| 游戏自己暂停 + 静音 | AdSense（`beforeAd`）、Poki、CrazyGames |
| 平台接管暂停与静音 | Yandex（部分）、YouTube Playables |

**因此引擎必须自己实现一个"广告态"（AdState）**：暂停逻辑步进、静音、屏蔽输入。并且要能承受"平台已经把我暂停了"的叠加（幂等）。

**绝不能假设"调 show() 之后平台会帮我停"。**

### 3.3 激励奖励的确认弹窗是引擎能力

AdSense 的 `beforeReward(showAdFn)` 把"是否向玩家展示奖励提示"交给游戏；微信是直接 `show()`。

**所以"看广告得奖励"的确认 UI 必须是引擎/业务侧能力**，不能指望平台。统一接口应把"确认弹窗"作为可选步骤：

```ts
showRewarded(placementId, options?: { confirm?: RewardConfirmUi }): Promise<RewardedResult>;
```

### 3.4 奖励发放没有服务端校验（Web 侧全部如此）

上表所有 Web 渠道都**只有客户端回调**。微信的 `res.isEnded`、AdSense 的 `adViewed()`、Poki 的 Promise\<boolean\> 都可以被伪造。

（穿山甲原生 SDK 提供服务端回调，但那是原生侧能力，Web 拿不到。）

**因此：**
- 奖励发放必须支持"无服务端校验"模式，并做**客户端风控**：单点位频次上限、幂等 token、异常发放告警。
- 高价值奖励（付费货币、跨账号资产）**必须**走服务端校验；Web 端做不到就不要设计这类奖励。
- 引擎提供频次与幂等基础设施，业务不自己实现。

### 3.5 环境检测与域名锁 → Headless 必须有 Mock 广告后端

CrazyGames 在非门户域名是 `disabled` 环境，**所有 SDK 调用抛错**；Yandex 只在框架内生效；Poki 在 localhost 播放测试广告；AdSense 需要已获批账号 + 真实域名。

**推论：本地开发与 CI/Headless 环境下，广告流程无法用真实 SDK 验证。**

这直接延伸 [ADR-0006](../adr/0006-headless-logic-simulation.md)：**Headless 平台必须提供一个 Mock 广告后端**，可脚本化地返回 `viewed` / `dismissed` / `not_shown` / `error`，否则 AI Agent 无法自动验证任何带广告的流程（复活、签到、奖励关卡）。这是"AI Native"能否覆盖广告玩法的前提。

### 3.6 渠道会接管存储与生命周期

- Playgama / CrazyGames 明确**禁用 localStorage**，要求走 `bridge.storage` / data 模块。
- 多个渠道要求 `loadingStart/Stop`、`gameplayStart/Stop`、`happytime` 等**非广告**的生命周期上报。

**推论：**
- `StoragePlatform` 必须按**渠道**适配，不能只按平台适配。
- `gameplayStart/Stop`、`loadingStart/Stop`、`happytime` 应抽象成**独立的 GameplayState 上报服务**，而不是塞进广告服务——它们不是广告 API，是渠道的通用生命周期语义。

## 4. 对 VentoGame 抽象的结论

1. **广告不能只按"平台"分层，必须引入"发行渠道（Distribution Channel）"维度。** 同一个 `browser` 平台下有 `standalone-adsense` / `poki` / `crazygames` / `gamedistribution` / `yandex` / `playgama` 等多个渠道适配器。见 [ADR-0012](../adr/0012-distribution-channel.md)。
2. **统一接口的返回值必须是 `AdOutcome` 四态**，不是 `boolean`。
3. **引擎自己实现 AdState**，不依赖平台暂停。
4. **奖励确认 UI 归引擎**。
5. **奖励风控（频次 + 幂等）归引擎**，业务不自己写。
6. **Headless / 本地必须有 Mock 广告后端**，且可脚本化。
7. **GameplayState 上报独立成服务**（loadingStart/Stop、gameplayStart/Stop、happytime）。
8. **Storage 抽象按渠道适配**。

## 5. 待验证项

- [ ] Ad Placement API 的完整 `type` 取值（是否有 `next` / `pause` / `browse`），以官方页复核
- [ ] `adConfig` 参数名的官方不一致（`preloadAdBreaks` vs `preloadAds`）实际行为
- [ ] AdSense H5 Games Ads 申请的实际通过条件与周期
- [ ] 国内聚合 H5 SDK（U8SDK / Miracle / qttGame / Adgo）的稳定性、结算与合规性——**都是第三方，需逐一资质审查**
- [ ] Android WebView + GMA SDK 注册路径的实测（`data-admob-*-slot` 是否在 WebView 内正常生效）
- [ ] 各门户的审核规范（广告位、加载体积、输入、SDK 调用）具体条款

## 6. 来源

- Google Ad Placement API：https://developers.google.com/ad-placement/apis
- AdSense H5 游戏广告：https://support.google.com/adsense/answer/9959170
- AdSense H5 游戏广告（产品页）：https://adsense.google.com/intl/zh-CN_cn/start/h5-games-ads
- 申请：https://developers.google.com/ad-placement/docs/beta
- Poki：https://developers.poki.com/guide/sdk-html5
- CrazyGames：https://docs.crazygames.com/sdk/intro/ 、https://docs.crazygames.com/sdk/html5-v2/video-ads/
- 穿山甲激励视频（含服务端回调）：https://www.csjplatform.com/supportcenter/28699
- 优量汇：https://ylh.qq.com/
- 百度联盟：https://union.baidu.com/
