#!/usr/bin/env bun
/**
 * `vento` CLI 入口 —— Agent 在 P0 阶段的主要工作面。
 *
 * 约束：
 * - 无交互、无 TTY 依赖；
 * - 所有命令支持 `--json`（stdout 单个 JSON 对象，日志/诊断走 stderr）；
 * - 退出码：0 成功 / 1 校验或操作失败 / 2 用法错误 / 3 内部错误；
 * - 写操作只走 agent-sdk 的 Project API，CLI 不自己读写项目文件；
 * - 不引入第三方参数解析库（零依赖）。
 */

import { isAbsolute, resolve } from 'node:path';

import {
  COMMON_FLAGS,
  PROJECT_FLAG,
  flagValue,
  parseArgs,
  type CommandArgSpec,
  type FlagSpec,
  type ParsedArgs,
  type PositionalSpec,
} from './args';
import { UsageError, UnimplementedError, internalErrors } from './errors';
import { cmdComponents, cmdComponentAdd, cmdComponentRemove, cmdComponentUpdate } from './commands-scene';
import { cmdEntityAdd, cmdEntityRemove, cmdEntityUpdate } from './commands-scene';
import { cmdSceneCreate, cmdSceneInspect, cmdSceneUpdate } from './commands-scene';
import { cmdFormat, cmdFixRefs, cmdGetSchema, cmdInit, cmdInspect, cmdLog, cmdRollback, cmdValidate } from './commands-project';
import { cmdBuild } from './commands-build';
import { emit, failureEnvelope, type JsonEnvelope, type TextLine } from './output';
import { failOutcome, type CommandContext, type CommandOutcome, type CommandHandler } from './context';

/** 命令规格：参数表 + handler + 帮助摘要。 */
interface CommandSpec {
  readonly group: string;
  readonly summary: string;
  readonly spec: CommandArgSpec;
  readonly handler: CommandHandler;
  /** 写操作命令（帮助里标注）。 */
  readonly write?: boolean;
}

const projectFlags: readonly FlagSpec[] = [...COMMON_FLAGS, PROJECT_FLAG];

const f = (name: string, valueName: string, description: string): FlagSpec => ({
  name,
  type: 'string',
  valueName,
  description,
});
const b = (name: string, description: string): FlagSpec => ({ name, type: 'boolean', description });
const p = (name: string, required: boolean, description: string): PositionalSpec => ({ name, required, description });

const COMMANDS: Readonly<Record<string, CommandSpec>> = {
  init: {
    group: '项目',
    summary: '在目标目录创建合法项目骨架',
    spec: {
      flags: [...COMMON_FLAGS, f('id', '<id>', '项目稳定 ID（小写字母/数字/连字符）'), f('name', '<name>', '项目显示名'), f('dir', '<path>', '目标目录（缺省当前目录）'), b('force', '目标目录非空时仍继续')],
      positionals: [],
    },
    handler: cmdInit,
    write: true,
  },
  inspect: {
    group: '项目',
    summary: '输出机器可读的项目结构摘要',
    spec: { flags: projectFlags, positionals: [] },
    handler: cmdInspect,
  },
  validate: {
    group: '项目',
    summary: 'Schema + 语义 + 规范化 + 引用完整性校验',
    spec: {
      flags: [...projectFlags, b('include-script-warnings', '附带脚本警告'), f('bundle-budget', '<bytes>', 'bundle 体积预算（字节，超出只警告）')],
      positionals: [],
    },
    handler: cmdValidate,
  },
  'get-schema': {
    group: '项目',
    summary: '输出 JSON Schema 文档',
    spec: { flags: COMMON_FLAGS, positionals: [p('kind', true, 'Schema 类型'), p('name', false, 'Schema 名（可选）')] },
    handler: cmdGetSchema,
  },
  fmt: {
    group: '项目',
    summary: '把所有项目 JSON 规范化为 canonical 形式',
    spec: { flags: projectFlags, positionals: [] },
    handler: cmdFormat,
    write: true,
  },
  'fix-refs': {
    group: '项目',
    summary: '以 UID 为准修复 path 引用',
    spec: { flags: projectFlags, positionals: [] },
    handler: cmdFixRefs,
    write: true,
  },
  rollback: {
    group: '项目',
    summary: '按 operationId 回滚一次写操作',
    spec: { flags: projectFlags, positionals: [p('operationId', true, '写操作返回的 operationId')] },
    handler: cmdRollback,
    write: true,
  },
  log: {
    group: '项目',
    summary: '列出操作日志',
    spec: { flags: projectFlags, positionals: [] },
    handler: cmdLog,
  },
  components: {
    group: '组件',
    summary: '列出已注册组件及其 JSON Schema',
    spec: { flags: projectFlags, positionals: [] },
    handler: cmdComponents,
  },
  'scene create': {
    group: '场景',
    summary: '新建场景并登记 UID',
    spec: {
      flags: [...projectFlags, f('id', '<id>', '场景稳定 ID'), f('name', '<name>', '显示名'), f('path', '<path>', '场景文件路径'), f('spec', '<file|->', '完整场景规格 JSON（含 id/ entities 等）')],
      positionals: [],
    },
    handler: cmdSceneCreate,
    write: true,
  },
  'scene inspect': {
    group: '场景',
    summary: '输出场景实体树 / 组件清单 / 引用清单',
    spec: { flags: projectFlags, positionals: [p('sceneId', true, '场景 ID')] },
    handler: cmdSceneInspect,
  },
  'scene update': {
    group: '场景',
    summary: '对场景文档应用 JSON Patch',
    spec: { flags: [...projectFlags, f('patch', '<file|->', 'JSON Patch 数组（内联 JSON / 文件 / -）')], positionals: [p('sceneId', true, '场景 ID')] },
    handler: cmdSceneUpdate,
    write: true,
  },
  'entity add': {
    group: '实体',
    summary: '在场景中新增实体',
    spec: { flags: [...projectFlags, f('spec', '<file|->', '实体规格 JSON（含 id、可选 components）')], positionals: [p('sceneId', true, '场景 ID')] },
    handler: cmdEntityAdd,
    write: true,
  },
  'entity remove': {
    group: '实体',
    summary: '删除实体（有子实体默认拒绝）',
    spec: { flags: [...projectFlags, b('cascade', '级联删除整棵子树')], positionals: [p('sceneId', true, '场景 ID'), p('entityId', true, '实体 ID')] },
    handler: cmdEntityRemove,
    write: true,
  },
  'entity update': {
    group: '实体',
    summary: '用 JSON Patch 改实体名 / parent / 顺序',
    spec: { flags: [...projectFlags, f('patch', '<file|->', 'JSON Patch 数组')], positionals: [p('sceneId', true, '场景 ID'), p('entityId', true, '实体 ID')] },
    handler: cmdEntityUpdate,
    write: true,
  },
  'component add': {
    group: '组件',
    summary: '给实体挂载组件',
    spec: {
      flags: [...projectFlags, f('props', '<file|->', '组件 props JSON')],
      positionals: [p('sceneId', true, '场景 ID'), p('entityId', true, '实体 ID'), p('type', true, '组件类型')],
    },
    handler: cmdComponentAdd,
    write: true,
  },
  'component update': {
    group: '组件',
    summary: '用 JSON Patch 更新组件实例',
    spec: {
      flags: [...projectFlags, f('patch', '<file|->', 'JSON Patch 数组')],
      positionals: [p('sceneId', true, '场景 ID'), p('entityId', true, '实体 ID'), p('type', true, '组件类型')],
    },
    handler: cmdComponentUpdate,
    write: true,
  },
  'component remove': {
    group: '组件',
    summary: '从实体卸载组件',
    spec: {
      flags: projectFlags,
      positionals: [p('sceneId', true, '场景 ID'), p('entityId', true, '实体 ID'), p('type', true, '组件类型')],
    },
    handler: cmdComponentRemove,
    write: true,
  },
  build: {
    group: '构建',
    summary: '校验目标/渠道组合并生成平台配置与构建产物清单',
    spec: {
      flags: [
        ...projectFlags,
        f('target', '<name>', '项目清单 targets 中声明的目标名（与 --platform/--channel 二选一）'),
        f('platform', '<platform>', '运行平台（如 browser / wechat；需与 --channel 搭配）'),
        f('channel', '<channel>', '发行渠道（缺省 none；未实现组合会报错并列出可用组合）'),
        f('out', '<dir>', '输出目录（缺省项目根下 builds/<targetName>）'),
        b('dry-run', '只校验与规划，不写入产物'),
      ],
      positionals: [],
    },
    handler: cmdBuild,
  },
};

/** 本波未实现、但用户可能尝试的命令（给出明确提示而不是"未知命令"）。 */
const UNIMPLEMENTED: Readonly<Record<string, string>> = {
  mcp: 'MCP Server 推迟到 CLI 稳定之后（见 docs/roadmap.md 的 2026-12-15 决议）',
  dev: '开发服务器依赖 P1 渲染能力',
  run: '运行游戏依赖 P1 运行态',
  test: '运行态测试依赖 P1 运行态',
  screenshot: '截图依赖 P1 渲染后端',
  assets: '资源管线属 P2',
  bundles: '资源分组属 P2',
  services: '平台服务实现属 P4/P5（ADR-0013）',
};

const HELP_GROUPS = ['项目', '场景', '实体', '组件', '构建'] as const;

function printGeneralHelp(): void {
  const lines: string[] = [
    'vento — VentoGame 命令行工具（项目、场景编辑与构建）',
    '',
    '用法：vento <command> [options]',
    '',
    '命令：',
  ];
  for (const group of HELP_GROUPS) {
    lines.push(`  ${group}：`);
    for (const [name, spec] of Object.entries(COMMANDS)) {
      if (spec.group === group) {
        const mark = spec.write === true ? ' ✎' : '';
        lines.push(`    ${name.padEnd(20)} ${spec.summary}${mark}`);
      }
    }
  }
  lines.push('', '全局选项：', '  --json               stdout 输出单个 JSON 对象', '  --specs <dir>        specs/ 目录（缺省用工具链内置）', '  --help               显示帮助', '  --version            显示版本', '', '退出码：0 成功 / 1 校验或操作失败 / 2 用法错误 / 3 内部错误', '说明：✎ 标记为写操作，其结果可用 `vento rollback <operationId>` 回滚。');
  process.stdout.write(`${lines.join('\n')}\n`);
}

function printCommandHelp(name: string, spec: CommandSpec): void {
  const lines: string[] = [`vento ${name} — ${spec.summary}`, '', '用法：', `  vento ${name}${spec.spec.positionals.map((item) => (item.required ? ` <${item.name}>` : ` [${item.name}]`)).join('')} [options]`, ''];
  if (spec.spec.positionals.length > 0) {
    lines.push('位置参数：');
    for (const item of spec.spec.positionals) {
      lines.push(`  ${item.name.padEnd(16)} ${item.description}${item.required ? '（必填）' : ''}`);
    }
    lines.push('');
  }
  lines.push('选项：');
  for (const flag of spec.spec.flags) {
    const usage = flag.type === 'boolean' ? `--${flag.name}` : `--${flag.name} ${flag.valueName ?? '<value>'}`;
    lines.push(`  ${usage.padEnd(28)} ${flag.description}`);
  }
  process.stdout.write(`${lines.join('\n')}\n`);
}

/** 把第一个非 flag 的 token 视为命令名，支持两段命令（scene create 等）。 */
function readCommandName(argv: readonly string[]): { name: string; args: readonly string[] } {
  const first = argv[0] ?? '';
  if (first.startsWith('-')) {
    return { name: first, args: argv.slice(1) };
  }
  const second = argv[1] ?? '';
  if (!second.startsWith('-')) {
    const twoWord = `${first} ${second}`;
    if (twoWord in COMMANDS) {
      return { name: twoWord, args: argv.slice(2) };
    }
  }
  return { name: first, args: argv.slice(1) };
}

function buildContext(named: string, parsed: ParsedArgs): CommandContext {
  const projectArg = flagValue(parsed, 'project');
  const specsArg = flagValue(parsed, 'specs');
  const dirArg = flagValue(parsed, 'dir');
  const baseArg = named === 'init' ? dirArg : projectArg;
  const root = baseArg === undefined ? process.cwd() : isAbsolute(baseArg) ? baseArg : resolve(process.cwd(), baseArg);
  return {
    root,
    specsDir: specsArg === undefined ? undefined : isAbsolute(specsArg) ? specsArg : resolve(process.cwd(), specsArg),
  };
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || (argv[0] === '--help')) {
    printGeneralHelp();
    return 0;
  }
  if (argv[0] === '--version') {
    process.stdout.write('vento 0.1.0\n');
    return 0;
  }

  const json = argv.includes('--json');
  const { name, args } = readCommandName(argv);
  if (name === '--json') {
    // 只有 --json 没有命令
    printGeneralHelp();
    return 0;
  }

  const command = name;
  let outcome: CommandOutcome;

  try {
    if (name in UNIMPLEMENTED) {
      throw new UnimplementedError(name, UNIMPLEMENTED[name] ?? '');
    }
    if (name === 'help') {
      const target = args[0];
      if (target === undefined) {
        printGeneralHelp();
        return 0;
      }
      const spec = COMMANDS[target];
      if (spec === undefined) {
        throw new UsageError(`未知命令 "${target}"`, `可用命令：${Object.keys(COMMANDS).join(' / ')}`);
      }
      printCommandHelp(target, spec);
      return 0;
    }
    const spec = COMMANDS[name];
    if (spec === undefined) {
      throw new UsageError(
        `未知命令 "${name}"`,
        `可用命令：${Object.keys(COMMANDS).join(' / ')}；运行 \`vento help\` 查看用法`,
      );
    }
    const parsed = parseArgs(name, spec.spec, args);
    if (parsed.flags.has('help')) {
      printCommandHelp(name, spec);
      return 0;
    }
    const ctx = buildContext(name, parsed);
    outcome = await spec.handler(parsed, ctx);
  } catch (error) {
    if (error instanceof UsageError || error instanceof UnimplementedError) {
      outcome = failOutcome(command, error.errors, 2);
    } else {
      outcome = failOutcome(command, internalErrors(error), 3);
    }
  }

  // 顶层 `--json` 若被单点传给子命令解析，则它在 parsed.flags 里；这里我们以全局 argv 为准。
  emit(json, outcome.envelope, outcome.human satisfies readonly TextLine[]);
  return outcome.exitCode;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    const envelope: JsonEnvelope = failureEnvelope('main', internalErrors(error), 3);
    process.stdout.write(`${JSON.stringify(envelope)}\n`);
    process.exitCode = 3;
  });

