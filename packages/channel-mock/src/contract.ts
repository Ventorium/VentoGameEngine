/**
 * 兼容性子路径重导出：共享广告契约测试套件已迁移到 `@ventogame/channel-contract`。
 *
 * 保留 `@ventogame/channel-mock/contract` 以兼容既有测试与消费方；
 * 仅用于测试 / 验收（依赖 `bun:test`），不进入主入口，也不进入运行包。
 * 新代码请直接从 `@ventogame/channel-contract` 导入。
 */

import 'bun:test';

export * from '../../channel-contract/src/index';
