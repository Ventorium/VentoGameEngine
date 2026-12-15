# ADR-0014 — Schema 基础层：手写 JSON Schema 子集校验器、规范化 JSON、UID 注册表

> 状态：已生效 ｜ 日期：2026-12-15
> 影响文档：[architecture/09-project-structure.md](../architecture/09-project-structure.md)、[architecture/06-agent-api.md](../architecture/06-agent-api.md)、[ADR-0005](0005-json-schema-single-source.md)、[ADR-0010](0010-project-structure-convention.md)

## 背景

[ADR-0005](0005-json-schema-single-source.md) 已确定"JSON Schema 是唯一事实来源、TS 类型由 Schema 生成"，
[ADR-0010](0010-project-structure-convention.md) 已确定"项目文件必须是规范化 JSON、资源引用 UID + path 双轨"，
但两者的**落地实现**都留了待验证项：

- [09-project-structure.md §13](../architecture/09-project-structure.md) 的待验证项：
  「规范化 JSON 序列化器的具体规则（key 顺序来源、数字格式细节）」「UID 生成算法与冲突处理」。
- [ADR-0005 待验证项](0005-json-schema-single-source.md)：「Schema 生成 TS 类型的工具选型（候选 `json-schema-to-typescript`，MIT；需评估是否引入）」。

P0 切片 A 要交付 Project API / Validator / CLI / MCP 共用的**基础层**，必须先把这三条钉死，
否则上层会出现多份序列化器、多套校验实现，再次违反"单一事实来源"。

## 决策

### 1. 不引入第三方 JSON Schema 库，手写子集校验器

**`packages/agent-sdk/src/schema/` 自带实现，零第三方依赖**（不引入 ajv / json-schema-to-typescript）。

理由：

- **许可证审查成本**：ajv 的依赖树（ajv-formats / fast-deep-equal / json-schema-traverse 等）在引入前都要逐个登记到 `AGENTS.md` §7，与"引擎第一阶段零依赖"的现状冲突。
- **体积**：agent-sdk 会被 CLI / MCP / Studio 共用，但校验器是工具链产物、不进 Runtime。零依赖让工具链包体与安装成本都可控。
- **AI 友好报错是硬需求，不是加分项**：`[ADR-0005 校验错误格式约定](0005-json-schema-single-source.md)` 要求 issue 带 JSON Pointer 路径；通用库的错误信息需要二次加工才能得到 `path` + `schemaPath` + `hint` 的稳定结构。
- **"不支持即报错"策略只有自己写才能保证**：通用库对未知关键字普遍静默忽略（JSON Schema 规范本身允许），而静默忽略会让 Schema 悄悄失去约束力 —— 这是本仓库明确禁止的。

**支持的关键字（全集，`SUPPORTED_KEYWORDS`）：**

```
$schema $id $ref $defs
title description deprecated default examples version
type const enum
properties required additionalProperties items
minItems maxItems uniqueItems
minimum maximum exclusiveMinimum exclusiveMaximum
minLength maxLength pattern
oneOf anyOf allOf
```

- `version` 是本仓库约定的注解关键字（非标准），用于表达 Schema 自身的版本号（ADR-0005 §4 的 Migration 依据）。
- `$schema` 只接受 `https://json-schema.org/draft/2020-12/schema`，其他方言报 `SCHEMA_DIALECT_MISMATCH`。
- **不支持**：boolean schema（`true`/`false` 当 Schema 节点）、`$ref` 与约束关键字同用、任何网络 URI 的 `$ref`。
- **遇到表外关键字必须抛 `SchemaError`（编译期）**，消息固定为「文件 + JSON Pointer + 关键字名」，**绝不静默忽略**。

**其他确定的行为：**

- **数据校验不抛异常**，返回 `SchemaIssue[]`：`{ code: 'SCHEMA_VIOLATION', path, message, schemaPath, hint? }`；只有 Schema 本身有问题才抛 `SchemaError`。
- `path` 是 **RFC 6901 JSON Pointer**（根为 `""`，`~` → `~0`，`/` → `~1`）。
- `$ref` 支持：本地指针（`#/$defs/x`、根 `#`）与**相对文件路径**（`./asset-ref.schema.json`，可带 `#/...` 片段）。
- **循环引用检测**：沿「纯 `$ref` 链」前进（引用目标本身也是纯 `$ref` 节点，数据不会下降）并检测回边 → `SCHEMA_REF_CYCLE`。`items: { $ref: "#" }` 这类**递归**合法，因为数据会先下降到子节点再展开；校验期另有第二道 ref 链防护。
- `SchemaRegistry` 从 `specs/` 目录加载并缓存，按 id（文件名）取用并解析 `$ref`；也支持内存注册（组件 Schema、测试夹具）。

**Schema → TS 类型生成同样自写**（`tools/gen-schema-types.ts`），产物提交入库、禁止手改，
输出确定性（文件按名排序、无时间戳），`--check` 在产物与 Schema 不一致时以非零退出码失败。

### 2. 规范化 JSON 的具体规则

实现位于 `packages/agent-sdk/src/json/`。**它是写盘唯一出口**，Project API 不得绕过（AGENTS.md 红线 15）。

| 规则 | 决议 |
|---|---|
| key 顺序 | **Schema `properties` 声明顺序**；Schema 未声明的额外 key 排在后面并按**字典序**（UTF-16 码元序）。无 Schema 时全部按字典序。 |
| 缩进 / 编码 / 换行 | 2 空格、UTF-8 无 BOM、LF、**文件末尾单个换行**。空对象 `{}`、空数组 `[]` 写成单行。 |
| 数字 | 整数不写成 `1.0`（`1` 恒为 `1`）；**不使用科学计数法**，`1e-7` 展开为 `0.0000001`、`1e21` 展开为 `1000000000000000000000`；`-0` 写成 `0`；`NaN` / `±Infinity` **直接报错**（`NON_FINITE_NUMBER`）。展开基于 `String(n)` 的最短往返表示，因此展开后仍能还原同一个 double。 |
| 字符串 | 转义策略与 `JSON.stringify` 一致：只转义 `"`、`\` 与控制字符；非 ASCII 字符原样输出（不转成 `\uXXXX`）；孤立代理项按 well-formed JSON 规则转义。 |
| 空值 | 值为 `null` 且**对应 Schema 不允许 `null`** 的属性**直接省略**；`undefined` 属性直接省略。**不按 `default` 省略**（避免丢数据）。Schema 未提供或该 key 未被 Schema 声明时**保留 `null`** —— 不做无依据的删数据。 |
| 重复 key | **解析阶段就报错**（`JSON_DUPLICATE_KEY`，带行号列号），不做"后者覆盖前者"。 |
| 解析器 | `parseJsonStrict` 是**手写递归下降解析器**，不使用 `JSON.parse`：`JSON.parse` 会静默丢弃重复 key，且语法错误只有 `position` 没有行列号。数字/字符串语义与 JSON 标准一致；BOM、尾部多余内容、非法转义、未转义控制字符、前导零、数组/对象未闭合、数值越界（`1e999`）全部返回结构化 issue。 |

API：`canonicalStringify(value, schema?, options?)`、`parseJsonStrict(text)`、`isCanonical(text, schema?, options?)`、`formatJson(text, schema?, options?)`。

跨文件 `$ref` 的 key 顺序由 `options.resolveRef`（通常传 `SchemaRegistry.resolveRef`）解析，
因此 `scene.schema.json` 里的 `environment` 也会按 `asset-ref.schema.json` 的声明顺序（`uid` 在 `path` 前）输出。

### 3. UID 生成算法与冲突处理

实现位于 `packages/agent-sdk/src/uid/`。

- **格式**：8 位小写十六进制（`^[0-9a-f]{8}$`），由 `crypto.getRandomValues(new Uint8Array(4))` 生成。
- **绝不从 path 派生**：UID 必须与路径解耦（这是 UID 双轨引用成立的前提）。同一路径在不同注册表里生成的 uid 不同。
- **冲突重试**：生成后与现有映射比对，占用则重试（上限 64 次，正常不会触达）。
- **文件形态**：`{ "version": 1, "entries": [ { "uid", "path" } ] }`。
  用**数组**而非 `uid → path` 对象，使「同一 uid 指向两个 path」「同一 path 被两个 uid 占用」在文件层面可表达、可检测。
  写盘时 `entries` 按 uid 升序，保证 diff 稳定。
- **冲突检测**：`fromEntries` / `fromJson` 一次性收集全部冲突（`UID_CONFLICT` / `PATH_CONFLICT` / `UID_INVALID` / `PATH_INVALID`）后返回，不抛异常。
- **幂等**：`register(path)` 对已登记路径返回**已有 uid**（不重新生成）；`move(uid, newPath)` **uid 不变**、只改 path；`remove(uid)` 释放映射。
- **孤儿检测**：`detectOrphans(existingPaths)` 返回 `unregistered`（磁盘有但未登记）与 `missing`（登记了但文件不存在）。磁盘遍历由调用方（Project API / Validator）负责，本层只做集合比对。
- **错误模型**：所有失败返回 `{ code, path, message, hint? }`，不抛裸异常；文件读写失败返回 `IO_ERROR`。

## 理由

- **一个基础层，多处复用**：Project API / Validator / CLI / MCP / Studio 全部依赖同一份校验器、序列化器与 UID 模型，避免红线 3 描述的"各写一套"。
- **自写换来的确定性**：报错格式、关键字支持面、规范化规则都是仓库可审计的代码，而不是某个第三方库的默认行为。
- **规范化规则写死才有意义**：ADR-0010 要求"AI 反复改写同一文件时 diff 干净"，只有规则精确到"null 何时省略、数字如何展开"才真正成立。
- **UID 与路径解耦**：这是"AI 批量改路径不会破坏引用"这一核心收益的前提，绝不能为了可读性把 path 编码进 uid。

## 后果

### 正面

- 零第三方依赖，工具链包体与许可证面都保持干净。
- 校验错误对 AI 友好：统一 `code` + JSON Pointer + 可操作 `hint`。
- Schema 关键字支持面显式可查（`SUPPORTED_KEYWORDS`），"不支持即报错"杜绝静默失约束。
- 规范化输出可被 `isCanonical` / `formatJson` 自检，`vento fmt` 与 `vento validate` 有了确定语义。

### 负面 / 代价

- **关键字子集是刚性的**：新增关键字必须同时改校验器、Schema 与 ADR；写 Schema 时误用 `format` / `not` / `if-then` 会直接编译失败（这是有意的）。
- **自写解析器与序列化器需要长期维护**：与 `JSON.parse` 的行为一致性靠测试保证。
- **`additionalProperties` 不支持 object 之外的宽松形式**（只支持 boolean 或 Schema 节点）；`$ref` 不能与约束关键字同用，某些写法需要多一层 `$defs`。
- **不按 `default` 省略字段**：规范化不会自动删掉等于默认值的字段（避免丢数据），因此文件可能比"最简形态"略长。

### 约束

- 禁止绕过 `canonicalStringify` 直接 `JSON.stringify` 写项目文件（AGENTS.md 红线 15）。
- 禁止在 `specs/` 的 Schema 里使用 `SUPPORTED_KEYWORDS` 之外的关键字。
- 禁止在 `$ref` 里使用网络 URI；跨文件引用必须是相对路径。
- 禁止从 path 派生 UID；禁止在 Project API 之外直接改 `.vento/uids.json`。
- `packages/agent-sdk` 不得依赖 `@ventogame/core` / `scene` / `platform` / `engine`（工具链与 Runtime 解耦）。
- `packages/agent-sdk/src/generated/**` 是生成物，**禁止手改**；Schema 变更后必须 `bun run gen:schema-types`，CI 用 `bun run check:schema-types` 卡住。

## 待验证项

- 大型项目（上千资源、上百场景）的校验性能：本校验器对每个数据节点做关键字分发，尚未做基准。
- 组件 Schema 的汇总与索引方式（`component.get_schema` 如何从注册表汇总到 MCP 工具）。
- 是否需要支持 `if` / `then` / `else` 或 `$defs` 之外的 `dependentRequired`（目前一律不支持，需先扩 ADR）。
- `vento fmt` 与 `vento fix-refs` 的具体命令行为定义（依赖本 ADR 的规则，但 CLI 行为本身未定）。
- `assets/imported/` 纳入版本管理的体积影响与 LFS 策略（与本切片无关，仍未解决）。
