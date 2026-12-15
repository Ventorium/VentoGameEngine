# 抖音小游戏平台约束

> 状态：**部分已核验** ｜ 更新日期：2026-12-15
> ⚠️ 标注"待核验"的条目来自二手资料或未复核，**实现前必须以抖音官方文档复核**。
> 官方入口：https://developer.open-douyin.com/docs/resource/zh-CN/mini-game/

## 1. 已确认（官方文档）

| 事实 | 约束 |
|---|---|
| 运行环境是绑定了方法的 JavaScript VM，**没有 BOM 和 DOM API**，只有 `tt.*` 系列 API | 自写 Adapter，不依赖 DOM |
| 必要文件：`game.js`（入口）、`game.json`（配置）、`project.config.json`（工程配置） | `game-builder` 按平台分别生成 |
| `game.json` 含 `deviceOrientation`（`portrait` / `landscape`） | — |
| 从 H5 迁移需自行实现 `window` 对象兼容 | 不依赖 `window` |
| 只支持 JavaScript 编写 | 产物为 JS |
| **包内文件访问前须调用 `tt.mount_ttpkg_file(path)` 挂载到虚拟文件系统**（官方 Godot SDK 文档明确） | 包内资源读取路径与微信不同，Adapter 必须处理挂载 |
| 用户文件目录协议为 `ttfile://user`；`writeFile` / `unlink` **只能操作用户目录** | 路径协议与微信不同，**禁止硬编码** |
| 登录：`tt.login`（临时登录凭证）、`tt.checkSession`（登录态检查） | 凭证换 session 在服务端完成 |
| `tt.getUserProfile` **只能在 tap 事件回调中调用**，每次调用都会弹授权提示窗 | 不能在初始化时调用 |
| `tt.getEnvInfoSync` 获取环境信息 | 用于能力判断 |

## 2. 广告（本次新增核验，官方文档）

| 事实 | 约束 |
|---|---|
| `tt.createRewardedVideoAd({ adUnitId })`，基础库 **1.3.0+**，**同步方法，返回全局单例** | 与微信一致的单例语义 |
| 需先开通【流量主】（小游戏开发者后台 → 商业化 → 流量主），并创建广告位获取 ID | 项目需提前走流程 |
| 广告由客户端原生渲染，**覆盖在整个小游戏 Canvas 区域之上；观看期间暂停所有 JS 逻辑**，用户不能操作 | 引擎主循环需"外部挂起"状态 |
| **iOS 端广告播放与关闭会触发 `onShow` / `onHide`；安卓不会** | 适配层消化差异，业务无感 |
| 激励视频**目前仅支持竖屏**；横屏游戏展示时会**先切到竖屏** | 需处理朝向临时变化与安全区变化 |
| 每个用户每天可观看激励视频次数有限 | 展示前先判断是否拉取成功；**必须注册 `onError`** |
| 拉取：`videoAd.load()` / `onLoad` / `onError`；关闭：`onClose`；不需要时 `offLoad` / `offError` / `offClose` | 监听只注册一次，避免重复回调 |
| **再得广告（`multiton`）**：仅安卓抖音与抖音极速版；`multitonRewardMsg`（**单个文案 ≤ 7 字**）；`multitonRewardTimes`（**合法范围 1–4**）；`progressTip` 开启后展示"再看 N 个获得 xx" | 基础库 **2.74.0+** |
| 插屏 / 横幅 / 社交 / 更新 API | **待核验** |

## 3. 二手资料（**必须复核**）

| 说法 | 状态 |
|---|---|
| 主包 ≤ 4MB；整包 ≤ 20MB（不分包 ≤ 16MB） | 待核验（来源为第三方整理文档，非官方） |
| 分包键名大小写与微信不同（`subPackages`） | 待核验 |
| `canvasGetImageData` / `canvasPutImageData` 可能缺失（第三方兼容矩阵标注 unsupported） | 待核验 |
| `createOffscreenCanvas` / `canvasToTempFilePath` / `createCanvasContext` 可直连 | 待核验 |
| WASM 支持方式与限制 | **完全未知，必须核验** |
| **是否提供 WebGPU** | **未知，必须核验**（当前按 WebGL2 规划） |

> 原始方案中"抖音小游戏"的包体数字来自第三方仓库的整理文档，**不是抖音官方文档**。在 P5 阶段动手前必须逐条复核。

## 4. 对架构的影响（无论数字如何）

1. **Adapter 独立**：`packages/platform/douyin` 独立实现，不假设与微信 API 完全相同。
2. **game.json 按平台分别生成**：`game-builder` 不混写两端的分包键名。
3. **Capability 探测**：缺失能力返回 `CAPABILITY_UNAVAILABLE`，不静默降级。
4. **截图路径**：不能假设 `canvasGetImageData` 可用，优先 `toDataURL` / `readPixels`。
5. **WASM 加载器**：必须先核验抖音的 WASM 实例化方式，再决定是否复用微信加载器。
6. **包内文件挂载**：必须实现 `mount_ttpkg_file` 流程，与微信的只读路径方案分开。
7. **广告挂起**：主循环需处理广告期间 JS 暂停、iOS/Android 的 `onShow`/`onHide` 差异、横竖屏切换。
8. **登录**：`getUserProfile` 只能在 tap 回调中调用，账号流程不能放在初始化阶段。

## 5. 待核验清单

- [ ] 官方 API 文档全量梳理（Canvas / WebGL / 输入 / 音频 / 文件 / 网络 / 生命周期 / 分包 / WASM）
- [ ] 包体限制（主包 / 分包 / 整包）
- [ ] 分包配置字段名与格式
- [ ] WebGL2 支持情况
- [ ] **WebGPU 支持情况**
- [ ] WASM 实例化方式（是否同样只支持路径实例化）
- [ ] 音频能力（是否有 InnerAudio / WebAudio 双轨）
- [ ] 文件系统与存储配额（`ttfile://user` 配额）
- [ ] 插屏 / 横幅广告 API 与限制
- [ ] 更新机制（是否存在 `tt.getUpdateManager`）
- [ ] 社交能力（分享 / 排行榜 / 关系链）
- [ ] 实名认证与防沉迷接入方式
- [ ] 开发者工具与真机差异
- [ ] 是否有类似 iOS 高性能模式的机制
