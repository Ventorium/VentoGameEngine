# `@ventogame/renderer-3d`

P6「3D 渲染基础」首个垂直切片：**3D 数学 / 透视相机、Mesh 顶点布局与 GPU 上传、受光材质与
Lambert 光照、WGSL 单一事实来源的 `mesh-lit` 着色器、`MeshLitRenderer` 深度管线、最小 glTF 2.0
（`.gltf` / `.glb`）网格加载器**。

本包是渲染器层模块：只依赖 `@ventogame/core` 与 `@ventogame/graphics`，所有 GPU 操作都经统一
`GraphicsDevice` API；不按后端名分支，不直接调用 GL / WebGPU API，不包含 DOM / Node / 文件系统 /
网络 / 墙钟 / 随机 / 平台 / 渠道 / RPG 业务代码，不嵌入 GLSL，不做运行时着色器转译。

## 目录结构

```
packages/renderer-3d/
├── package.json
├── tsconfig.json
├── README.md
└── src/
    ├── index.ts        # 公共 API barrel
    ├── validation.ts   # EngineError('INVALID_ARGUMENT') helper 与数值校验
    ├── math3d.ts       # Vec3 / Quat / Mat4 / 透视投影 / lookAt / 法线矩阵 / PerspectiveCamera3D
    ├── mesh.ts         # MeshData 校验、法线/包围盒、内置 Box/Plane/Quad、MESH_VERTEX_LAYOUT、uploadMesh
    ├── material.ts     # MeshLitMaterial、SceneGlobals / ObjectUniforms 打包、Lambert CPU 对照
    ├── shader.ts       # meshLitShaderFromGenerated / meshLitShaderFromWgsl / normalizeMeshLitShader
    ├── renderer.ts     # MeshLitRenderer、MeshLitScene / MeshLitObject / 统计
    └── gltf.ts         # 最小 glTF 2.0 / GLB 加载器（纯 CPU、无 I/O）
```

相关资产：`assets/shaders/mesh-lit.wgsl`（WGSL 单一事实来源；构建期由 naga 31.0.1 生成 GLSL ES 3.00
与 meta，见 `tools/build-engine-shaders.ts` / `bun run build:engine-shaders`）。

## 对外 API（TypeScript）

### 数学与相机（`math3d.ts`）

- 类型：`Vec3 = readonly [number, number, number]`、`Quat = readonly [x,y,z,w]`、
  `Mat4 = Float32Array`（16 个 float，**列主序**）。
- Vec3：`vec3`、`vec3Add`、`vec3Sub`、`vec3Scale`、`vec3Negate`、`vec3Dot`、`vec3Cross`、
  `vec3LengthSquared`、`vec3Length`、`vec3Normalize`、`vec3Lerp`。
- Quat（Hamilton，`q = qz * qy * qx` 的欧拉角顺序）：`quatIdentity`、`quatNormalize`、
  `quatFromAxisAngle`、`quatFromEuler`、`quatMultiply`、`quatConjugate`、`quatRotateVec3`、`quatToMat4`。
- Mat4：`mat4Identity`、`mat4Translation`、`mat4Scale`、`mat4RotationX/Y/Z`、`mat4Multiply`、
  `mat4Transpose`、`mat4Invert`（奇异返回 `null`）、`mat4Perspective`、`mat4LookAt`、
  `mat4Compose` / `mat4FromTRS`、`mat4TransformPoint`（含 w 除法）、`mat4TransformDirection`、
  `computeNormalMatrix`。
- 相机：`PerspectiveCamera3D`（options：`position` 缺省 `[0,0,3]`、`target` 缺省 `[0,0,0]`、
  `up` 缺省 `[0,1,0]`、`fovY` **弧度**缺省 `Math.PI / 3`、`aspect` 缺省 `16 / 9`、`near` 0.1、
  `far` 100；setter 原子校验；`lookAt` / `resize` / `setPosition` / `setTarget` / `setUp`；
  `getViewMatrix()` / `getProjectionMatrix()` / `getViewProjectionMatrix()` 与 `view` / `projection` /
  `viewProjection` getter 每次返回新 `Float32Array`）。

### Mesh 与上传（`mesh.ts`）

- 常量：`MESH_VERTEX_STRIDE_BYTES = 32`、`MESH_VERTEX_FLOATS = 8`、`MESH_POSITION_OFFSET_BYTES = 0`、
  `MESH_NORMAL_OFFSET_BYTES = 12`、`MESH_UV_OFFSET_BYTES = 24`、`MESH_VERTEX_LAYOUT`。
- 数据：`MeshDataInput`、`MeshData`、`MeshBounds`、`createMeshData` / `validateMeshData`、
  `computeMeshBounds`、`computeVertexNormals`（面积加权平滑法线，退化回退 `[0,1,0]`）。
- 内置几何：`createBoxMesh({ width?, height?, depth? })`（24 顶点 / 12 三角形硬边，默认 1×1×1）、
  `createPlaneMesh({ width?, depth?, segments?, segmentsX?, segmentsZ? })`（XZ 平面 y=0 法线 +Y）、
  `createQuadMesh({ width?, height? })`（XY 平面法线 +Z）。
- GPU：`uploadMesh(device, data, { label?, indexFormat? })` → `MeshGpuResource`
  （`vertexBuffer` / `indexBuffer` / `indexFormat` / `vertexCount` / `triangleCount` / `bounds` /
  `vertexBytes` / `indexBytes` / `totalBytes` / `strideBytes` / `label` / `disposed`；`dispose()` 幂等；
  `assertUsable()`）。

### 材质、光照与 UBO（`material.ts`）

- 类型：`RGB`、`RGBA`、`MeshLitMaterial { baseColor?: RGBA; emissive?: number }`（`LitMaterialDesc` 别名）、
  `ResolvedMeshLitMaterial`、`resolveMeshLitMaterial`、`SceneUniformData`、`ObjectUniformData`。
- 打包：`packSceneUniforms` / `packObjectUniforms`（显式小端 `DataView.setFloat32(...)`，返回
  `Uint8Array`），布局常量 `SCENE_GLOBALS_BYTES = 128`、`OBJECT_UNIFORMS_BYTES = 160`、
  `SCENE_GLOBALS_LAYOUT`、`OBJECT_UNIFORMS_LAYOUT`、`SCENE_GLOBALS_BINDING`、`OBJECT_UNIFORMS_BINDING`。
- CPU 对照：`computeLambertColor`（与 WGSL 公式一致，供测试 / 工具）。

### 着色器 helper（`shader.ts`）

- `MeshLitShader { language, vertexCode, fragmentCode, vertexBindings?, fragmentBindings?,
  vertexEntryPoint, fragmentEntryPoint }`。
- `meshLitShaderFromGenerated(meta, files)`：构建期 naga `*.meta.json` + `stage.file` GLSL 文本 →
  `language: 'glsl-es-300'` 变体（不读文件系统）。
- `meshLitShaderFromWgsl(code, options?)`：引用调用方传入的 WGSL 文本（`vertex` / `fragment` 共用
  同一份代码，入口点缺省 `vs_main` / `fs_main`），不在本包嵌入 WGSL。
- `normalizeMeshLitShader`：校验字段与固定绑定布局（GLSL 变体必须携带 meta）。

### 渲染器（`renderer.ts`）

- `MeshLitRenderer(device, options)`，options：`{ shader, label? = 'mesh-lit', colorFormat? = 'RGBA8',
  depthFormat? = 'Depth24' | null, blend? = 'none', cullMode? = 'back', maxObjects? = 256 }`。
  - `depthFormat: null` 时关闭 `depthTest` / `depthWrite`；非空时 `depthTest = depthWrite = true`。
  - 构造期检查设备限制：`maxBindGroups >= 2`、`maxUniformBlockSize >= 160`、
    `maxVertexBufferArrayStride >= 32`，不足报 `CAPABILITY_UNAVAILABLE`。
- `render(pass, scene, objects)` → `MeshRenderStats { objects, drawCalls, vertices, triangles,
  uniformUploads }`；`getStats()` → 累计 `+ renderCalls, disposed`；`dispose()` 幂等。
- 类型：`MeshLitScene { camera: PerspectiveCamera3D; light: DirectionalLight; ambient: AmbientLight }`、
  `DirectionalLight { direction: Vec3; color: RGB }`（`direction` 是**从表面指向光源**的方向）、
  `AmbientLight { color: RGB }`、`MeshLitObject { mesh: MeshGpuResource; material?; transform?;
  model? }`、`MeshTransform { position?, rotation?, scale? }`、`MeshRenderStats`、
  `MeshRendererStats`、`MeshLitRendererOptions`。
- 辅助：`sceneUniformDataFromScene`、`sceneUniformBytesFromScene`、`objectUniformBytes`。

### glTF 2.0 加载器（`gltf.ts`）

- `parseGltfJson(json, options?)`、`parseGlb(bytes, options?)`、`loadGltf(input, options?)`（别名
  `parseGltf`）；`ParseGltfOptions { buffers?: Record<string, ArrayBuffer | ArrayBufferView> }`。
- 输出：`GltfAsset { version: '2.0'; generator?; sceneIndex; nodes; meshes; instances; materials }`；
  `GltfNode`（`index / name? / parentIndex / children / meshIndex / localMatrix / worldMatrix`）、
  `GltfMesh { name?; primitives }`、`GltfPrimitive { mode: 4; materialIndex; mesh: MeshData }`、
  `GltfInstance { nodeIndex; name?; meshIndex; primitiveIndex; materialIndex; worldMatrix; normalMatrix }`、
  `GltfMaterial { name?; baseColorFactor }`。

## 数学约定

- **世界坐标**：右手系、**Y 向上**；相机沿局部 **-Z** 方向观察；角度均为**弧度**。
- **矩阵**：列主序 `Float32Array(16)`，与 WGSL `mat4x4<f32>` 内存布局一致；`clip = M * vec4(p, 1)`；
  组合 `T * R * S`（先缩放、再旋转、再平移）；`mat4Multiply(a, b)` 表示先 `b` 后 `a`。
- **法线矩阵**：模型矩阵左上 3x3 的逆转置，嵌入 4x4（末行 / 末列 `0,0,0,1`）；支持非均匀缩放。
  模型 3x3 奇异（如零缩放）抛 `INVALID_ARGUMENT`。
- **NDC 与深度**：采用 **WebGPU 风格 NDC**：x/y ∈ [-1,1]、**z ∈ [0,1]**（near → 0，far → 1）；
  透视矩阵 `m[0] = f / aspect`、`m[5] = f`、`m[10] = far / (near - far)`、`m[11] = -1`、
  `m[14] = far * near / (near - far)`、`m[15] = 0`（`f = 1 / tan(fovY / 2)`），`w_clip = -z_eye`。
- **lookAt**：右手系观察矩阵；`eye === target` 或 `up` 与视线共线（`|forward × up|² <= 1e-12`）
  抛 `INVALID_ARGUMENT`；相机 setter 失败时不改变现有状态。
- **非法输入**：非有限数字、零向量归一化、零四元数归一化、`fovY` 不在 `(0, π)`、非正 aspect /
  near、`far <= near`、非法数组长度等一律抛 `EngineError('INVALID_ARGUMENT')` 并带 hint，不静默
  clamp / 不产生 NaN。`mat4Invert` 对奇异矩阵返回 `null`（不抛错）。

> **WebGL2 / GLSL ES 3.00 限制（未真实验证）**：本切片数学与 WGSL 统一使用 WebGPU 风格 NDC z ∈ [0,1]，
> 且渲染器与着色器**不按后端名分支、不做运行时 Z 重映射**。构建期 naga 31.0.1 为 GLSL 生成时会附加
> 坐标空间调整（`gl_Position.yz = vec2(-gl_Position.y, gl_Position.z * 2.0 - gl_Position.w);`），
> 这会把 y 翻转并把 z 从 `[0,1]` 映射到 GL 的 `[-1,1]`；但它是否正确匹配引擎 3D 的屏幕朝向 / 深度
> 约定**尚未在真实双后端（WebGPU + WebGL2）做像素级 / 深度测试验证**。后续需要在引擎层确定统一的
> 跨后端 clip/depth 约定（ADR）并补充真实设备验证；当前证据等级仅为 fake / Null 设备（见下）。

## 顶点格式与布局（`mesh-lit`）

交错单顶点缓冲，slot 0，`stepMode: 'vertex'`，stride **32 字节**（8 个 float32）：

| shaderLocation | 语义 | 格式 | 字节偏移 | 来源 |
|---|---|---|---|---|
| 0 | position | `float32x3` | 0 | `MeshData.positions` |
| 1 | normal | `float32x3` | 12 | `MeshData.normals`（缺失时计算平滑法线） |
| 2 | uv | `float32x2` | 24 | `MeshData.uvs`（缺失上传 0,0） |

索引缓冲 `usage: ['index']`，格式按 `indices` TypedArray 自动判定（`Uint16Array` → `uint16`，
`Uint32Array` → `uint32`）；`uploadMesh` 的显式 `indexFormat` 与数组类型不一致报 `INVALID_ARGUMENT`。
正交 / 透视三角形列表按 **CCW** 为正面；默认 `cullMode: 'back'`。

## Uniform 布局（与 `mesh-lit.wgsl` std140 完全一致，小端显式打包）

`SceneGlobals`（group 0 binding 0，**128 字节**）：

| 字节偏移 | 字段 | 类型 | 说明 |
|---|---|---|---|
| 0 | `viewProjection` | mat4x4<f32> | `projection * view`（列主序） |
| 64 | `cameraPosition` | vec4<f32> | xyz 世界坐标，w = 1 |
| 80 | `lightDirection` | vec4<f32> | 单位向量，**从表面指向光源**，w = 0 |
| 96 | `lightColor` | vec4<f32> | 线性 RGB，w = 1 |
| 112 | `ambientColor` | vec4<f32> | 线性 RGB，w = 1 |

`ObjectUniforms`（group 1 binding 0，**160 字节**）：

| 字节偏移 | 字段 | 类型 | 说明 |
|---|---|---|---|
| 0 | `model` | mat4x4<f32> | 世界模型矩阵（列主序） |
| 64 | `normalMatrix` | mat4x4<f32> | 左上 3x3 逆转置，末行/末列 0,0,0,1 |
| 128 | `baseColor` | vec4<f32> | 线性 RGBA；RGB/A 输出时 clamp 到 [0,1] |
| 144 | `params` | vec4<f32> | x = emissive 标量；y/z/w 保留写 0 |

光照公式（WGSL 与 `computeLambertColor` 完全一致）：

```
N = normalize(worldNormal)
L = normalize(lightDirection)      // 表面 → 光源
diffuse = max(dot(N, L), 0)
lighting = ambientColor + lightColor * diffuse
rgb = clamp(baseColor.rgb * lighting + baseColor.rgb * emissive, 0, 1)
a   = clamp(baseColor.a, 0, 1)
```

无高光 / 无纹理 / 无 PBR / 无阴影（P6 切片范围）。

## MeshLitRenderer 行为与资源所有权

- 构造：创建 vertex / fragment shader、`scene-layout`（group 0 binding 0 uniform-buffer）、
  `object-layout`（group 1 binding 0 uniform-buffer）、depth pipeline（`primitive: 'triangle-list'`、
  `vertexBuffers: [MESH_VERTEX_LAYOUT]`、`sampleCount: 1`）、场景 UBO（128B `usage:['uniform']`）与
  场景 BindGroup。构造失败逆序销毁已创建句柄并重抛原错误。
- 渲染：先完整校验 scene / objects / 材质 / 模型矩阵与法线矩阵，再按需扩容对象池，最后上传场景
  UBO（每次调用 1 次）与逐对象 UBO（每对象 1 次）并 `setPipeline` / `setBindGroup(0, scene)` /
  逐对象 `setBindGroup(1, objectSlot)` / `setVertexBuffer(0, mesh.vertexBuffer)` /
  `setIndexBuffer(mesh.indexBuffer, mesh.indexFormat)` / `drawIndexed(triangleCount * 3, 1, 0, 0, 0)`。
  校验失败不会写入 GPU 或发出半帧命令。
- 对象池：每个对象槽位 1 个 160B UBO + 1 个 BindGroup，按需创建并复用（最多 `maxObjects` 个），
  不在每帧重复分配；单帧对象数超过 `maxObjects` 抛 `INVALID_ARGUMENT`（`details: { maxObjects,
  requested }`），不静默截断。`objects` 为空时只校验场景并返回全零统计（不写 GPU、不更新累计
  `renderCalls`）。
- 错误：网格已 dispose → `INVALID_STATE`；`model` 与 `transform` 同时提供 → `INVALID_ARGUMENT`；
  零/奇异缩放导致法线矩阵不可逆 → `INVALID_ARGUMENT`；渲染器 dispose 后 `render` →
  `INVALID_STATE`（`getStats()` 仍可读，`disposed` 为 `true`）；设备限制不足 → `CAPABILITY_UNAVAILABLE`。
- 所有权：`MeshLitRenderer` 拥有自己的 shader / layout / pipeline / bind group / UBO，**不销毁**
  调用方 `MeshGpuResource`，也不销毁 `GraphicsDevice`；`dispose()` 幂等且逆序销毁全部自有句柄，
  单个销毁失败会继续尝试其余句柄后重抛第一个错误。
- 统计：`render()` 返回本次 `{ objects, drawCalls, vertices, triangles, uniformUploads }`
  （`uniformUploads = 1 + objects`）；`getStats()` 返回累计 `renderCalls / objects / drawCalls /
  vertices / triangles / uniformUploads / disposed`。

## 最小 glTF 2.0 / GLB 支持范围

**支持**：

- `.gltf` JSON（字符串或对象）与 `.glb`（magic `glTF`、version 2、总长度一致；首个 JSON chunk
  0x4E4F534A，可选第二 BIN chunk 0x004E4942；chunk 4 字节对齐 / 截断 / 类型 / UTF-8 / JSON 解析校验；
  未知 chunk 拒绝）。
- buffers：GLB BIN chunk（buffer 0 无 uri）、base64 `data:` URI、或调用方通过
  `options.buffers[uri]` 注入的 `ArrayBuffer | ArrayBufferView`。**不读取文件系统 / 网络**；未注入的
  外部 URI 抛 `CAPABILITY_UNAVAILABLE` 并带 `details.path`。
- bufferViews：`buffer / byteOffset / byteLength / byteStride`（4 字节对齐、<= 252、>= 元素大小）；
  accessors：`bufferView / byteOffset / componentType / count / type / normalized`，范围与对齐校验。
- mesh primitives：仅 `mode = 4`（TRIANGLES）；`attributes` 仅 `POSITION`（必填，FLOAT 5126 VEC3）、
  `NORMAL`（FLOAT 5126 VEC3）、`TEXCOORD_0`（FLOAT 5126 VEC2）；`indices` 可选（无索引时按顺序
  生成，顶点数必须为 3 的倍数；`UNSIGNED_BYTE` 5121 / `UNSIGNED_SHORT` 5123 / `UNSIGNED_INT`
  5125；Uint32 保持 `Uint32Array`）；索引值必须 < vertexCount；法线缺失时计算平滑法线。
- nodes：`children` 森林层次、TRS（`translation` / `rotation` [x,y,z,w] / `scale`）或 `matrix`
  （16 个列主序数字，互斥）；多父 / 循环 / 自引用 / 重复子节点 / 越界 / 零四元数拒绝；输出每节点
  `localMatrix`、`worldMatrix` 与 `parentIndex`。
- scenes：`scene` 选择（缺省 scenes[0]；无 scenes 时取全部无父节点根节点）；校验 scene 索引、
  节点索引、重复、根节点不能有父节点；按前序遍历为每个节点引用的 mesh 的每个 primitive 生成
  `GltfInstance`（含 `worldMatrix` 与 `normalMatrix`，共享 mesh 生成多实例）。
- materials：最小 `name?` 与 `pbrMetallicRoughness.baseColorFactor`（缺省 [1,1,1,1]，4 个 [0,1]
  有限数字）；忽略 `metallicFactor` / `roughnessFactor`；`emissiveFactor: [0,0,0]`、
  `alphaMode: 'OPAQUE'`、`doubleSided: false` 允许。

**明确不支持（`CAPABILITY_UNAVAILABLE` + `details.path` / `feature` + hint）**：

- 纹理 / 采样器 / 材质贴图（`baseColorTexture`、`metallicRoughnessTexture`、`normalTexture`、
  `occlusionTexture`、`emissiveTexture`）；`alphaMode` 非 `OPAQUE`；`doubleSided: true`；非零
  `emissiveFactor`；材质 / 网格 / 图元 / 节点扩展；`extensionsUsed` / `extensionsRequired` 任何条目；
- `skins`（骨骼 / `JOINTS_0` / `WEIGHTS_0` / node.skin）、`animations`、morph targets / weights；
- sparse accessors、`normalized: true` 顶点属性、未知 / 不支持的 `componentType` 用于属性或索引
  （例如 POSITION 用整数类型）；
- 非 `mode = 4` 图元（LINES / POINTS / STRIP / FAN）；
- 外部文件 / 网络 buffer URI（未通过 `options.buffers` 提供时）。

**错误约定**：格式 / 越界 / 类型 / 结构错误 `EngineError('INVALID_ARGUMENT')`，`details.path` 指向
文档路径（如 `accessors[0].bufferView`、`meshes[0].primitives[0].indices`、`buffers[0].uri`），
`hint` 非空；不支持特性 `CAPABILITY_UNAVAILABLE`，`details: { path, feature }`。输入 JSON / 字节 /
`options.buffers` 不被修改；输出确定；不使用 `TextDecoder` / `atob` / Node `Buffer` / fs / 网络。

## 已知限制与未完成项

- **证据等级 1**：全部测试基于 `NullGraphicsDevice`、`FakeWebGL2Context` + 真实 `WebGL2GraphicsDevice`、
  `FakeWebGPUDevice` + 真实 `WebGPUDevice`（fake 记录调用 / 描述符），以及构建期真实 naga 31.0.1
  生成的 GLSL / meta。**未在真实浏览器 WebGPU / WebGL2 设备上做像素、深度、真实驱动验证**；
  fake / Null 通过不等于真机 / 真实浏览器通过。
- **跨后端 NDC / 深度约定**：见上方「数学约定」警示。WebGL2 运行 `mesh-lit` 的屏幕 y 朝向与 z
  重映射仅由 naga 构建期表达式决定，当前未验证且未在引擎层做统一处理；不按后端名写分支。
- 不支持纹理、PBR、高光、阴影、法线贴图；不支持蒙皮 / 骨骼、动画、morph；不支持 Draco / meshopt /
  量化 / 其他 glTF 扩展；不支持 `.gltf` 外部 URI 的实际文件 / 网络加载（仅注入字节）；不支持 glTF
  `extras` 语义（忽略）、节点轻量扩展（lights）、materials 中 `alphaCutoff` 等。
- 渲染器不做透明物体排序、CPU 视锥剔除、实例化（每个对象一次 `drawIndexed`）、2D + 3D 混合排序；
  所有对象按提交顺序绘制，由深度测试处理遮挡；`blend` 可选但不做排序。
- 单帧对象数受 `maxObjects` 限制（缺省 256），对象 UBO 池按需增长但不回收槽位（dispose 时释放）。
- 无真实性能采样 / benchmark；不应把本切片测试当作性能验收。
- 根级 `tsconfig.json` 尚未登记 `@ventogame/renderer-3d` 路径别名与根 `package.json` 脚本；在登记
  前，测试 / 示例通过相对路径 `../packages/renderer-3d/src/index` 导入。需要主代理 / 后续改动更新
  根配置、`bun install` 锁文件登记（如需要）与 `docs/roadmap.md`。

## 证据与验证

- 纯 CPU 单元测试：数学 / 相机 / 法线矩阵 / Lambert 公式 / UBO 小端字节布局 / glTF 解析与错误矩阵。
- 构建链：`bun run build:engine-shaders` 真实调用 naga 31.0.1 编译 `mesh-lit.wgsl`，测试在临时目录
  重新构建并读取 meta / GLSL，不依赖仓库内 `dist/`（`dist/` 被 gitignore）。
- 渲染器：WebGL2 fake GL 下断言 shader / pipeline 描述、顶点属性、`drawElements`、`bindBufferRange`、
  UBO 字节；WebGPU fake 下断言 WGSL 模块、layout visibility、pipeline 描述、`queue.writeBuffer`
  字节、`drawIndexed`；Null 设备下断言完整帧与统计。**以上均为等级 1（fake / Null），非真实驱动 /
  设备。**
- 静态边界：`tests/renderer-3d-static.test.ts` 检查包清单 / tsconfig / 依赖方向 / 源码禁项 / README
  交付信息。

## 示例

`examples/mesh3d-null/main.ts`（`bun run examples/mesh3d-null/main.ts`）：使用 `NullGraphicsDevice`
上传内置立方体 / 地面与一个最小 glTF 三角形，创建 `MeshLitRenderer` 并提交一帧，打印确定性统计。
Null 后端不产生像素，仅验证逻辑 / API / 资源生命周期。
