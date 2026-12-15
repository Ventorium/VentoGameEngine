# 微信小游戏官方文档镜像（本地参考）

> **性质**：第三方文档的本地快照，**仅供开发参考**，不是 VentoGame 的产物。
> 版权归腾讯所有，来源 https://developers.weixin.qq.com/minigame/dev/guide/
> 抓取时间：2026-12-15T03:15:18.570Z ｜ 页面数：1849（成功 1849） ｜ 体积：5.76 MB
> 抓取工具：`tools/fetch-wechat-docs.ts`（抓的是官方 Markdown 端点，非 HTML 解析）

## 用途与纪律

1. 这是**快照**，会过期。引用其中的数字前必须回到官方站点复核。
2. 平台事实的**结论**写在 `docs/platform/wechat-minigame.md`，本目录只是原始依据。
3. 重新抓取后，应复查 `docs/platform/wechat-minigame.md` 中被引用的事实是否仍成立。
4. 不要在本目录里编辑内容——重新抓取会覆盖。

## 更新方式

```bash
bun run tools/fetch-wechat-docs.ts            # 增量
bun run tools/fetch-wechat-docs.ts --force    # 全量重抓
bun run tools/fetch-wechat-docs.ts --dry-run  # 只看目录
```

## 目录分布

| 分类 | 页数 |
|---|---|
| `minigame/dev/wxcloud/reference-sdk-api` | 240 |
| `minigame/dev/api/media` | 146 |
| `minigame/dev/wxcloudrun/src` | 140 |
| `minigame/dev/api/device` | 132 |
| `minigame/dev/api/open-api` | 112 |
| `minigame/dev/wxcloud/guide` | 92 |
| `minigame/dev/guide/game-engine` | 89 |
| `minigame/dev/guide/open-ability` | 88 |
| `minigame/dev/api/base` | 72 |
| `minigame/dev/api/ad` | 67 |
| `minigame/dev/api/network` | 67 |
| `minigame/dev/api/ai` | 58 |
| `minigame/dev/api/file` | 54 |
| `minigame/dev/api/game-server-manager` | 54 |
| `minigame/dev/guide/performance` | 41 |
| `minigame/dev/api/share` | 25 |
| `minigame/dev/api/render` | 24 |
| `minigame/dev/guide/base-ability` | 23 |
| `minigame/dev/wxcloud/reference-http-api` | 23 |
| `minigame/dev/api/data-analysis` | 20 |
| `minigame/dev/api/game-recorder` | 20 |
| `minigame/dev/reference/api` | 19 |
| `minigame/dev/api/ui` | 17 |
| `minigame/dev/api/storage` | 16 |
| `minigame/dev/guide/runtime` | 15 |
| `minigame/dev/wxcloud/basis` | 13 |
| `minigame/dev/api/chattool` | 12 |
| `minigame/dev/api/worker` | 9 |
| `minigame/dev/wxcloud/reference` | 8 |
| `minigame/dev/api-backend/cloudbase` | 5 |
| `minigame/dev/api-backend/gamematch` | 5 |
| `minigame/dev/api-backend/midas-payment` | 5 |
| `minigame/dev/api/navigate` | 5 |
| `minigame/dev/wxcloud/billing` | 5 |
| `minigame/dev/api-backend/lock-step` | 4 |
| `minigame/dev/api/midas-payment` | 4 |
| `minigame/dev/guide/device` | 4 |
| `minigame/dev/minigame-testtool/Evaluation_Criteria` | 4 |
| `minigame/dev/api-backend/data` | 3 |
| `minigame/dev/api-backend/login` | 3 |
| `minigame/dev/api-backend/qr-code` | 3 |
| `minigame/dev/api-backend/wxa-sec-check` | 3 |
| `minigame/dev/api/offline-mode` | 3 |
| `minigame/dev/wxcloud/quick-start` | 3 |
| `minigame/dev/api-backend/access-token` | 2 |
| `minigame/dev/api-backend/safety-control-capability` | 2 |
| `minigame/dev/api-backend/updatable-message` | 2 |
| `minigame/dev/api-backend/url-link` | 2 |
| `minigame/dev/api-backend/url-scheme` | 2 |
| `minigame/dev/api/ext` | 2 |
| `minigame/dev/api/location` | 2 |
| `minigame/dev/api/util` | 2 |
| `minigame/dev/guide/develop` | 2 |
| `minigame/dev/guide/security` | 2 |
| `minigame/dev/minigame-testtool/api` | 2 |
| `minigame/analysis` | 1 |
| `minigame/design` | 1 |
| `minigame/dev/api-backend` | 1 |
| `minigame/dev/api-backend/data-analysis` | 1 |
| `minigame/dev/api-backend/internet` | 1 |
| `minigame/dev/api-backend/subscribe-message` | 1 |
| `minigame/dev/api` | 1 |
| `minigame/dev/devtools/audits` | 1 |
| `minigame/dev/devtools/ci` | 1 |
| `minigame/dev/devtools/cli` | 1 |
| `minigame/dev/devtools/codecompile` | 1 |
| `minigame/dev/devtools/codeprotect` | 1 |
| `minigame/dev/devtools/debug` | 1 |
| `minigame/dev/devtools/devtools` | 1 |
| `minigame/dev/devtools/different` | 1 |
| `minigame/dev/devtools/edit` | 1 |
| `minigame/dev/devtools/editorextensions` | 1 |
| `minigame/dev/devtools/ext` | 1 |
| `minigame/dev/devtools/ffmpeg` | 1 |
| `minigame/dev/devtools/git` | 1 |
| `minigame/dev/devtools/http` | 1 |
| `minigame/dev/devtools/memoryprotect` | 1 |
| `minigame/dev/devtools/merchant_callback` | 1 |
| `minigame/dev/devtools/minicode` | 1 |
| `minigame/dev/devtools/multiaccount` | 1 |
| `minigame/dev/devtools/mydev` | 1 |
| `minigame/dev/devtools/notsupport` | 1 |
| `minigame/dev/devtools/npm` | 1 |
| `minigame/dev/devtools/pc-dev` | 1 |
| `minigame/dev/devtools/periodic-data` | 1 |
| `minigame/dev/devtools/plugin` | 1 |
| `minigame/dev/devtools/prefetch-data` | 1 |
| `minigame/dev/devtools/profile` | 1 |
| `minigame/dev/devtools/projectconfig` | 1 |
| `minigame/dev/devtools/qywx-dev` | 1 |
| `minigame/dev/devtools/remote-debug` | 1 |
| `minigame/dev/devtools/remote-debug-v2` | 1 |
| `minigame/dev/devtools/sandbox` | 1 |
| `minigame/dev/devtools/search` | 1 |
| `minigame/dev/devtools/security_hardening_tool` | 1 |
| `minigame/dev/devtools/settings` | 1 |
| `minigame/dev/devtools/settings-sync` | 1 |
| `minigame/dev/devtools/shortcut` | 1 |
| `minigame/dev/devtools/sourcemap` | 1 |
| `minigame/dev/devtools/vulnerability` | 1 |
| `minigame/dev/devtools/wechatvcs` | 1 |
| `minigame/dev/guide` | 1 |
| `minigame/dev/minigame-testtool` | 1 |
| `minigame/dev/minigame-testtool/case` | 1 |
| `minigame/dev/minigame-testtool/conception` | 1 |
| `minigame/dev/minigame-testtool/cpuprofile` | 1 |
| `minigame/dev/minigame-testtool/faq` | 1 |
| `minigame/dev/minigame-testtool/frame` | 1 |
| `minigame/dev/minigame-testtool/game_inspector` | 1 |
| `minigame/dev/minigame-testtool/minigametest` | 1 |
| `minigame/dev/minigame-testtool/overview` | 1 |
| `minigame/dev/minigame-testtool/quick-start` | 1 |
| `minigame/dev/minigame-testtool/record` | 1 |
| `minigame/dev/minigame-testtool/report-instruction` | 1 |
| `minigame/dev/minigame-testtool/setup` | 1 |
| `minigame/dev/minigame-testtool/task-setting` | 1 |
| `minigame/dev/minigame-testtool/test_suite` | 1 |
| `minigame/dev/minigame-testtool/tutorial` | 1 |
| `minigame/dev/minigame-testtool/update_log` | 1 |
| `minigame/dev/reference` | 1 |
| `minigame/dev/reference/configuration` | 1 |
| `minigame/dev/reference/scene-list` | 1 |
| `minigame/dev/wxcloud` | 1 |
| `minigame/dev/wxcloud/HTTPCloudFunction` | 1 |
| `minigame/dev/wxcloud/Skills` | 1 |
| `minigame/introduction` | 1 |
| `minigame/product` | 1 |

## 与引擎实现直接相关的重点路径

| 主题 | 路径 |
|---|---|
| 运行时适配 / Canvas / WebGL | `minigame/dev/guide/runtime/` |
| Canvas API | `minigame/dev/api/render/canvas/` |
| WebGPU | `minigame/dev/api/render/gpu/`（若存在，见清单） |
| 渲染接口 | `minigame/dev/api/render/` |
| 分包加载 | `minigame/dev/guide/base-ability/sub-packages.html` |
| 文件系统 | `minigame/dev/guide/base-ability/file-system.html` |
| 音频 | `minigame/dev/api/media/audio/` |
| 广告 | `minigame/dev/api/ad/`、`minigame/dev/guide/open-ability/ad.html` |
| 登录 / 开放接口 | `minigame/dev/api/open-api/` |
| 支付 | `minigame/dev/api/midas-payment/`（见清单） |
| 性能 | `minigame/dev/guide/performance/` |
| 安全 / 反外挂 | `minigame/dev/guide/security/` |
| 引擎适配（官方对第三方引擎的说明） | `minigame/dev/guide/game-engine/` |
| game.json 配置 | `minigame/dev/reference/configuration/app.html` |
| 开发者工具 | `minigame/dev/devtools/` |
| 真机测试工具 | `minigame/dev/minigame-testtool/` |
| 服务端接口 | `minigame/dev/api-backend/` |

## 清单

完整 URL ↔ 本地文件对应关系见 `_manifest.json`。
