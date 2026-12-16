/**
 * Transient RenderTarget 池：帧内 / 跨帧复用临时渲染目标。
 *
 * 职责（`docs/architecture/01-render-target.md` §4）：
 * - 为 RenderGraph / 渲染器提供帧内临时 RenderTarget；
 * - 按规范化后的描述符匹配复用，`label` 不参与匹配；
 * - 只复用「上一帧及更早」release 的目标，同一帧内 release 的目标不在本帧再
 *   acquire（防止同一帧内指令对同一目标产生读写别名）；
 * - 帧结束时显式销毁本帧未再使用的旧空闲目标，不依赖 GC（AGENTS.md 红线 5）。
 *
 * 生命周期：
 * `beginFrame()` → `acquire(desc)` × N → `release(target)` × N → `endFrame()`；
 * 池的 `dispose()` 在无进行中帧且无 inUse 目标时收尾。
 *
 * 依赖方向：只依赖 `@ventogame/core` 与 graphics 自身 API，不依赖具体后端。
 */

import { EngineError } from '@ventogame/core';

import type { GraphicsDevice } from './device';
import type {
  RenderTarget,
  RenderTargetDescriptor,
  ResolvedRenderTargetDescriptor,
} from './render-target';
import { resolveRenderTargetDescriptor } from './render-target';

export interface TransientTargetPoolStats {
  readonly frameOpen: boolean;
  readonly live: number;
  readonly bytes: number;
  readonly inUse: number;
  readonly created: number;
  readonly reused: number;
  readonly released: number;
  readonly destroyed: number;
  readonly disposed: boolean;
}

interface PooledTarget {
  readonly target: RenderTarget;
  inUse: boolean;
  /** 最近一次 release 所在的帧序号；`null` 表示创建后尚未 release。 */
  releasedAtFrame: number | null;
}

/**
 * 临时目标匹配键（唯一实现，ADR-0021 §2）。
 *
 * 只取参与复用的规格字段；`label` / `isScreen` 不参与。
 * `TransientTargetPool` 与 `RenderGraph` 共用本函数，避免两处匹配规则漂移。
 */
export function transientTargetMatchKey(
  value:
    | Pick<
        RenderTarget,
        | 'width'
        | 'height'
        | 'colorFormat'
        | 'depthFormat'
        | 'sampleCount'
        | 'mipmaps'
        | 'filter'
        | 'wrap'
      >
    | ResolvedRenderTargetDescriptor,
): string {
  return [
    `w=${value.width}`,
    `h=${value.height}`,
    `color=${value.colorFormat}`,
    `depth=${value.depthFormat ?? 'none'}`,
    `samples=${value.sampleCount}`,
    `mipmaps=${value.mipmaps ? '1' : '0'}`,
    `filter=${value.filter}`,
    `wrap=${value.wrap}`,
  ].join('|');
}

export class TransientTargetPool {
  private readonly entries = new Map<RenderTarget, PooledTarget>();
  private frameOpen = false;
  private disposed = false;
  /** 帧序号；`beginFrame()` 递增，`0` 表示尚未开始过帧。 */
  private frameIndex = 0;
  private created = 0;
  private reused = 0;
  private released = 0;
  private destroyed = 0;

  /** 池绑定的设备（ADR-0021：RenderGraph.compile / execute 用它做设备绑定校验）。 */
  readonly device: GraphicsDevice;

  constructor(device: GraphicsDevice) {
    this.device = device;
  }

  /** 开启一帧。已在帧中或已 dispose 时抛 `INVALID_STATE`。 */
  beginFrame(): void {
    this.assertNotDisposed();
    if (this.frameOpen) {
      throw new EngineError('INVALID_STATE', 'TransientTargetPool 已在一帧内，不能重复 beginFrame', {
        hint: '先 endFrame() 结束当前帧，再开始下一帧',
      });
    }
    // 调用方绕过池销毁的空闲目标不能进入本帧的复用候选。
    this.pruneDestroyedEntries();
    this.frameIndex += 1;
    this.frameOpen = true;
  }

  /**
   * 获取与描述符匹配的临时 RenderTarget。
   *
   * - 只能在帧内调用，否则 `INVALID_STATE`；
   * - `desc.isScreen === true` 拒绝（屏幕目标不属于临时目标），抛 `INVALID_ARGUMENT`；
   * - 仅复用上一帧及更早 release 的空闲目标；
   * - 无匹配空闲目标时新建并纳入池管理。
   */
  acquire(desc: RenderTargetDescriptor): RenderTarget {
    this.assertNotDisposed();
    if (!this.frameOpen) {
      throw new EngineError('INVALID_STATE', 'TransientTargetPool 不在帧内，不能 acquire', {
        hint: '先 beginFrame()',
      });
    }
    if (desc.isScreen === true) {
      throw new EngineError(
        'INVALID_ARGUMENT',
        '临时 RenderTarget 池不接受屏幕目标（isScreen: true）',
        {
          hint: '屏幕目标由 device.getScreenRenderTarget() 提供，不参与临时目标复用',
        },
      );
    }

    const resolved = resolveRenderTargetDescriptor(desc);
    const key = transientTargetMatchKey(resolved);
    this.pruneDestroyedEntries();

    for (const entry of this.entries.values()) {
      if (entry.inUse) continue;
      // releasedAtFrame 为 null 的目标仍在使用（或刚创建），不可复用；
      // 本帧 release 的目标最早下一帧才可复用。
      if (entry.releasedAtFrame === null || entry.releasedAtFrame >= this.frameIndex) continue;
      if (transientTargetMatchKey(entry.target) !== key) continue;
      entry.inUse = true;
      this.reused += 1;
      return entry.target;
    }

    const target = this.device.createRenderTarget(resolved);
    this.entries.set(target, { target, inUse: true, releasedAtFrame: null });
    this.created += 1;
    return target;
  }

  /**
   * 归还一个由本池 acquire 的目标，使其可在后续帧复用。
   *
   * 调用方必须归还同一池 acquire 的、当前 inUse 的目标；否则：
   * 帧未开启 / 不在使用中（重复 release 或已 release）→ `INVALID_STATE`；
   * 目标不属于该池 → `INVALID_ARGUMENT`。
   */
  release(target: RenderTarget): void {
    this.assertNotDisposed();
    if (!this.frameOpen) {
      throw new EngineError('INVALID_STATE', 'TransientTargetPool 不在帧内，不能 release', {
        hint: '先 beginFrame()',
      });
    }
    const entry = this.entries.get(target);
    if (entry === undefined) {
      throw new EngineError('INVALID_ARGUMENT', 'RenderTarget 不属于该 TransientTargetPool', {
        hint: '只能 release 通过本池 acquire 且仍在池中的目标',
      });
    }
    if (!entry.inUse) {
      throw new EngineError(
        'INVALID_STATE',
        `RenderTarget #${target.id} 当前不在使用中，不能重复 release`,
        { hint: '每个目标每次 acquire 只能 release 一次，且必须在本帧内归还' },
      );
    }

    entry.inUse = false;
    entry.releasedAtFrame = this.frameIndex;
    this.released += 1;

    if (target.destroyed) {
      // 调用方绕过池直接 destroy：release 本身合法，但目标已无法复用，移出池。
      // 销毁不是池触发的，不计入 destroyed 计数。
      this.entries.delete(target);
    }
  }

  /**
   * 结束一帧。
   *
   * - 帧未开启或已 dispose → `INVALID_STATE`；
   * - 仍有 inUse 目标 → `INVALID_STATE`，且保持帧仍开启，调用方可 release 后重试；
   * - 本帧 release 的目标进入下一帧可复用空闲池；
   * - 本帧未被 acquire 的旧空闲目标被显式销毁（`destroyed++`）。
   */
  endFrame(): void {
    this.assertNotDisposed();
    if (!this.frameOpen) {
      throw new EngineError('INVALID_STATE', 'TransientTargetPool 当前不在帧内，不能 endFrame', {
        hint: 'endFrame() 必须与 beginFrame() 成对调用',
      });
    }

    this.pruneDestroyedEntries();
    const inUse = this.countInUseEntries();
    if (inUse > 0) {
      throw new EngineError(
        'INVALID_STATE',
        `帧内仍有 ${inUse} 个未 release 的临时 RenderTarget，不能 endFrame`,
        {
          details: { inUse },
          hint: '先 release 所有仍在使用的目标，再重试 endFrame()',
        },
      );
    }

    for (const [target, entry] of this.entries) {
      // 本帧 release 的目标保留，供下一帧复用；其余旧空闲目标销毁。
      if (entry.releasedAtFrame === this.frameIndex) continue;
      target.destroy();
      this.entries.delete(target);
      this.destroyed += 1;
    }

    this.frameOpen = false;
  }

  /**
   * 释放池：只能在无进行中帧且无 inUse 目标时调用，否则 `INVALID_STATE`。
   * 销毁池内全部目标（`destroyed++`）并将其标记为 disposed。
   * 之后所有生命周期操作抛 `INVALID_STATE`。
   */
  dispose(): void {
    this.assertNotDisposed();
    if (this.frameOpen) {
      throw new EngineError('INVALID_STATE', '有进行中的帧，不能 dispose TransientTargetPool', {
        hint: '先 endFrame() 结束当前帧',
      });
    }
    this.pruneDestroyedEntries();
    const inUse = this.countInUseEntries();
    if (inUse > 0) {
      throw new EngineError(
        'INVALID_STATE',
        `仍有 ${inUse} 个正在使用的临时 RenderTarget，不能 dispose`,
        {
          details: { inUse },
          hint: '先 release 所有仍在使用的目标',
        },
      );
    }

    for (const [target] of this.entries) {
      target.destroy();
      this.destroyed += 1;
    }
    this.entries.clear();
    this.disposed = true;
  }

  /** 当前统计快照。只读查询在 dispose 后仍可调用，用于观察 `disposed` 等状态。 */
  getStats(): TransientTargetPoolStats {
    let live = 0;
    let bytes = 0;
    let inUse = 0;
    for (const entry of this.entries.values()) {
      if (entry.target.destroyed) continue;
      live += 1;
      bytes += entry.target.estimatedBytes;
      if (entry.inUse) inUse += 1;
    }
    return {
      frameOpen: this.frameOpen,
      live,
      bytes,
      inUse,
      created: this.created,
      reused: this.reused,
      released: this.released,
      destroyed: this.destroyed,
      disposed: this.disposed,
    };
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new EngineError('INVALID_STATE', 'TransientTargetPool 已 dispose，不能再使用', {
        hint: 'dispose 后池的生命周期操作均无效；需要临时目标请创建新的池',
      });
    }
  }

  private countInUseEntries(): number {
    let count = 0;
    for (const entry of this.entries.values()) {
      if (entry.inUse) count += 1;
    }
    return count;
  }

  /** 移除被调用方绕过池 destroy 的目标，避免把死目标当空闲目标复用。 */
  private pruneDestroyedEntries(): void {
    for (const [target] of this.entries) {
      if (target.destroyed) this.entries.delete(target);
    }
  }
}
