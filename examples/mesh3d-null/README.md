# mesh3d-null 示例

`@ventogame/renderer-3d` 最小端到端示例：3D 透视相机 → 内置网格（立方体 / 地面）与最小 glTF 2.0
三角形上传 → `MeshLitRenderer`（Lambert + ambient + emissive）→ RenderGraph + `NullGraphicsDevice`
提交一帧 → 打印确定性统计 → 显式释放全部资源。

## 运行

```bash
bun run examples/mesh3d-null/main.ts
```

- 需要构建期 naga 31.0.1 工具链（首次运行若 `dist/shaders/mesh-lit.*` 缺失会自动调用
  `buildEngineShaders()`；也可先运行 `bun run build:engine-shaders`）。
- 使用 `NullGraphicsDevice`：**不创建 GPU 上下文、不产生像素**，只验证逻辑 / API / 资源生命周期。
  真实像素 / 深度结果需要在浏览器 WebGPU / WebGL2 设备上另行验证（当前证据等级 1）。
- 示例读取 `assets/shaders/mesh-lit.wgsl` 的构建物（WGSL 单一事实来源）；不手写 GLSL。
- glTF 部分使用内存中的 `.gltf` JSON + `options.buffers` 注入外部 URI 字节（示例不读外部资产文件）。
- WebGL2 / GLSL ES 3.00 的 NDC / 深度约定尚未在真实双后端验证，详见包 README。
