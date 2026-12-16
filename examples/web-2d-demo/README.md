# VentoGame Web 2D Demo（示例页面）

`examples/web-2d-demo/` 是 P1 切片的浏览器示例（胶水层，不属于 `packages/**`）：
`BrowserPlatform` + `WebGL2GraphicsDevice` + 构建期生成的 sprite-batch GLSL + `OrthographicCamera2D` +
`SpriteBatch` + `RenderGraph` pass `scene` + `Engine` / `EngineRenderer` + `InputState` + PNG 截图。

- `index.html`：`<canvas id="game-canvas" width="320" height="180">`（CSS 640×360 居中），无外部资源、无手写 GLSL。
- `main.ts`：由 `tools/spikes/web-2d-demo/run.ts` 打包并注入 `__VENTO_SPRITE_SHADER__`（构建期 naga 生成物）；
  启动后暴露 `window.__VENTO_WEB_2D_DEMO__` 测试句柄，最终结果写入 `window.__VENTO_WEB_2D_DEMO_RESULT__`。
- 不能直接 `file://` 打开 `index.html`：需要先构建 shader + 打包 `main.ts`（`__VENTO_SPRITE_SHADER__`
  是打包期 define）。请使用驱动运行：

```bash
export PATH="$HOME/.bun/bin:$HOME/.cargo/bin:$PATH"
bun run tools/spikes/web-2d-demo/run.ts
```

完整使用方式、JSON 字段、检查清单、2026-12-16 实测结果、证据等级（level 2，不等于真机）与未覆盖项见
`tools/spikes/web-2d-demo/README.md`。

## 已知状态（2026-12-16）

本示例在真实 headless Chrome 159 上**27/27 检查通过，退出码 0**（证据等级 2，不等于手机 H5 / 真机）。
初测曾发现两个生产代码缺陷（19/27 通过），已同切片修复并加入回归测试：

1. `WebGL2GraphicsDevice` 的 buffer 跨 target 绑定（`ARRAY_BUFFER` vs `ELEMENT_ARRAY_BUFFER`）导致 `drawIndexed`
   报 `0x502`；修复为按 usage 维护每目标独立 GL buffer 副本（`tests/webgl2-buffer-targets.test.ts` 6 项）。
2. `OrthographicCamera2D` 投影 Y 符号与 naga 生成 GLSL 的 Y 翻转约定相反；修复相机矩阵与 ADR-0022
   （`tests/renderer-2d-camera.test.ts` 更新断言）。

最小复现、修复记录与实测像素见 `tools/spikes/web-2d-demo/README.md` §「2026-12-16 实测结论」。
