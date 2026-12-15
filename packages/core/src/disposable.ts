/**
 * 显式释放设施。
 *
 * 约束（AGENTS.md 红线 5）：资源不得依赖 GC 释放，必须显式释放。
 * 所有持有资源或订阅的对象都应实现 `Disposable`，并由 `DisposableStore` 统一管理。
 */

export interface Disposable {
  dispose(): void;
}

export function toDisposable(fn: () => void): Disposable {
  let done = false;
  return {
    dispose(): void {
      if (done) return;
      done = true;
      fn();
    },
  };
}

/**
 * 释放容器：按**注册的逆序**释放，保证依赖后建立的先释放。
 *
 * - `dispose()` 幂等。
 * - 单个释放失败不会中断其余释放；首个错误在全部释放完成后抛出。
 */
export class DisposableStore implements Disposable {
  private items: Disposable[] = [];
  private disposed = false;

  get isDisposed(): boolean {
    return this.disposed;
  }

  get size(): number {
    return this.items.length;
  }

  /** 登记一个 disposable。已释放的 store 会立即释放传入对象。 */
  add<T extends Disposable>(item: T): T {
    if (this.disposed) {
      item.dispose();
      return item;
    }
    this.items.push(item);
    return item;
  }

  /** 登记一个清理函数。 */
  addFn(fn: () => void): Disposable {
    return this.add(toDisposable(fn));
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    const items = this.items;
    this.items = [];

    let firstError: unknown;
    let hasError = false;
    for (let i = items.length - 1; i >= 0; i -= 1) {
      try {
        items[i]!.dispose();
      } catch (err) {
        if (!hasError) {
          hasError = true;
          firstError = err;
        }
      }
    }

    if (hasError) {
      throw firstError;
    }
  }
}
