# ADR-0008 — WGSL 单一事实来源，GLSL ES 3.00 由构建期转译生成

> 状态：已生效 ｜ 日期：2026-12-15
> 影响文档：[architecture/07-graphics-abstraction.md](../architecture/07-graphics-abstraction.md)、[platform/wechat-minigame.md](../platform/wechat-minigame.md)
> 实现状态（2026-12-15）：最小构建链落在 `tools/shader-compiler` + `tools/build-shaders.ts`（`tools/asset-compiler` 尚为目标结构）；当前只产出 vertex / fragment 的 GLSL ES 3.00 + meta，compute 支持随 L2 补齐。
> 变体选择（2026-12-15）：由 `caps.shaderLanguage` 与加载层决定，不按后端名（见 ADR-0016）。

## 背景

多后端（[ADR-0007](0007-unified-renderer-multi-backend.md)）带来一个直接问题：**着色器用什么语言写。**

三条路：

| 方案 | 问题 |
|---|---|
| 手写两份（GLSL + WGSL） | 必然漂移。两份着色器的行为差异会变成难以定位的渲染 bug，且违反"不维护两套"原则 |
| 运行时用 naga（WASM）转译 | ① 微信小游戏 `WXWebAssembly.instantiate` 只接受包内路径、不支持 `compile`/`validate`，运行时转译链路受限；② naga WASM 体积进入运行时包体；③ 启动时转译拖慢首屏；④ 与 [ADR-0003](0003-rust-wasm-handwritten-c-abi.md) 的手写 C ABI 约定冲突（naga 依赖 wasm-bindgen 生态） |
| **构建期转译** | 运行时零成本、零体积、行为可验证 |

关键事实：**微信小游戏 WebGPU 只支持 WGSL，不支持 SPIR-V / GLSL**（核验 2026-12-15）。这意味着"以 WGSL 为主、GLSL 为辅"不是偏好，而是被平台倒逼的唯一合理方向——如果主语言是 GLSL，微信 WebGPU 路线就得反过来转译，而 GLSL → WGSL 的转译质量明显更差。

## 决策

### 1. WGSL 是唯一事实来源

- 项目里只写 `.wgsl` 文件（`assets/shaders/`）。
- **禁止提交手写 GLSL。** 构建产物里的 GLSL ES 3.00 变体是生成物，不进版本库（或明确标记为 generated）。
- 禁止运行时转译。

### 2. 构建期转译

`tools/asset-compiler` 在构建期用 **naga**（Rust，构建期工具，不进入运行时）把 WGSL 转成 GLSL ES 3.00：

```text
assets/shaders/sprite.wgsl
        │
        ├─ naga (build-time) ──> sprite.webgpu.wgsl      （原样，WebGPU 用）
        └─ naga (build-time) ──> sprite.webgl2.glsl      （GLSL ES 3.00）
                                 + sprite.webgl2.meta.json（binding / UBO → uniform 映射）
```

- 变体按构建目标 / 产物打包，运行期按 `caps.shaderLanguage` 与加载层选择（不按后端名，见 ADR-0016），**不携带对方变体**。
- WebGL2 变体需要 `meta.json`：记录 WGSL binding group/binding 到 GLSL uniform / uniform block / texture unit 的映射，供 WebGL2 后端绑定资源。

### 3. WGSL 子集约束（强制，linter 在构建期拦截）

WebGL2 表达不了的特性，**不允许出现在共享着色器里**。linter 检查并直接报错，不允许"先写了再说"：

| 禁止（共享着色器） | 原因 |
|---|---|
| `@compute` 入口 | WebGL2 无 Compute。Compute 着色器必须单独成文件，声明 `minFeatureLevel: 2`，只用于 WebGPU |
| `storage` buffer / `storage_texture` | WebGL2 无对应 |
| `texture_storage_*` 写入 | 同上 |
| `textureSample` 用于非片段着色器 | GLSL ES 3.00 无隐式导数 |
| 依赖 `textureSampleLevel` 之外的显式 LOD 语义差异 | 两后端行为不同 |
| 数组长度依赖运行时反射 | naga 转译可能丢失 |
| `enable` 的扩展特性（除白名单外） | 需逐项确认 GLSL 侧可表达 |

白名单内的写法（UBO、`@group/@binding`、结构体、数组、纹理采样、`discard`、插值修饰符等）必须**双后端行为一致**。

### 4. 双后端语义一致性要求

naga 转译是"语义等价"而非"逐指令等价"，以下差异必须通过**一致性测试**覆盖：

- 颜色空间与 sRGB 处理（纹理与帧缓冲）
- 深度精度与深度比较函数
- MSAA resolve 行为
- Blend 模式的精度差异
- `discard` 与 early-z 的交互

**规则：每个着色器必须有 golden image 测试，在 WebGPU 与 WebGL2 两条路径上分别出图并比对。** 允许的差异阈值写进测试配置，不允许"看起来差不多"。

## 理由

- 单一来源消除漂移。着色器 bug 是最难定位的一类问题，两份代码等于两份 bug。
- 构建期转译让运行时零成本：包体不增加、启动不转译、不依赖 WASM。
- WGSL 为主语言是被微信 WebGPU 倒逼的正确方向，方向与平台演进一致。
- linter 前置把"表达力差异"从运行时 bug 变成构建期错误，这对 AI Agent 开发尤其重要——AI 生成的着色器会被立刻校验，而不是在真机上花屏。

## 后果

### 正面

- 着色器只有一份，AI 只需要学一种语言。
- 运行时无转译开销、无额外体积。
- 构建期可对 AI 生成的着色器做静态校验。

### 负面 / 代价

- 需要维护构建期转译工具链（naga 版本、绑定映射、后处理）。
- **Compute 着色器必须独立成文件并单独管理**，无法与共享着色器混写。
- naga 的 GLSL 后端有已知限制，某些 WGSL 写法转译后不等价 → 依赖 linter + golden image 兜底。
- 需要为每个着色器写 golden image 测试，测试成本上升。

### 风险与缓解

| 风险 | 缓解 |
|---|---|
| naga 转译产物在某些驱动上编译失败 | 构建期对 GLSL 变体做语法校验；真机覆盖测试纳入发布清单 |
| 双后端画面不一致 | golden image 一致性测试进 CI，差异超阈值即失败 |
| AI 生成的 WGSL 用了 WebGL2 无法表达的特性 | linter 在 `vento validate` 阶段报错并给出具体行号与替代写法 |
| naga 版本升级导致产物变化 | 固定 naga 版本；升级时全量 golden image 回归 |

## 待验证项

- naga 当前版本对 GLSL ES 3.00 的覆盖边界（需实际跑一遍引擎用到的着色器集合）。
- UBO → GLSL uniform block 的映射是否稳定（布局、std140 对齐）。
- 微信小游戏 WebGPU 的 WGSL 支持范围是否与标准一致（官方称"对标标准 Web 用法，细节可能存在差异"）。
- 变体打包体积：两套 shader 变体的实际增量。
