import { defineComponent } from '../shared/define-component';

export default defineComponent({
  type: 'health',
  schema: {
    type: 'object',
    properties: {
      max: { type: 'number', default: 100, minimum: 1 },
      regen: { type: 'number', default: 0 },
      onDeath: { type: 'string', default: '' },
    },
    required: ['max'],
  },
  defaults: { max: 100, regen: 0, onDeath: '' },
});
