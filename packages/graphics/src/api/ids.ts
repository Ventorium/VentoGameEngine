/**
 * 进程内全局唯一的 id 分配器。
 *
 * 命令流只携带 `RenderTargetId` 与资源句柄（ADR-0015），不携带对象。
 * 为了让命令流能被可靠校验，id 在进程内单调递增、永不复用：不同设备分配的
 * 目标 id / 资源句柄不会碰撞，一个设备也无法把另一个设备的句柄误当成本地句柄。
 *
 * RenderTargetId 与资源句柄共用同一个 id 空间（互不碰撞），
 * 因此任何目标或资源引用都可以先按 id 归属校验，再查本地表。
 */

import type { RenderTargetId } from './render-target';

let nextId = 1;

function allocateId(): number {
  const id = nextId;
  nextId += 1;
  return id;
}

/** 分配进程内唯一的 RenderTargetId。 */
export function allocateRenderTargetId(): RenderTargetId {
  return allocateId() as RenderTargetId;
}

/** 分配进程内唯一的资源句柄 id（调用方再按资源类型做品牌转换）。 */
export function allocateResourceHandle(): number {
  return allocateId();
}
