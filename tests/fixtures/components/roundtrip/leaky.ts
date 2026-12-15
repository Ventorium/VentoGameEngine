import { defineComponent } from '../shared/define-component';

// 自定义 serialize 把 schema 之外的内部状态写进了序列化结果 → 往返检查必须报错。
export default defineComponent({
  type: 'leaky',
  schema: {
    type: 'object',
    properties: {
      hp: { type: 'number', default: 10 },
    },
  },
  defaults: { hp: 10 },
  serialize(props) {
    return { hp: props['hp'], internalTimer: 42 };
  },
});
