# ADR-0039 — “引擎核心就绪”门禁的可验证定义

> 状态：已生效 ｜ 日期：2026-12-17
> 关联：[AGENTS.md](../../AGENTS.md) §2 红线 23/24、[ADR-0013](0013-commercialization-interface-only.md)、[ADR-0007](0007-unified-renderer-multi-backend.md)、[ADR-0026](0026-cross-backend-2d-coordinates-and-webgpu-device-semantics.md)、[ADR-0038](0038-cross-backend-3d-coordinates-and-builtin-semantics.md)
> 影响文档：[roadmap.md](../roadmap.md)、[README.md](../../README.md)、[00-overview.md](../architecture/00-overview.md)

## 背景

AGENTS 红线 23/24 与 ADR-0013 都写了“引擎核心就绪 / P1 完成之前不得落渠道适配器、不得在主循环插商业化钩子”，但**从未定义什么叫“就绪”**。结果是：

- P1 在路线图里长期标“进行中”，而 P4 商业化与主循环钩子已经落地；
- 文档诚实标注了这一点，却留下一个无法判定的政策缺口；
- 后续审查无法回答“红线 23/24 是否被违反”，只能凭主观判断。

这是治理缺口，不是代码缺陷。补一条可验证的门禁，并把历史状态如实标记为「事后正式化」。

## 决策

### 1. “引擎核心就绪”= 以下四组条件同时成立

| # | 条件 | 可验证证据 |
|---|---|---|
| C1 | **运行时核心独立**：Runtime Core 不依赖 RPG Framework / Platform Services；业务代码不直接依赖浏览器/微信/抖音专有 API；CLI 经 Project / Scene / Entity API（`@ventogame/agent-sdk`）读写项目；WASM 不是启动强依赖且保留 TS 回退。**Studio 尚未实现**：“Studio 与 CLI 共用 Project / Scene / Entity API”是未来 Studio 落地时必须满足的条件性约束，当前不计入可核验证据（vacuous） | `bun run typecheck` + 静态边界测试（依赖方向 / 后端名分支 / 手写 GLSL / 渠道名泄漏）+ `cargo test --workspace` + CLI 走 Project API 的构建/测试 |
| C2 | **统一渲染基础层可运行**：Null / WebGL2 / WebGPU 三个 L0 后端；Capability 推导 Feature Level；RenderTarget + RenderGraph + 资源句柄；无运行时着色器转译 | `bun test`（graphics / webgl2 / webgpu / shader 构建链）+ `bun run check:schema-types` |
| C3 | **真实浏览器同一 Demo 双后端像素一致（2D）**：WebGPU 优先 / WebGL2 降级路径在同一场景、同一数据源下产出相同的离屏像素 | `tools/spikes/web-gpu-demo`（2D golden tolerance 0，`mismatchPixels:0`） |
| C4 | **跨后端渲染语义有像素级验收（含 3D 与 builtin）**：3D 坐标/剔除、顶点/实例索引契约不只在 fake 层推导正确；builtin 探针必须使用非零 firstIndex / baseVertex / firstInstance 与带前缀的顶点/实例缓冲 | `tools/spikes/web-gpu-demo` 的 5 项 advanced 检查（3D 与 builtin 各 25,600 像素 0 差异；builtin 以 `firstIndex=2 / baseVertex=4 / firstInstance=2` 绘制并校验红/绿/蓝通道，ADR-0038） |

C1/C2 是结构条件，C3/C4 是证据条件。**只有 fake/Null 证据不算完成 C3/C4**；“等级 2”仅指本机真实浏览器，不等于手机真机。C1 的 Studio 条目当前是“尚未存在主体的条件性约束”，不构成通过证据，也不得被引用为已验证事实。

### 2. 门禁与商业化实施节奏的关系

- 红线 23/24 与 ADR-0013 的约束对象不变：渠道适配器和主循环商业化钩子只能在“核心就绪”之后落。
- 当前 HEAD 同时满足 C1–C4，因此 P4 商业化运行时与主循环钩子的**存在**不再违反门禁；它们仍然是等级 1（fake/mock/headless）证据，不能据此声称真机广告或渠道可用。
- 本 ADR **不追溯声称**历史上每一笔提交都严格先过门禁再落钩子；历史缺口按“过程债”记录（见“后果”）。

### 3. 门禁的维护规则

- 任何使 C1–C4 失效的改动（例如移除 2D/3D 双后端验收、恢复运行时转译、让 WASM 成为强依赖）必须先新增 ADR 说明，并同步更新本表与路线图。
- 新增后端或新增跨后端语义差异时，C3/C4 的像素套件必须扩展，不得以“fake 已覆盖”替代。
- Studio 落地时必须把 C1 的“Studio 与 CLI 共用 Project / Scene / Entity API”从条件性约束转为有实现与测试证据的硬条件；在此之前该条目不参与当前判定。
- 门禁结果写入 `docs/roadmap.md` 的 P1 状态；真机验收是独立的 P5 门禁，不影响 C1–C4。

## 理由

- 红线需要一个可判定的谓词，否则只能靠审查者主观回忆。
- 用“真实浏览器双后端像素”而非“测试数量”作为门槛，避免用 fake 用例数量堆出一个假完成。
- 事后正式化比倒填历史更诚实：既解除当前的政策悬空，也不伪造提交顺序。

## 后果

### 正面

- AGENTS 红线 23/24 与 ADR-0013 有共同的判定入口。
- P1 状态可从证据直接推导；P4 商业化落地不再被解读为绕过门禁。
- 后续新增后端/着色器语义差异时有明确的补测义务。

### 负面 / 过程债

- 门禁是在 P4 落地之后才写下的；历史顺序未逐笔核验，不能声称“当初完全合规”。
- C3/C4 只覆盖本机 headless Chrome + 当前 GPU；换驱动或真机仍需 P5 门禁。
- 维持 C1–C4 会增加每次渲染改动的验收成本，这是有意代价。

## 实现状态

- 2026-12-17：本 ADR 生效；C3/C4 证据为 `tools/spikes/web-gpu-demo` 31/31 checks（2D golden 0 差异 + 5 项 3D/builtin 双后端像素检查；builtin 使用非零 firstIndex/baseVertex/firstInstance 与带前缀缓冲，验证 builtin 值与属性偏移）。
- 2026-12-17：C1 的 Studio 条目明确为条件性约束（Studio 未实现，vacuous 不计证据）；同时支持同纹理跨阶段不同 sampler 的 WebGL2 绑定计划、glTF 零初始化 accessor（省略 bufferView）。
- P1 在路线图与根 README 中标记为“主体完成；真机与 context restore 待做”，与 C1–C4 一致；P5 真机门禁仍未完成。
