/**
 * Idle 资源 LRU 跟踪器（纯数据结构，不负责资源释放）。
 *
 * 排序键为 `(lastUsedAt, sequence)` 升序：时间戳来自注入 clock；同一时间戳内按插入/触碰顺序
 * 稳定排序，保证测试确定性。触碰（进入 Idle 或缓存命中后重新进入 Idle）会刷新两者。
 */

import type { AssetId } from './types';

export interface LruEntryView {
  readonly assetId: AssetId;
  readonly bytes: number;
  readonly lastUsedAt: number;
  readonly sequence: number;
}

interface LruEntry {
  assetId: AssetId;
  bytes: number;
  lastUsedAt: number;
  sequence: number;
}

export class LruTracker {
  private readonly entries = new Map<AssetId, LruEntry>();
  private sequence = 0;

  /** 插入或触碰（重置 lastUsedAt 与 sequence）。 */
  insertOrTouch(assetId: AssetId, bytes: number, now: number): LruEntryView {
    this.sequence += 1;
    const entry: LruEntry = {
      assetId,
      bytes: Math.max(0, bytes),
      lastUsedAt: now,
      sequence: this.sequence,
    };
    this.entries.set(assetId, entry);
    return { ...entry };
  }

  remove(assetId: AssetId): boolean {
    return this.entries.delete(assetId);
  }

  has(assetId: AssetId): boolean {
    return this.entries.has(assetId);
  }

  get size(): number {
    return this.entries.size;
  }

  get(assetId: AssetId): LruEntryView | undefined {
    const entry = this.entries.get(assetId);
    return entry === undefined ? undefined : { ...entry };
  }

  totalBytes(): number {
    let total = 0;
    for (const entry of this.entries.values()) total += entry.bytes;
    return total;
  }

  /** 按 LRU 顺序（最久未使用在前）返回快照。 */
  list(): readonly LruEntryView[] {
    return [...this.entries.values()]
      .sort((a, b) => {
        if (a.lastUsedAt !== b.lastUsedAt) return a.lastUsedAt - b.lastUsedAt;
        return a.sequence - b.sequence;
      })
      .map((entry) => ({ ...entry }));
  }

  /** 返回最久未使用的条目（不从表中移除）。 */
  peekOldest(): LruEntryView | undefined {
    return this.list()[0];
  }

  /** 弹出最久未使用的条目（从表中移除）。 */
  popOldest(): LruEntryView | undefined {
    const oldest = this.peekOldest();
    if (oldest !== undefined) this.entries.delete(oldest.assetId);
    return oldest;
  }

  clear(): void {
    this.entries.clear();
  }
}
