import { defineComponent } from '../shared/define-component';

// `format` 不在 specs/component-schema.schema.json 允许的关键字子集里 → 元 Schema 校验必须报错。
export default defineComponent({
  type: 'bad-schema',
  schema: {
    type: 'object',
    properties: {
      email: { type: 'string', format: 'email' },
    },
  },
  defaults: { email: '' },
});
