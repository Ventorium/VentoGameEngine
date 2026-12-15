/**
 * Headless 最小可运行示例。
 *
 * 运行：`bun run example:headless`
 *
 * 验证的垂直切片：平台（Headless）→ 调度器 → 主循环 → 场景/实体/组件 → 序列化。
 * 不需要 GPU、不需要显示环境。
 */

import { Engine } from '@ventogame/engine';
import { HeadlessPlatform } from '@ventogame/platform';
import {
  ComponentRegistry,
  defineComponent,
  Scene,
  TRANSFORM_COMPONENT,
} from '@ventogame/scene';

interface PatrolProps {
  speed: number;
  range: number;
}

const Patrol = defineComponent<PatrolProps>({
  type: 'patrol',
  schema: {
    type: 'object',
    properties: {
      speed: { type: 'number', description: '像素 / 秒' },
      range: { type: 'number', description: '往返半径（像素）' },
    },
    required: ['speed', 'range'],
    additionalProperties: false,
  },
  defaults: { speed: 0, range: 0 },
  hooks: {
    onUpdate(ctx, props, dtMs) {
      const transform = ctx.entity.transform;
      if (!transform) return;
      transform.position.x += (props.speed * dtMs) / 1000;
      if (transform.position.x > props.range) {
        transform.position.x = props.range;
        props.speed = -props.speed;
      } else if (transform.position.x < 0) {
        transform.position.x = 0;
        props.speed = -props.speed;
      }
    },
  },
});

const registry = new ComponentRegistry();
registry.register(TRANSFORM_COMPONENT);
registry.register(Patrol);

const platform = new HeadlessPlatform({ frameDeltaMs: 1000 / 60 });
const engine = new Engine({ platform, registry });

const scene = new Scene({ id: 'village', name: '江南小镇', registry });

const player = scene.createEntity('player', '玩家');
player.addComponent(TRANSFORM_COMPONENT, { position: { x: 0, y: 120, z: 0 } });
player.addComponent(Patrol, { speed: 240, range: 480 });

const guard = scene.createEntity('guard', '守卫');
guard.addComponent(TRANSFORM_COMPONENT, { position: { x: 100, y: 300, z: 0 } });
guard.addComponent(Patrol, { speed: -120, range: 300 });
guard.setParent(player);

engine.scenes.register(scene);
engine.scenes.switchTo('village');

engine.start();
platform.pump(120);

const stats = engine.stats;
console.log('--- 引擎状态 ---');
console.log(`state            : ${engine.state}`);
console.log(`frames           : ${stats.frames}`);
console.log(`fixed steps      : ${stats.fixedSteps}`);
console.log(`dropped steps    : ${stats.droppedFixedSteps}`);
console.log(`simulated time   : ${stats.timeMs.toFixed(1)} ms`);

console.log('\n--- 实体 ---');
for (const entity of scene.entities()) {
  const t = entity.transform;
  const world = scene.transforms.getWorldMatrix(entity.transformSlot ?? 0, new Float32Array(6));
  console.log(
    `${entity.id.padEnd(8)} parent=${(entity.parent?.id ?? '-').padEnd(8)} ` +
      `local=(${t?.position.x.toFixed(1)}, ${t?.position.y.toFixed(1)}) ` +
      `world=(${world[4]!.toFixed(1)}, ${world[5]!.toFixed(1)})`,
  );
}

console.log('\n--- 序列化（可回写项目文件） ---');
console.log(JSON.stringify(scene.serialize(), null, 2));

engine.dispose();
