/**
 * 自写参数解析（**不引入 commander / yargs**，零第三方依赖）。
 *
 * 支持：位置参数、`--flag value`、`--flag=value`、布尔 flag、`--` 之后全部按位置参数处理。
 * 未知 flag / 缺值 / 重复指定 / 位置参数个数不符 → `UsageError`（退出码 2）。
 *
 * 约定：
 * - 值以 `--` 开头的 token 不会被当成上一个 flag 的值（避免 `--name --json` 静默吞掉 flag）；
 * - 单独的 `-` 是**合法位置参数 / 值**（表示 stdin），只有 `-x` 形式才算未知短 flag；
 * - 布尔 flag 不接受 `=value`。
 */

import { UsageError } from './errors';

export type FlagType = 'string' | 'boolean';

export interface FlagSpec {
  /** 不含 `--` 前缀。 */
  readonly name: string;
  readonly type: FlagType;
  /** 用法里显示的值占位符，例如 `<dir>`。 */
  readonly valueName?: string;
  readonly description: string;
}

export interface PositionalSpec {
  readonly name: string;
  readonly required: boolean;
  readonly description: string;
}

export interface CommandArgSpec {
  readonly flags: readonly FlagSpec[];
  readonly positionals: readonly PositionalSpec[];
}

export interface ParsedArgs {
  readonly flags: ReadonlyMap<string, string | true>;
  readonly positionals: readonly string[];
}

/** 所有命令共有的 flag。 */
export const COMMON_FLAGS: readonly FlagSpec[] = [
  { name: 'json', type: 'boolean', description: '机器可读输出：stdout 只输出单个 JSON 对象' },
  { name: 'help', type: 'boolean', description: '显示该命令的帮助' },
  { name: 'specs', type: 'string', valueName: '<dir>', description: 'specs/ 目录（缺省用工具链自带的 specs/）' },
];

export const PROJECT_FLAG: FlagSpec = {
  name: 'project',
  type: 'string',
  valueName: '<dir>',
  description: '项目根目录（缺省当前工作目录）',
};

function flagSignature(flag: FlagSpec): string {
  return flag.type === 'boolean' ? `--${flag.name}` : `--${flag.name} ${flag.valueName ?? '<value>'}`;
}

function findFlag(spec: CommandArgSpec, name: string): FlagSpec | undefined {
  return spec.flags.find((flag) => flag.name === name);
}

export function parseArgs(commandName: string, spec: CommandArgSpec, argv: readonly string[]): ParsedArgs {
  const flags = new Map<string, string | true>();
  const positionals: string[] = [];
  let passthrough = false;

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === undefined) {
      continue;
    }

    if (passthrough) {
      positionals.push(token);
      continue;
    }
    if (token === '--') {
      passthrough = true;
      continue;
    }

    if (token.startsWith('--')) {
      const body = token.slice(2);
      if (body === '') {
        throw new UsageError(`命令 "${commandName}" 收到空的 flag "--"`, '`--` 之后应全部是位置参数；单独一个 `--` 没有意义');
      }
      const equals = body.indexOf('=');
      const name = equals < 0 ? body : body.slice(0, equals);
      const inlineValue = equals < 0 ? undefined : body.slice(equals + 1);
      const flag = findFlag(spec, name);
      if (flag === undefined) {
        throw new UsageError(
          `命令 "${commandName}" 不认识 flag --${name}`,
          `可用 flag：${spec.flags.map(flagSignature).join(' ') || '(无)'}；运行 \`vento help ${commandName}\` 查看完整用法`,
        );
      }
      if (flags.has(name)) {
        throw new UsageError(`flag --${name} 重复指定`, '每个 flag 只能出现一次；如需多个值请合并成一个 JSON 输入');
      }
      if (flag.type === 'boolean') {
        if (inlineValue !== undefined) {
          throw new UsageError(`布尔 flag --${name} 不接受值`, `写成 --${name} 即可；不需要 --${name}=true`);
        }
        flags.set(name, true);
        continue;
      }
      let value = inlineValue;
      if (value === undefined) {
        const next = argv[index + 1];
        if (next === undefined || next.startsWith('--')) {
          throw new UsageError(
            `flag --${name} 缺少值`,
            `写法：${flagSignature(flag)}；值以 -- 开头时请改用 --${name}=<value>`,
          );
        }
        value = next;
        index += 1;
      }
      flags.set(name, value);
      continue;
    }

    if (token.length > 1 && token.startsWith('-')) {
      throw new UsageError(
        `命令 "${commandName}" 不认识短 flag ${token}`,
        `本 CLI 只支持长 flag；可用 flag：${spec.flags.map(flagSignature).join(' ') || '(无)'}`,
      );
    }

    positionals.push(token);
  }

  const required = spec.positionals.filter((item) => item.required).length;
  if (positionals.length < required) {
    const missing = spec.positionals
      .slice(positionals.length)
      .filter((item) => item.required)
      .map((item) => `<${item.name}>`)
      .join(' ');
    throw new UsageError(
      `命令 "${commandName}" 缺少位置参数：${missing}`,
      `期望：${spec.positionals.map((item) => (item.required ? `<${item.name}>` : `[${item.name}]`)).join(' ') || '(无位置参数)'}`,
    );
  }
  if (positionals.length > spec.positionals.length) {
    throw new UsageError(
      `命令 "${commandName}" 收到多余的位置参数：${positionals.slice(spec.positionals.length).join(' ')}`,
      `期望：${spec.positionals.map((item) => (item.required ? `<${item.name}>` : `[${item.name}]`)).join(' ') || '(无位置参数)'}`,
    );
  }

  return { flags, positionals };
}

export function flagValue(args: ParsedArgs, name: string): string | undefined {
  const value = args.flags.get(name);
  return typeof value === 'string' ? value : undefined;
}

export function booleanFlag(args: ParsedArgs, name: string): boolean {
  return args.flags.get(name) === true;
}

export function requireFlag(args: ParsedArgs, commandName: string, name: string): string {
  const value = flagValue(args, name);
  if (value === undefined) {
    throw new UsageError(`命令 "${commandName}" 缺少必填 flag --${name}`, `运行 \`vento help ${commandName}\` 查看完整用法`);
  }
  return value;
}

export function positional(args: ParsedArgs, index: number): string | undefined {
  return args.positionals[index];
}

export function requirePositional(args: ParsedArgs, commandName: string, index: number): string {
  const value = args.positionals[index];
  if (value === undefined) {
    throw new UsageError(`命令 "${commandName}" 缺少位置参数 #${index + 1}`, `运行 \`vento help ${commandName}\` 查看完整用法`);
  }
  return value;
}

/** 解析非负整数的 flag 值（非法 → 用法错误）。 */
export function requireNonNegativeInteger(args: ParsedArgs, commandName: string, name: string): number {
  const text = requireFlag(args, commandName, name);
  if (!/^\d+$/.test(text)) {
    throw new UsageError(`flag --${name} 必须是非负整数，收到 "${text}"`, '例如 --bundle-budget 1048576');
  }
  return Number(text);
}
