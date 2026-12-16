/**
 * 环境渲染包内部校验辅助（纯 TypeScript，无 DOM / 平台 / 文件系统依赖）。
 */

import { EngineError } from '@ventogame/core';

import type { ShaderBindingMeta } from '@ventogame/graphics';

/** 参数校验失败时抛 `EngineError('INVALID_ARGUMENT')`（带可操作 hint）。 */
export function invalidArgument(message: string, hint: string): never {
  throw new EngineError('INVALID_ARGUMENT', message, { hint });
}

export function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function assertNonEmptyString(value: unknown, what: string, hint: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    invalidArgument(`${what} 必须是非空字符串`, hint);
  }
  return value;
}

/** 校验 `ShaderBindingMeta` 的纯数据形状（不解释绑定内容）。 */
export function assertBindingsShape(
  value: unknown,
  what: string,
  hint: string,
): ShaderBindingMeta {
  if (
    !isRecord(value) ||
    !Array.isArray(value['uniformBlocks']) ||
    !Array.isArray(value['textures'])
  ) {
    invalidArgument(
      `${what} 必须是 ShaderBindingMeta（{ uniformBlocks: [], textures: [] }）`,
      hint,
    );
  }
  return value as unknown as ShaderBindingMeta;
}
