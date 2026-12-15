# ADR-0005 — JSON Schema 为单一事实来源，TS 类型由 Schema 生成

> 状态：已生效 ｜ 日期：2026-12-14
> 影响文档：[architecture/06-agent-api.md](../architecture/06-agent-api.md)

## 背景

需求要求"所有重要的游戏数据应该具备明确的 Schema、类型定义和机器可读描述"，并规定"不允许没有 Schema 的场景和组件数据"。

同时存在两个天然候选作为事实来源：JSON Schema 与 TypeScript 类型。手写两份会导致漂移 —— 这是 AI Native 引擎最不能容忍的问题，因为 AI 依赖 Schema 做生成与校验，Schema 与实际类型不一致会直接产生错误代码。

## 决策

1. **JSON Schema 是唯一事实来源**，存放于 `specs/`。
2. **TypeScript 类型由 Schema 生成**（构建期脚本，产物提交入库，禁止手改）。
3. **校验只在工具链执行**（CLI / MCP / Validator），**Runtime 不携带 JSON Schema 校验器**。
4. Schema 必须带 `version` 字段，支持 Migration；校验器在发现未知版本时给出明确迁移提示。
5. 组件属性 Schema 由组件自身声明并注册，`component.get_schema` 直接返回。

## 理由

- JSON Schema 是语言无关的机器可读格式，MCP 工具可以直接把 Schema 返回给 AI，不需要解析 TS。
- AI 生成 JSON 数据时，Schema 是最直接的约束描述。
- Runtime 不带校验器，直接服务于"运行时尽可能轻量"和主包 4MB 预算。数据文件在构建期已被校验过，运行时再校验是重复开销。
- 生成而非手写，杜绝漂移。

## 后果

### 正面

- AI、人类、工具看到的是同一份契约。
- 校验错误信息可以统一格式化（带 JSON Pointer 路径），对 AI 友好。
- Runtime 零校验开销。

### 负面 / 代价

- 需要维护 Schema → TS 的生成脚本，并保证生成产物与 Schema 同步（CI 检查）。
- Schema 表达力有限，部分约束（如跨字段依赖）需要用 `if/then` 或额外的自定义校验规则表达。
- 组件 Schema 分散在各组件包中，需要一个注册与汇总机制。

### 约束

- 禁止手写与 Schema 重复的 TS 类型。
- 禁止在 Runtime 中引入 JSON Schema 校验库。
- Schema 变更必须升版本号并提供 Migration。
- 资源引用（asset path）与组件引用必须在 Validator 中做存在性校验，不只校验类型。

## 校验错误格式约定

```json
{
  "ok": false,
  "errors": [
    {
      "code": "SCHEMA_VIOLATION",
      "path": "/entities/0/components/sprite/asset",
      "message": "expected string, got number",
      "schema": "specs/component-schema/sprite.json",
      "hint": "asset 必须是已注册的资源路径，运行 `vento assets` 查看可用资源"
    }
  ]
}
```

统一错误码 + JSON Pointer 路径 + 可操作提示，是 AI 友好接口的基本要求。

## 待验证项

- Schema 生成 TS 类型的工具选型（候选：`json-schema-to-typescript`，MIT；需评估是否引入）。
- 大量组件 Schema 的汇总与索引方式。
