/**
 * 脏标记集合。
 *
 * 用于"按需更新"：Transform 重算、UI 布局、资源清理等都不应每帧全量执行
 * （`docs/architecture/00-overview.md` §6）。
 */

export class DirtySet<T> {
  private readonly marked = new Set<T>();

  get size(): number {
    return this.marked.size;
  }

  get isEmpty(): boolean {
    return this.marked.size === 0;
  }

  /** 标记为脏。重复标记不产生重复项。 */
  mark(key: T): void {
    this.marked.add(key);
  }

  /** 批量标记。 */
  markAll(keys: Iterable<T>): void {
    for (const key of keys) {
      this.marked.add(key);
    }
  }

  has(key: T): boolean {
    return this.marked.has(key);
  }

  /** 取出全部脏项并清空。顺序为标记顺序（Set 保持插入序）。 */
  drain(): T[] {
    if (this.marked.size === 0) return [];
    const out = [...this.marked];
    this.marked.clear();
    return out;
  }

  clear(): void {
    this.marked.clear();
  }
}
