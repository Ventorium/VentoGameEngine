# ADR-0016 — 着色器句柄阶段化：一个 ShaderHandle 对应一个 stage；GLSL 变体携带 binding meta

> 状态：已生效 ｜ 日期：2026-12-15
> 关联：[ADR-0008](0008-wgsl-single-source.md)、[ADR-0007](0007-unified-renderer-multi-backend.md)
> 影响文档：[architecture/07-graphics-abstraction.md](../architecture/07-graphics-abstraction.md)、[docs/roadmap.md](../roadmap.md)

## 背景

ADR-0008 已确定：WGSL 是唯一事实来源，构建期由 naga 生成 GLSL ES 3.00 变体 + binding meta。P1 首切片的 Renderer API 把 Shader 建模为「一个模块 + entry point」，由 `PipelineDesc` 的 `vertexEntryPoint` / `fragmentEntryPoint` 选择入口：

- 这对 WebGPU 可行（一个 WGSL 模块可包含多个入口点）；
- 但 **WebGL2 需要分别编译、链接 vertex 与 fragment 两个 shader 对象**，构建链实际也产出两份 GLSL + meta；
- 入口点同时出现在 `ShaderDesc.entryPoint` 与 `PipelineDesc.vertexEntryPoint/fragmentEntryPoint`，存在两份事实来源；
- 运行时没有 binding meta 的类型，WebGL2 无法把 WGSL `@group/@binding` 映射到 GLSL 的 uniform block / sampler 名字。

## 决策

1. **一个 `ShaderHandle` 对应一个 shader stage 的变体**。`ShaderDesc` 增加 `stage: ShaderStage`，并可选携带 `bindings?: ShaderBindingMeta`：
   - `language: 'wgsl'`：`code` 是 WGSL 模块源码，`stage` + `entryPoint` 选择入口。vertex / fragment 各建一个句柄（可共享同一份 `code`，后端按源码缓存模块）；
   - `language: 'glsl-es-300'`：`code` 是该 stage 的构建期生成 GLSL；`bindings` 是从 naga meta 提取的该 stage 绑定映射。
   - **入口点只由 `ShaderDesc.entryPoint` 声明**；`PipelineDesc` 不再有入口点字段。
2. **管线显式链接两个阶段**：`PipelineDesc.vertexShader` 与 `PipelineDesc.fragmentShader` 都是 `ShaderHandle`。渲染管线必须两者齐全（L0 阶段）；compute 管线属于 L2，后续另立 API。
3. **`ShaderBindingMeta` 是纯数据**（可序列化，不携带平台对象）：
   - `uniformBlocks: { group, binding, name?, glslName }[]`
   - `textures: { kind, glslName, texture: { group, binding, name? }, sampler?: { group, binding, name? } }[]`
   - Null 后端至少校验结构；WebGL2 后端用 `glslName` 查 uniform block index / sampler uniform location，再按 group / binding 绑定资源。
   - bindings meta 只能来自构建期生成结果（naga），不允许运行时从 WGSL 推断/转译。
4. **语言变体由 `caps.shaderLanguage` 选择**（由资源/加载层执行），不得按后端名分支。
5. 每阶段的 GLSL 仍是构建期生成物、不进版本库；WGSL 仍只有一份源。

## 理由

- 阶段化句柄同时覆盖 WebGPU（双入口模块）与 WebGL2（两个 GLSL stage），并为 compute 留出自然位置。
- 入口点只有一个权威来源，避免 `ShaderDesc` 与 `PipelineDesc` 漂移。
- binding meta 是构建期派生数据，运行时只消费、不推断，符合 WGSL 单一事实来源与禁止运行时转译的红线。

## 后果

### 正面

- WebGL2 L0 后端可以直接消费「vertex GLSL + fragment GLSL + meta」。
- Shader/管线 API 对 WebGL2、WebGPU、compute 都能表达。
- binding 映射以数据形式跨后端使用，nullable 且可测试。

### 负面 / 代价

- `PipelineDesc` 是破坏性变更（`shader` → `vertexShader` + `fragmentShader`），仓库内测试/示例需同步；
- WGSL 双入口模块需要创建两个句柄（可共享 code，后端需要缓存，避免模块重复解析）；
- meta 需要一个小的加载层把 naga 的 `stages[]` 拆成每个 ShaderDesc 的 `bindings`（属 asset/loader 切片）。

### 约束

- 禁止在 `PipelineDesc` 再声明入口点或传入 shader 对象；
- `createRenderPipeline` 必须校验 `vertexShader.stage === 'vertex'` 与 `fragmentShader.stage === 'fragment'`，不匹配报 `INVALID_ARGUMENT`；
- 禁止运行时转译或从 GLSL 名字反推 WGSL 绑定（WebGL2 只能按 meta 查表）。

## 实现状态

- 2026-12-15：`ShaderDesc.stage` / `bindings`、`ShaderBindingMeta`、`PipelineDesc.vertexShader` / `fragmentShader` 已落地；Null 后端校验 stage 与管线 stage 匹配、binding meta 结构；测试与示例调用点已同步（当时加载层尚未实现，已于 2026-12-16 补齐）。
- 2026-12-16：naga meta 加载层已落地于 `packages/graphics/src/api/shader-meta.ts`（`loadNagaShaderMeta` / `findNagaShaderStage` / `shaderBindingMetaFromNaga`）：校验 schemaVersion/language/glslVersion/stages，归一化 `sampler: null` 与空 name 为省略，拒绝未知字段/重复绑定等非法数据；测试使用真实生成 meta 与合成边界样本（13 项）。G2a 将 `ShaderTextureBindingKind` 扩为 naga 实际可产出的 `sampled-texture` / `storage-texture` / `depth-texture` / `external-texture`；loader 只做格式加载，设备/pipeline 按 Capability 门控（depth 采样属 L1，storage / external 不属 WebGL2 L0）。
