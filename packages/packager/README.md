# `@ventogame/packager`

VentoGame 平台资源分包打包器（P5 垂直切片）：从项目清单 `targets` 与 `bundles/*.bundle.json` 生成平台配置（微信 `game.json`）与可复现构建产物清单，并严格校验构建目标/渠道/服务依赖。

- **纯 TS 核心**：不访问 Node / DOM / fs / 计时器 / 随机 / 墙钟，不写磁盘；不依赖 Bun/Node 全局；无第三方依赖。
- **依赖**：`@ventogame/core`（`EngineError`）、`@ventogame/agent-sdk`（`VentoProject` 生成类型 + 规范化 JSON 序列化 `canonicalStringify`）。
- **不依赖**：`platform*` / `graphics*` / `engine` / `rpg` / `channel-*` / `remote-assets` / `node:fs`。

> 本切片只生成**文本配置与清单**，不打包真实二进制资源、不复制资源文件、不编译着色器、不生成 `game.js`，也**不产出可直接运行的微信小游戏包**。

## 目录

```
packages/packager/
├── package.json
├── tsconfig.json
├── README.md
└── src/
    ├── index.ts     # 对外导出
    ├── types.ts     # 输入/输出类型
    ├── matrix.ts    # 构建目标/渠道矩阵 + 服务能力表
    ├── errors.ts    # EngineError 包装（details.path / pointer / hint）
    ├── target.ts    # manifest/targets 校验 + resolveBuildTarget
    ├── bundles.ts   # bundle 规范化 + preloadWith 图校验
    └── plan.ts      # 分包规划、预算、微信 game.json、清单、确定性产物
```

## 目标 / 渠道矩阵（导出常量 `BUILD_TARGET_MATRIX`）

| Platform | Channel | 状态 | 支持平台分包 | 可用平台服务 `services` | 证据等级 / 说明 |
|---|---|---|---|---|---|
| `browser` | `none` | 已实现 | 否 | 无 | Browser 平台最小实现已存在（`packages/platform`，Headless/Browser）；`none` 无商业化渠道服务；证据等级 1（非真机验收） |
| `wechat` | `wechat` | 已实现 | 是 | `ads` | 渠道适配器 `@ventogame/channel-wechat` 为 **fake SDK 证据等级 1，真机未验证**；平台适配器 `@ventogame/platform-wechat`（P5 W1 落地，注入式，证据等级 1，真机未验证）；仅 `ads` 服务 |
| `browser` | `adsense` / `poki` / `crazygames` / `gamedistribution` / `yandex` / `y8` / `playgama` / `u8sdk` / `miracle` / `qtt` / `adgo` | 未实现 | 否 | — | P5 后续切片（渠道适配器尚未实现） |
| `android-webview` | `none` / `admob-webview` | 未实现 | 否 | — | P5 后续切片（平台适配器尚未实现） |
| `douyin` | `douyin` | 未实现 | 是 | — | P5 后续切片（平台适配器尚未实现；官方文档待核验） |

- `listAvailableBuildCombinations()` / `formatAvailableBuildCombinations()` 只列出**已实现**组合（当前：`browser+none`、`wechat+wechat`）。
- `wechat+wechat` 在构建矩阵中标记为已实现仅表示"允许生成该目标的配置/清单"，**不代表真机/真实广告 SDK 已验证**。
- 组合未实现、组合未登记、或项目 `services` 声明了该组合不提供的服务时，`resolveBuildTarget` 抛 `EngineError('CAPABILITY_UNAVAILABLE')`，错误 hint 列出可用组合与支持的服务（不静默产出跑不通的包）。

## 项目清单 `targets`

权威语义见 `docs/architecture/08-platform-services.md` §6：

```json
{
  "targets": {
    "web": { "platform": "browser", "channel": "none" },
    "wechat": {
      "platform": "wechat",
      "channel": "wechat",
      "subpackages": ["bundles/chapter1.bundle.json"],
      "deviceOrientation": "portrait"
    }
  },
  "services": ["ads"]
}
```

- `targets` 键是目标名（`--target <name>`）；`--platform X --channel Y` 会匹配 `targets` 中 `{ platform: X, channel: Y }` 的唯一条目（`channel` 缺省 `none`）。未声明或匹配不到时报 `NOT_FOUND` 并列出已声明目标与已实现组合。
- 未传 `--channel` 时缺省 `none`（因此 `wechat` 平台不传 channel 会因 `wechat+none` 不在矩阵中而报错并列出可用组合）。
- target 可选字段：`platform`（必填）、`channel`、`backend`（`auto|webgpu|webgl2`，缺省 `auto`）、`minFeatureLevel`（0–3，缺省 0）、`subpackages`、`independentSubpackages`、`deviceOrientation`（或别名 `orientation`；`portrait|landscape|landscapeLeft|landscapeRight`，缺省回退到 manifest 顶层 `deviceOrientation`/`orientation`，再缺省 `portrait`）。
- 兼容旧版 `platforms.<targetName>`（或 `platforms.<platform>`）中的 `backend` / `minFeatureLevel` / `subpackages` 作为缺省回退；target 自身字段优先。
- `services` 只允许 `specs/project.schema.json` 的 9 个枚举值；packager 会校验并拒绝未知/重复服务。

> **规格差异（待主智能体修复）**：`specs/project.schema.json` 目前仍是 `platforms` 字段 + `additionalProperties: false`，尚未声明 `targets` / target 的 `platform`/`channel`。CLI `vento build` 为通过 Project API 打开项目做了临时内存 schema 补充（`tools/cli/commands-build.ts`），字段级校验由本包完成；`vento validate` 在该 spec 更新前仍会把 `targets` 报告为 `SCHEMA_VIOLATION`。

## Bundle 语义与分包约定

输入 `bundles` 每项结构兼容 `bundles/*.bundle.json`，可带 CLI 注入的 `path`（来源路径；省略时推导为 `bundles/<id>.bundle.json`）。

- `id`：`^[a-z0-9][a-z0-9-]*$`，必须唯一；来源路径也必须唯一。
- `delivery`：`bundled`（缺省，随主包）/ `subpackage`（平台分包）/ `remote`（CDN 远程包，不进入包体）。
- `subpackages`（target 字段）：列出平台分包边界；必须：
  - 每项存在且 `delivery === 'subpackage'`；
  - 覆盖**全部** `delivery === 'subpackage'` 的 bundle（未列出报错，不静默丢包）；
  - 无重复；平台不支持分包（如 `browser`）时不能非空，且不能有 `delivery === 'subpackage'` 的 bundle（报 `CAPABILITY_UNAVAILABLE`）。
- `independentSubpackages`：可选，必须是 `subpackages` 子集；对应项在 `game.json` 中输出 `"independent": true`。独立分包不能声明 `preloadWith`（微信独立分包不能依赖主包/其他分包）。
- 分包根目录约定：`root = "subpackages/<bundle id>/"`，`name = "<bundle id>"`；按 `root/name` 升序输出到 `game.json`。
- `preloadWith`：引用必须存在、不得自引用、不得成环、不得跨越 `remote` 与非 `remote`；`remote` 与非 `remote` 各自内部允许预加载依赖链。
- `estimatedBytes` / `priority` 缺失时：`estimatedBytes` 按 0 估算、`priority` 不参与检查，并记录到 `warnings`（不伪造"已检查"）。
- 输入对象**不被修改**（不排序/不改写调用方数组和对象）。

## 产物（`PackagePlan.artifacts`，纯文本，确定性）

| 文件 | 目标 | 内容 |
|---|---|---|
| `game.json` | 微信（`wechat`） | 规范化 JSON：`deviceOrientation` + `subpackages`（为空时省略 `subpackages`）；每项 `{ name, root, independent? }` |
| `build-manifest.json` | 所有已实现目标 | 生成器身份/版本（无时间戳）、项目 id/name、目标平台/渠道/后端/服务/证据、`main`/`subpackages`/`remote` 分类与体积估算、预算限制与 violations、warnings、产物列表 |
| `remote-bundles.json` | 所有已实现目标 | 远程包清单：`schemaVersion`、`target`、`bundles`（按 id 升序，含 id/name/path/priority/estimatedBytes/includes/preloadWith） |

- 序列化使用 `@ventogame/agent-sdk` 的 `canonicalStringify`（2 空格缩进、key 字典序、LF、末尾单个换行）。
- 相同输入两次调用产物**逐字节一致**；数组顺序稳定（bundle 按 id、分包按 root/name、warnings 按 path/code）；无时间戳、随机数、绝对路径、用户名。
- `planPackage` 返回预算 violations 但**不抛预算错**；`buildPackage` 在微信目标预算超限时抛 `EngineError('INVALID_ARGUMENT')`（`details.packagerCode = 'PACKAGE_BUDGET_EXCEEDED'`），不静默产出超限包。
- 体积是**按 bundle 声明的 `estimatedBytes` 估算**（`budget.estimated = true`、`basis = 'declared-estimatedBytes'`），不是实际文件字节测量；`remote` bundle 计入 `remoteBytes`，不计入平台整包 `totalBytes`。

## 微信平台事实来源与限制

| 事实 | 值 | 来源 | 核验/读取日期 |
|---|---|---|---|
| `game.json` 字段（子集） | `deviceOrientation` 默认 `'portrait'`，合法值 `portrait` / `landscape` / `landscapeLeft` / `landscapeRight`；`subpackages` 为对象数组（也接受 `subPackages` 拼写） | 本地镜像 `docs/vendor/wechat-minigame/minigame/dev/reference/configuration/app.md` | 镜像抓取 2026-12-15；读取整理 2026-12-16；**官方站点待复核** |
| `subpackages` 每项形状 | `{ name, root }`；`root` 可为目录（如 `stage1/`）或 JS 文件（如 `stage2.js`），目录根下 `game.js` 作为入口；未配置在 `subpackages` 中的目录/JS 会进主包 | 本地镜像 `docs/vendor/wechat-minigame/minigame/dev/guide/base-ability/subPackage/useSubPackage.md` | 镜像抓取 2026-12-15；读取整理 2026-12-16；**官方站点/真机待复核** |
| 独立分包字段 | `subpackages` 项可设 `"independent": true`；独立分包不能依赖主包和其他分包内容 | 本地镜像 `docs/vendor/wechat-minigame/minigame/dev/guide/base-ability/independent-sub-packages.md` | 镜像抓取 2026-12-15；读取整理 2026-12-16；**官方站点/真机待复核** |
| 分包包体限制 | 主包 **≤ 4MB**；整包（主包+全部分包）**≤ 30MB**；单个独立分包 **≤ 4MB**；单个普通分包**不限** | 本地镜像 `docs/vendor/wechat-minigame/minigame/dev/guide/base-ability/subPackage/useSubPackage.md`；`docs/platform/wechat-minigame.md` §5；`AGENTS.md` §6.1 | 镜像抓取 2026-12-15；读取整理 2026-12-16；**官方站点待复核** |
| 通用适配线 `game.js` | ≤ 2MB（更严约束，本切片不生成 `game.js`，仅记录常量 `WECHAT_PACKAGE_LIMITS.gameJsBytes`，不强制执行） | `AGENTS.md` §6.1 | 已在仓库登记 |

- 4MB / 30MB 按 `1MB = 1048576` 字节换算（镜像原文只写 `4M` / `30M`，换算口径待官方确认）。
- `root` 采用不带前导 `/` 的 `subpackages/<id>/`（镜像主文档示例 `stage1/` 不带前导 `/`；独立分包文档示例带前导 `/`，兼容性待官方/真机复核）。
- 未生成的字段（`networkTimeout`、`workers`、`openDataContext` 等）不在本切片配置范围内，不伪造默认值。
- **未做真机/微信开发者工具验证**；一切平台行为以实机为准（AGENTS.md 红线 9）。

## API

```ts
import {
  BUILD_TARGET_MATRIX,
  WECHAT_PACKAGE_LIMITS,
  resolveBuildTarget,
  planPackage,
  buildPackage,
} from '@ventogame/packager';

// 1) 解析目标（校验 targets 声明 / 组合矩阵 / 服务依赖）
const target = resolveBuildTarget(manifest, { platform: 'wechat', channel: 'wechat' });
// 或 { targetName: 'wechat' }（targetKey 为 targetName 的兼容别名）

// 2) 规划（预算超限只在 plan.budget.violations 中记录）
const plan = planPackage({ manifest, bundles, target });
// 也可直接传 { manifest, bundles, platform, channel }（内部调用 resolveBuildTarget）

// 3) 构建门禁（预算超限抛 EngineError；返回同样形状的 PackagePlan）
const built = buildPackage({ manifest, bundles, platform: 'wechat', channel: 'wechat' });
// built.artifacts['game.json'] / ['build-manifest.json'] / ['remote-bundles.json']
```

错误统一为 `@ventogame/core` 的 `EngineError`：

| code | 场景 |
|---|---|
| `INVALID_ARGUMENT` | manifest/target/bundle 字段非法、重复 id/路径、subpackage 规则冲突、preloadWith 自引用/环/跨 remote、预算超限（`buildPackage`） |
| `NOT_FOUND` | 目标未声明、bundle/subpackage/preloadWith 引用不存在 |
| `CAPABILITY_UNAVAILABLE` | 组合未实现/未登记、平台不满足项目 `services`、平台不支持分包 |

错误 `details.path` / `details.pointer` 给出位置，`hint` 给出可操作修复建议（含可用组合/可用 bundle 路径）。

## CLI `vento build`

```bash
# 按项目 targets 声明选择目标（缺省输出 builds/<targetName>）
bun run tools/cli/main.ts build --project <dir> --target wechat

# 按 platform/channel 匹配项目 targets 中声明条目
bun run tools/cli/main.ts build --project <dir> --platform browser --channel none

# 指定输出目录 / 只规划不写盘 / 机器可读输出
bun run tools/cli/main.ts build --project <dir> --target wechat --out builds/wechat-out --json
bun run tools/cli/main.ts build --project <dir> --target wechat --dry-run
```

- 读取项目走 agent-sdk Project API（`Project.open`），`bundles/*.bundle.json` 经 `bundle.schema.json` 校验；非法 JSON/Schema 直接报错退出非 0。
- 写出只针对 packager 生成的文本产物（`mkdir -p` + `writeFile`），不修改项目源文件；`--out` 指向项目根或源目录（`scenes/`、`bundles/` 等）会被拒绝。
- 退出码：`0` 成功 / `1` 校验/规划/预算/IO 失败 / `2` 用法错误（缺 `--target`/`--platform`、互斥参数、非法 `--out`）/ `3` 内部错误。
- `--json` 时 stdout 为单个 JSON envelope（`command: "build"`），错误在 `errors` 中；人类模式摘要/错误走 stdout/stderr（失败诊断在 stderr）。

## 限制与已知问题

- 不打包二进制资源、不复制 `assets/`、不生成 `game.js`、不编译 WGSL → GLSL；产物只是配置与清单。
- 不生成完整可运行的小游戏包，不支持微信开发者工具/真机执行。
- Android WebView、抖音小游戏、所有 Web 商业化渠道（adsense/poki/crazygames/...）未实现；只在矩阵中登记为未实现并给出错误。
- `wechat+wechat` 的 `ads` 能力为 fake SDK 等级 1，真机广告位/真实流量主未验证；其他平台服务（account/update/compliance/...）未实现。
- `specs/project.schema.json` 尚未声明 `targets`（见上"规格差异"）；CLI build 依赖临时 schema shim，`vento validate` 在该 spec 更新前会报 `SCHEMA_VIOLATION`。
- 微信包体限制来自本地镜像（抓取 2026-12-15，读取 2026-12-16），**未回官方站点复核**；`game.json` 字段同样待官方/真机复核。
