# ADR-0012 — 引入「发行渠道（Distribution Channel）」维度，与「运行平台（Platform）」正交

> 状态：已生效 ｜ 日期：2026-12-15
> **实施节奏见 [ADR-0013](0013-commercialization-interface-only.md)：本 ADR 的架构结论全部保留，但实现推迟到 P4/P5。P0–P3 只落通用接口，不落任何渠道实现。**
> 影响文档：[08-platform-services.md](../architecture/08-platform-services.md)、[02-platform-adapter.md](../architecture/02-platform-adapter.md)、[platform/web-advertising.md](../platform/web-advertising.md)、[09-project-structure.md](../architecture/09-project-structure.md)
> 触发原因：Web 端广告能力核验（[platform/web-advertising.md](../platform/web-advertising.md)）暴露出原有分层的一个结构性错误

## 背景

[ADR-0009](0009-platform-services-layer.md) 把广告、账号、支付、更新、社交都放在 `Platform Services` 层，按**运行平台**（browser / android-webview / wechat / douyin / headless）分适配器。

核验 Web 端广告能力时发现这个分法不成立：

- **同一个 `browser` 平台下，广告/账号/支付/存储的实现有十几种。** Poki、CrazyGames、GameDistribution、Yandex、Y8、Playgama、自有站点 + AdSense、国内聚合 SDK（U8SDK / Miracle / qttGame / Adgo）——它们都是"浏览器里跑"，但广告 API、存储约定、生命周期上报、域名锁、构建产物要求**全都不同**。
- **反过来，同一个渠道能力可能跨平台。** 例如"广告期间暂停游戏"在微信是平台强制、在 AdSense 是游戏自己 `beforeAd`、在 GameDistribution 是平台主动暂停——这是**渠道语义**，不是平台语义。
- **存储也会被渠道接管。** Playgama / CrazyGames 明确禁用 `localStorage`，要求走各自的 storage 模块。这已经侵入 `Platform Adapter` 层（原设计里存储是平台能力）。

也就是说：**"运行平台"决定渲染、输入、文件、网络、生命周期这些基础设施；"发行渠道"决定广告、账号、支付、社交、存储接管、合规、构建产物约束这些商业化能力。二者正交。**

原设计把两者压成一个维度，导致：Web 端广告只能得出"没有平台广告能力"这种错误结论；将来接入门户时无处安放。

## 决策

### 1. 引入 Channel 维度

```text
                业务 / RPG Framework
                        │
                        ▼
┌───────────────────────────────────────────────┐
│ Platform Services（语义统一，Capability 表达缺失）│
│ ads · account · commerce · update ·           │
│ remote-assets · compliance · social ·         │
│ analytics · gameplay-state                    │
└──────────┬────────────────────────┬───────────┘
           │                        │
   ┌───────▼────────┐      ┌────────▼─────────┐
   │ Channel Adapter│      │ Platform Adapter │
   │ 商业化能力      │      │ 运行时基础设施    │
   │ poki / crazy / │      │ browser / wechat │
   │ adsense / u8…  │      │ douyin / headless│
   └───────┬────────┘      └────────┬─────────┘
           └───────────┬────────────┘
                       ▼
              Channel Extensions / Platform Extensions
              （各自专属，显式 opt-in + 登记）
```

### 2. 两个维度分别负责什么

| 维度 | 负责 | 不负责 |
|---|---|---|
| **Platform** | 图形上下文、输入、帧调度、文件、网络、音频、生命周期、屏幕信息、能力探测 | 任何商业化语义 |
| **Channel** | 广告、账号、支付、社交/排行榜、**存储接管**、**GameplayState 上报**、合规展示、构建产物约束、域名/环境锁 | 任何渲染与运行时基础设施 |

### 3. 组合关系

一个运行实例 = **一个 Platform + 一个 Channel**。

| Platform | 可用 Channel |
|---|---|
| `browser` | `none`（无广告）/ `adsense`（自有站点）/ `poki` / `crazygames` / `gamedistribution` / `yandex` / `y8` / `playgama` / 国内聚合（`u8sdk` / `miracle` / `qtt` / `adgo`） |
| `android-webview` | `none` / `admob-webview`（Ad Placement API + GMA SDK 注册）/ 自建 |
| `wechat` | `wechat`（平台内置流量主广告） |
| `douyin` | `douyin`（平台内置） |
| `headless` | **`mock`**（可脚本化的假广告/假支付/假登录后端） |

> **小游戏平台的"渠道"就是平台自己**——微信的流量主广告是平台内置能力，不需要额外渠道适配器。这一格保留单一实现，但**接口仍然是 Channel 接口**，这样业务代码不区分"广告来自平台还是来自门户"。

### 4. Channel 必须被显式声明与校验

- 项目清单 `vento.project.json` 增加 `channels` 声明（每个目标平台用哪个渠道）。
- `vento build --platform X --channel Y` 校验该组合是否已实现；**缺失则报错并列出可用组合**，不静默产出跑不通的包。
- **同一个构建产物可能需要按渠道变体**（CrazyGames 要求 brotli/gzip 压缩构建、强制 sitelock；Poki 需要 SDK script tag；AdSense 需要 AdSense 代码与游戏同 document）。因此 `game-builder` 必须支持**按渠道生成变体**，而不是"一个 Web 包打天下"。

### 5. Headless 的 Channel 必须是 `mock`，且可脚本化

> **实施推迟至 P4**（见 [ADR-0013](0013-commercialization-interface-only.md) §4）。结论不变，但不在 P0 落地——P0–P3 的主线是引擎本体，为一条支线先建基础设施是优先级倒置。P4 接入第一个真实渠道时同步实现，两者共用同一组契约测试。

这是 [ADR-0006](0006-headless-logic-simulation.md) 的直接延伸，也是本 ADR 的关键配套：

- 真实渠道 SDK 在本地/CI 不可用（CrazyGames 非门户域名 `disabled` 且调用抛错、Yandex 仅框架内生效、AdSense 需已获批账号 + 真实域名）。
- 因此 `headless` 平台的渠道固定为 `mock`，且必须支持**脚本化返回**：`viewed` / `dismissed` / `not_shown` / `error`。
- **没有这一条，AI Agent 无法自动验证任何带广告的玩法**（复活、签到、奖励关卡），"AI Native"就覆盖不到商业化路径。

### 6. Channel 侧必须遵守的语义（与平台无关）

1. **广告结果必须是四态**：`viewed` / `dismissed` / `not_shown` / `error`。AdSense 的控制反转模型下"没展示"是常态，不能当异常。
2. **引擎自己实现广告态（AdState）**：暂停逻辑步进、静音、屏蔽输入，且**幂等**——要能承受"平台已经把我暂停了"的叠加（微信/抖音平台强制暂停，GameDistribution 平台主动暂停，AdSense/Poki/CrazyGames 要游戏自己暂停）。
3. **奖励确认弹窗归引擎**：AdSense 的 `beforeReward(showAdFn)` 把这一步交给游戏。
4. **奖励风控归引擎**：Web 侧所有渠道都只有客户端回调，必须有单点位频次上限 + 幂等 token + 异常发放告警。高价值奖励必须走服务端校验，做不到就不要设计。
5. **GameplayState 上报独立成服务**：`loadingStart/Stop`、`gameplayStart/Stop`、`happytime` 是渠道通用生命周期语义，**不是广告 API**，不能塞进 `AdsService`。
6. **存储按渠道适配**：`StoragePlatform` 的实现要能按 Channel 替换（Playgama / CrazyGames 禁用 localStorage）。
7. **环境/域名锁必须在适配层消化**：CrazyGames 的 `local` / `crazygames` / `disabled` 三态与 sitelock、Yandex 的框架内生效，不能泄漏到业务代码。

## 理由

- **正交维度被压成一个，会得出错误结论。** 原设计下"Web 没有平台广告"这种判断，就是因为把"平台"当成唯一维度。分清两个维度后，Web 端的十几种广告实现才有安放位置。
- **存储被渠道接管这件事，说明影响面不止商业化。** Channel 必须能影响 `Platform Adapter` 层的存储实现，因此不能只是 `Platform Services` 内部的一个子分类。
- **构建产物按渠道变体是硬需求**，不是优化。CrazyGames 只接受压缩构建、AdSense 要求同 document、门户要求注入各自 SDK script——"一个 Web 包打天下"不成立。
- **Mock 渠道是 AI Native 的前提**，不是测试便利。

## 后果

### 正面

- Web 端商业化路径从"做不到"变成"有十几条路，且抽象方式清晰"。
- 业务代码只依赖统一的 `AdsService` / `AccountService`，不区分广告来自平台还是门户。
- 新增渠道 = 新增一个 adapter，不动业务与平台层。
- Headless 可完整验证商业化流程。

### 负面 / 代价

- **适配器数量增加。** Platform 5 个 × Channel 10+ 个，但实际组合是稀疏的（小游戏各只有一个渠道，Web 才有多个），实际实现量可控。
- **需要"按渠道生成构建变体"能力**，`game-builder` 的工作量上升。
- **存储抽象要按渠道替换**，比原设计复杂一层。
- **每个渠道都有独立的审核规范**（广告位、加载体积、输入、SDK 调用、域名锁），是持续合规成本，需要在 `docs/platform/` 下逐渠道记录。

### 风险与缓解

| 风险 | 缓解 |
|---|---|
| Channel 维度被滥用，把渲染/输入等平台能力塞进去 | 本 ADR §2 明确职责表；code review 检查 |
| 渠道数量失控 | 只有 Web 端允许多渠道；小游戏平台强制单一渠道；新增渠道需登记到 `docs/platform/` |
| 构建变体导致产物矩阵爆炸 | `vento.project.json` 的 `channels` 声明限定实际需要的组合；未声明的组合不生成 |
| 误以为"接了渠道 SDK 就完事"，忽略审核规范 | 每个渠道必须在 `docs/platform/` 有独立文档，含审核规范与来源链接 |
| Mock 渠道与真实渠道语义漂移 | Mock 的返回契约由统一接口的类型约束；每个渠道 adapter 与 Mock 共用同一组一致性测试 |

## 待验证项

- 各门户审核规范的具体条款（逐渠道核验后写入 `docs/platform/`）。
- 国内聚合 H5 SDK（U8SDK / Miracle / qttGame / Adgo）的资质、结算与合规性——**都是第三方，必须逐一审查**。
- CrazyGames 强制压缩构建与 sitelock 对构建流程的具体影响。
- Playgama Bridge 的"25+ 平台统一封装"是否可作为 Web 端渠道层的现成基础（需评估许可证与依赖范围；若引入必须登记 AGENTS.md §7）。
