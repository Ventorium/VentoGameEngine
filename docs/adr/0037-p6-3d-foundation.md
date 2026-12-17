# ADR-0037：P6 3D 渲染基础（`@ventogame/renderer-3d`）

- 状态：已生效（等级 1：Null/fake GL/WebGPU 单测；真实浏览器/双后端像素未验证）
- 日期：2026-12-16
- 相关：[07-graphics-abstraction.md](../architecture/07-graphics-abstraction.md)、[01-render-target.md](../architecture/01-render-target.md)、[ADR-0019](0019-renderer-l0-draw-contract.md)、[ADR-0026](0026-cross-backend-2d-coordinates-and-webgpu-device-semantics.md)

## 背景

P6 要求 3D Runtime：Mesh / Material / glTF / 透视相机 / 光照 / 阴影 / 骨骼动画 / 2D+3D 混合场景，验收为可在武侠 Demo 加入 3D 场景与 3D 人物；L2 特性（Compute 剔除 / GPU 蒙皮 / GPU 粒子）必须同时有 CPU 降级。本切片先落地 3D 数学/相机/Mesh/材质方向光/最小 glTF 2.0 网格/深度管线渲染器和 Null 示例，作为后续纹理/阴影/蒙皮/动画/混合的基础；证据等级 1，不声称双后端或真机验证。

## 决策

### 1. `@ventogame/renderer-3d` 包边界

- 依赖仅 `@ventogame/core`、`@ventogame/graphics`（渲染器只依赖统一 Renderer API；不依赖 renderer-2d/rpg/platform/channel/Node/DOM，无后端名分支，无 wall clock/random，无第三方）。
- 文件：`math3d.ts`、`validation.ts`、`mesh.ts`、`material.ts`、`shader.ts`、`renderer.ts`、`gltf.ts`、`index.ts`；WGSL 资产 `assets/shaders/mesh-lit.wgsl` 由 `bun run build:engine-shaders` 构建期 naga 31.0.1 生成 GLSL ES 3.00 + meta（不手写 GLSL、不运行时转译）；`tests/mipmap-blit-wgsl.test.ts` 预期输出列表新增 3 个 mesh-lit 文件。
- 示例 `examples/mesh3d-null`：NullGraphicsDevice + 构建期 shader 产物，box/plane + 最小 glTF + 相机/方向光/环境光，提交一帧并输出 draw/资源统计；Null 不代表像素/真实驱动。

### 2. 数学与相机约定

- 右手系、Y-up、相机沿局部 -Z；角度弧度；`Mat4 = Float32Array(16)` **列主序**与 WGSL `mat4x4<f32>` 一致；`mat4Multiply(a,b)` 先 b 后 a；TRS = T*R*S；Vec3/Quat 函数不修改输入；`mat4Invert` 奇异返回 `null`；非法输入 `EngineError('INVALID_ARGUMENT')` 带 hint，不静默 clamp/不产生 NaN。
- `mat4Perspective(fovY, aspect, near, far)` 采用 **WebGPU 风格 NDC z∈[0,1]**（near→0，far→1）；`mat4LookAt` 右手系、eye==target 或 up 共线报 `INVALID_ARGUMENT`；`computeNormalMatrix` 左上 3×3 逆转置嵌入 4×4（奇异 det≤1e-12 抛错）；`PerspectiveCamera3D` 缺省 pos `[0,0,3]`/target `[0,0,0]`/up `[0,1,0]`/fovY π/3/aspect 16/9/near 0.1/far 100，getter/setter 原子校验，`resize(w,h)`，矩阵返回副本。
- **跨后端深度/屏幕朝向限制（重要）**：本切片数学与 WGSL 统一采用 WebGPU NDC z∈[0,1]，渲染器/着色器不按后端名分支、无运行时 z 重映射；构建期 naga 为 GLSL 生成 `gl_Position.yz = vec2(-gl_Position.y, gl_Position.z * 2.0 - gl_Position.w);`（翻转 y 并把 z 映射到 GL [-1,1]），其是否符合引擎 3D 屏幕朝向/深度约定**尚未在真实 WebGPU+WebGL2 双后端验证**；后续需 ADR/引擎层统一处理并在真实双后端做像素/深度验证（写入 README 与遗留）。

### 3. Mesh 与 GPU 资源

- 交错顶点格式：stride 32 B / 8 floats，槽位 0 `stepMode:'vertex'`：location0 position `float32x3` offset0、location1 normal `float32x3` offset12、location2 uv `float32x2` offset24（缺失补 0）；CCW 正面、缺省 `cullMode:'back'`。
- `MeshData` 校验（有限值/长度/索引范围/三角形列表）；缺失法线面积加权平滑计算（退化回退 `[0,1,0]`）；内置 `createBoxMesh`（24 顶点/36 索引/12 三角形硬边）、`createPlaneMesh`（XZ +Y 法线可细分）、`createQuadMesh`（XY +Z）；不修改输入。
- `uploadMesh(device, data, {label?, indexFormat?})`：vertex buffer `usage:['vertex']` + index buffer `usage:['index']`（Uint16/Uint32 自动或显式匹配否则 `INVALID_ARGUMENT`）；失败逆序销毁已建缓冲并重抛原错误；`dispose()` 幂等销毁自有缓冲、不拥有 device；已 dispose 使用抛 `INVALID_STATE`。

### 4. 着色器/UBO/光照/渲染器

- WGSL `mesh-lit.wgsl`（入口 `vs_main`/`fs_main`）：`@group(0) @binding(0) SceneGlobals`（128 B：`viewProjection` mat4@0、`cameraPosition` vec4@64、`lightDirection` vec4@80（归一化，w=0，表面→光源）、`lightColor` vec4@96、`ambientColor` vec4@112）、`@group(1) @binding(0) ObjectUniforms`（160 B：`model` mat4@0、`normalMatrix` mat4@64、`baseColor` vec4@128、`params` vec4@144（x=emissive））；无纹理/采样器；显式小端打包 `packSceneUniforms`/`packObjectUniforms` 与布局常量。
- 光照公式（WGSL 与 CPU `computeLambertColor` 一致）：`N=normalize(worldNormal)`、`L=normalize(lightDirection)`、`diffuse=max(dot(N,L),0)`、`lighting=ambient+lightColor*diffuse`、`rgb=clamp(baseColor.rgb*lighting+baseColor.rgb*emissive,0,1)`、`a=clamp(baseColor.a,0,1)`。
- `meshLitShaderFromGenerated(meta, files)` 组装 naga 产出的 GLSL 变体并校验 bindings 恰为 group0/binding0 + group1/binding0、无纹理；`meshLitShaderFromWgsl(code)` 引用调用方 WGSL；不嵌入手写 GLSL。
- `MeshLitRenderer`：pipeline（triangle-list、MESH_VERTEX_LAYOUT、depthTest/depthWrite 默认 true、blend 默认 none、cull back、colorFormat 默认 RGBA8、depthFormat 默认 Depth24 或 null 关闭深度）；构造检查设备 limits（bind groups≥2、uniform block≥160、stride≥32）不足 `CAPABILITY_UNAVAILABLE`，失败逆序清理；场景 UBO/BindGroup + 对象 UBO 池按需增长复用（不每帧分配，超过 `maxObjects` 默认 256 在写 GPU 前 `INVALID_ARGUMENT`）；`render(pass, scene, objects)` 完整校验→写场景 UBO 一次→逐对象写 UBO+绑定+drawIndexed→返回 `{objects,drawCalls,vertices,triangles,uniformUploads}`；`getStats()`、幂等 `dispose()`（只销毁自有资源，不销毁调用方 Mesh/device；dispose 后 render `INVALID_STATE`）。
- 最小 glTF 2.0/GLB 加载器（`gltf.ts`，纯 TS 无 fs/网络/DOM/TextDecoder/atob/Buffer/第三方）：`parseGltfJson`/`parseGlb`/`loadGltf`/`parseGltf`；GLB 头/长度/chunk 类型顺序/对齐/截断/UTF-8；buffer 来源 GLB BIN、base64 data URI、`options.buffers[uri]` 注入（外部 URI 未注入 `CAPABILITY_UNAVAILABLE`）；accessors/bufferViews 越界/对齐/stride 校验，拒绝 sparse；仅 TRIANGLES mode 4，POSITION 必填/NORMAL/TEXCOORD_0；索引可选自动生成；节点 TRS/matrix 互斥、多父/循环/自引用/越界/零四元数拒绝，输出世界矩阵/法线矩阵；材质仅 `baseColorFactor`；拒绝纹理/alphaMode!=OPAQUE/doubleSided/emissive/扩展/skins/animations/morph/Draco/量化等并在 `details.path`/`feature` 标注；错误带 hint。

### 5. 验证与限制

- 实际运行：`bun run build:engine-shaders`（5 源含 mesh-lit，exit 0）；`bunx tsc -p packages/renderer-3d/tsconfig.json --noEmit` exit 0；`bun test tests/renderer-3d-*.test.ts tests/gltf-*.test.ts` **70 pass / 0 fail**；含 mipmap-blit-wgsl 79 pass；`bun run examples/mesh3d-null/main.ts` exit 0（Null 一帧 3 objects / 3 drawCalls / 31 vertices / 15 triangles / uniformUploads 4，释放后 0 resources/0 render targets）；全量 `bun test` **3133 pass / 0 fail（162 文件）**、`bun run typecheck` exit 0（截至本 ADR 落地时）。
- **等级 1**：NullGraphicsDevice、FakeWebGL2Context + 真实 WebGL2GraphicsDevice（构建期真实 naga GLSL/meta）、FakeWebGPUDevice + 真实 WebGPUDevice（记录描述符/调用）与 CPU 数学/glTF 测试；**未做真实浏览器 WebGPU/WebGL2 像素、深度、朝向验证**；fake/Null 通过不等于真实驱动/真机通过。
- 未实现：纹理/PBR/高光/阴影、骨骼/蒙皮/动画/morph、Draco/meshopt/量化扩展、外部 glTF URI 文件/网络加载（仅字节注入）、透明排序、CPU 视锥剔除、实例化、2D+3D 混合排序、性能基准；glTF `extras` 忽略、metallic/roughness 忽略；对象 UBO 槽位不回收（dispose 统一释放）。

## 后续

- 真实浏览器 WebGPU+WebGL2 3D 深度/朝向/像素验证与统一 z 约定（必要时 ADR）；纹理/材质/阴影贴图、骨骼蒙皮/动画、2D+3D 混合场景与渲染排序；把 3D 场景/人物加入武侠 Demo（P6 验收）；L2 Compute 剔除/GPU 蒙皮/GPU 粒子及 CPU 降级；性能基准与真机验证。
