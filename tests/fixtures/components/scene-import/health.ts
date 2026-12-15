/**
 * 真实场景夹具：项目脚本会 `import { defineComponent } from '@ventogame/scene'`。
 *
 * 仓库内没有 node_modules 符号链接，本文件用于验证 Bun 能通过根 tsconfig.json 的 `paths`
 * 解析 `@ventogame/*`（实测结论见 `packages/agent-sdk/src/components/load.ts` 文件头）。
 */

import { defineComponent } from '@ventogame/scene';

export default defineComponent({
  type: 'scene-health',
  schema: {
    type: 'object',
    properties: {
      max: { type: 'number', default: 100, minimum: 1 },
      regen: { type: 'number', default: 0 },
    },
    required: ['max'],
  },
  defaults: { max: 100, regen: 0 },
});
