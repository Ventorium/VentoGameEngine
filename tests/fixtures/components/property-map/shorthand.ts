import { defineComponent } from '../shared/define-component';

// 09-project-structure.md §7.1 的示例把 schema 写成「字段名 → 字段 Schema」的简写形态，
// 与 packages/scene 的 JsonSchema 节点形态冲突 → 元 Schema 必须报错并给出可操作 hint。
export default defineComponent({
  type: 'shorthand',
  schema: {
    max: { type: 'number', default: 100, minimum: 1 },
    regen: { type: 'number', default: 0 },
  },
  defaults: { max: 100, regen: 0 },
});
