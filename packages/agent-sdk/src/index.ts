/**
 * `@ventogame/agent-sdk` —— 工具链专用 SDK（Project API / Schema 校验 / 规范化 JSON / UID 注册表）。
 *
 * 约束：
 * - **不依赖任何 Runtime 包**（`@ventogame/core` / `scene` / `platform` / `engine`），
 *   工具链与 Runtime 解耦；本包也不进 Runtime 产物（ADR-0005 §3）。
 * - 校验失败与 IO 失败一律返回结构化错误，不抛裸异常。
 *
 * 分层（自下而上）：
 * - `schema/`：JSON Schema 子集校验 + `specs/` 注册表（ADR-0014 §1）
 * - `json/`：严格解析（重复 key / 行列号）+ 规范化序列化，写盘唯一出口（ADR-0014 §2）
 * - `uid/`：`.vento/uids.json` UID 注册表（ADR-0014 §3）
 * - `generated/`：由 `specs/` 生成的 TS 类型（**禁止手改**，`bun run gen:schema-types`）
 * - `project/`：项目加载、内存模型、事务与原子写入、操作日志与回滚、项目级操作
 * - `ads/`：`services/ads.json` 广告点位声明的解析与校验（Schema + 跨字段规则）
 * - `components/`：项目组件定义的 Schema 派生与实例校验
 * - `scripts/`：项目脚本静态检查（平台专有 API / 动态代码 / CommonJS / 直接读写项目文件）
 * - `patch/`：JSON Patch（RFC 6902 子集，零依赖）
 * - `scene-ops/`：场景 / 实体 / 组件写操作（全部走 Project 事务）
 * - `validate/`：Validator 编排（零写入；未实现的检查显式报告为 skipped）
 */

export * from './schema';
export * from './json';
export * from './uid';
export * from './project';
export * from './ads';
export * from './components';
export * from './scripts';
export * from './patch';
export * from './scene-ops';
export * from './validate';
export type * from './generated';
