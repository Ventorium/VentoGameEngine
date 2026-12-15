import { defineComponent } from '../shared/define-component';

export default defineComponent({
  type: 'dup',
  schema: { type: 'object', properties: { a: { type: 'number', default: 1 } } },
  defaults: { a: 1 },
});
