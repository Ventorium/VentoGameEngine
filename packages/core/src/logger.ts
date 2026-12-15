/**
 * 最小日志设施。
 *
 * 约束：不依赖 `console` 的平台差异，输出通过可注入的 sink，
 * 以便在小游戏、Headless、Studio Console 中复用同一套代码。
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogRecord {
  readonly level: LogLevel;
  readonly scope: string;
  readonly message: string;
  readonly timestampMs: number;
  readonly data?: unknown;
}

export interface LogSink {
  write(record: LogRecord): void;
}

const LEVEL_ORDER: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

/** 默认 sink：输出到 console（小游戏与浏览器都提供）。 */
export const consoleSink: LogSink = {
  write(record) {
    const prefix = `[${record.scope}]`;
    const args: unknown[] = record.data === undefined ? [prefix, record.message] : [prefix, record.message, record.data];
    switch (record.level) {
      case 'debug':
      case 'info':
        console.log(...args);
        break;
      case 'warn':
        console.warn(...args);
        break;
      case 'error':
        console.error(...args);
        break;
    }
  },
};

export interface LoggerOptions {
  readonly sink?: LogSink;
  readonly minLevel?: LogLevel;
  /** 时间来源，Headless 模式下可注入虚拟时钟。 */
  readonly now?: () => number;
}

export class Logger {
  constructor(
    readonly scope: string,
    private readonly options: LoggerOptions = {},
  ) {}

  child(scope: string): Logger {
    return new Logger(`${this.scope}/${scope}`, this.options);
  }

  debug(message: string, data?: unknown): void {
    this.write('debug', message, data);
  }

  info(message: string, data?: unknown): void {
    this.write('info', message, data);
  }

  warn(message: string, data?: unknown): void {
    this.write('warn', message, data);
  }

  error(message: string, data?: unknown): void {
    this.write('error', message, data);
  }

  private write(level: LogLevel, message: string, data?: unknown): void {
    const minLevel = this.options.minLevel ?? 'info';
    if (LEVEL_ORDER[level] < LEVEL_ORDER[minLevel]) return;

    const sink = this.options.sink ?? consoleSink;
    const now = this.options.now ?? Date.now;
    sink.write({
      level,
      scope: this.scope,
      message,
      timestampMs: now(),
      ...(data === undefined ? {} : { data }),
    });
  }
}
