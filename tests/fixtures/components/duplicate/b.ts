import { defineComponent } from '../shared/define-component';

export default defineComponent({
  type: 'dup',
  schema: { type: 'object', properties: { b: { type: 'number', default: 2 } } },
  defaults: { b: 2 },
});
