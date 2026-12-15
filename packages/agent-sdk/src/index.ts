/**
 * `@ventogame/agent-sdk` —— 工具链专用 SDK（Project API / Schema 校验 / 规范化 JSON / UID 注册表）。
 *
 * 约束：
 * - **不依赖任何 Runtime 包**（`@ventogame/core` / `scene` / `platform` / `engine`），
 *   工具链与 Runtime 解耦；本包也不进 Runtime 产物（ADR-0005 §3）。
 * - 校验失败与 IO 失败一律返回结构化错误，不抛裸异常。
 *
 * 当前切片（P0 切片 A：Schema 基础层）只暴露三层：
 * `schema/`（JSON Schema 子集校验 + 注册表）、`json/`（规范化 JSON）、`uid/`（UID 注册表），
 * 以及由 `specs/` 生成的类型（`generated/`）。
 */

export * from './schema';
export * from './json';
export * from './uid';
export type * from './generated';
