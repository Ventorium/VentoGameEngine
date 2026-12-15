import { defineComponent } from '../shared/define-component';

// defaults 声明了 schema 之外的字段，且另一个字段的类型与 schema 冲突。
export default defineComponent({
  type: 'bad-defaults',
  schema: {
    type: 'object',
    properties: {
      max: { type: 'number', default: 100 },
    },
  },
  defaults: { max: '100', secret: true },
});
