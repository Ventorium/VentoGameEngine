/**
 * 服务层通用基础类型。
 *
 * **为什么在这里重新声明 `Unsubscribe` / `Progress`**：
 * `platform-services` 不依赖 Runtime Core（ADR-0009 §4「依赖方向向下」，
 * AGENTS.md 红线 2）。因此这里不能 `import { ... } from '@ventogame/core'`。
 * 声明的是**结构相同**的类型——TypeScript 是结构化类型，两者互相兼容，
 * 不是第二套语义。字段名刻意与 `packages/platform/src/types.ts` 保持一致。
 */

/** 取消订阅函数。调用后不再收到后续事件。 */
export type Unsubscribe = () => void;

/**
 * 进度快照。
 *
 * 字段名与 `packages/platform/src/types.ts` 的 `Progress` 对齐。
 * `total` 在无法预知总大小（例如流式响应）时为 `undefined`，
 * 实现不得为了"填满字段"而伪造一个数字。
 */
export interface ServiceProgress {
  readonly loaded: number;
  readonly total: number | undefined;
}
