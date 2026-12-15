/**
 * 类型化事件总线。
 *
 * Runtime Core 的基础设施之一：系统之间通过事件解耦，
 * 避免 Scheduler 每帧全量轮询（`docs/architecture/00-overview.md` §6）。
 */

export type Unsubscribe = () => void;

export type EventHandler<TPayload> = (payload: TPayload) => void;

/** 事件总线。`TEvents` 描述事件名到负载类型的映射。 */
export class EventBus<TEvents extends object> {
  private readonly handlers = new Map<keyof TEvents, Set<EventHandler<never>>>();

  on<K extends keyof TEvents>(type: K, handler: EventHandler<TEvents[K]>): Unsubscribe {
    let set = this.handlers.get(type);
    if (!set) {
      set = new Set();
      this.handlers.set(type, set);
    }
    const typed = handler as EventHandler<never>;
    set.add(typed);
    return () => this.off(type, handler);
  }

  /** 只触发一次，触发后自动移除。 */
  once<K extends keyof TEvents>(type: K, handler: EventHandler<TEvents[K]>): Unsubscribe {
    const off = this.on(type, (payload) => {
      off();
      handler(payload);
    });
    return off;
  }

  off<K extends keyof TEvents>(type: K, handler: EventHandler<TEvents[K]>): void {
    this.handlers.get(type)?.delete(handler as EventHandler<never>);
  }

  emit<K extends keyof TEvents>(type: K, payload: TEvents[K]): void {
    const set = this.handlers.get(type);
    if (!set) return;
    // 复制一份：允许 handler 在回调中增删订阅
    for (const handler of [...set]) {
      (handler as EventHandler<TEvents[K]>)(payload);
    }
  }

  listenerCount<K extends keyof TEvents>(type: K): number {
    return this.handlers.get(type)?.size ?? 0;
  }

  clear(): void {
    this.handlers.clear();
  }
}
