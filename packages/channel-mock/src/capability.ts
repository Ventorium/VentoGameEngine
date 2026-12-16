/**
 * Capability 覆写解析与校验。
 *
 * 规则（红线 14）：能力缺失必须如实表达；Mock 渠道只接受合法的 `Capability`
 * 或 boolean 简写（true → available，false → unavailable + NOT_SUPPORTED）。
 */

import {
  isCapabilityAvailable,
  type Capability,
  type CapabilityUnavailableReason,
} from '@ventogame/platform-services';

import type { MockCapabilityInput, MockConfigIssue } from './types';
import { clonePlain, freezeDeep, isPlainObject, readNonEmptyString } from './util';

const CAPABILITY_STATUSES = ['available', 'unavailable', 'degraded', 'opt-in'] as const;
const CAPABILITY_REASONS = [
  'NOT_SUPPORTED',
  'REQUIRES_OPT_IN',
  'REQUIRES_ISOLATED_CONTEXT',
  'REQUIRES_PLATFORM_APPROVAL',
  'REQUIRES_SERVER',
  'SERVICE_NOT_PROVIDED',
  'ENVIRONMENT_DISABLED',
  'UNKNOWN',
] as const;
const CAPABILITY_REASON_SET: ReadonlySet<string> = new Set(CAPABILITY_REASONS);

function isUnavailableReason(value: unknown): value is CapabilityUnavailableReason {
  return typeof value === 'string' && CAPABILITY_REASON_SET.has(value);
}

/** 校验单个能力覆写输入；返回空数组表示合法。 */
export function validateCapabilityInput(value: unknown, path: string): MockConfigIssue[] {
  if (typeof value === 'boolean') {
    return [];
  }
  if (!isPlainObject(value)) {
    return [{ path, message: '能力声明必须是 boolean 或 Capability 对象' }];
  }
  const status = value['status'];
  if (typeof status !== 'string' || !(CAPABILITY_STATUSES as readonly string[]).includes(status)) {
    return [
      {
        path: `${path}/status`,
        message: `未知的 Capability status：${String(status)}`,
        hint: `可选值：${CAPABILITY_STATUSES.join(' / ')}`,
      },
    ];
  }

  const issues: MockConfigIssue[] = [];
  const keys = Object.keys(value);
  const allowedKeys =
    status === 'available'
      ? ['status']
      : status === 'unavailable'
        ? ['status', 'reason', 'detail']
        : status === 'degraded'
          ? ['status', 'reason', 'fallback', 'detail']
          : ['status', 'extension', 'detail'];
  for (const key of keys) {
    if (!allowedKeys.includes(key)) {
      issues.push({ path: `${path}/${key}`, message: `status=${status} 不允许字段 "${key}"` });
    }
  }
  if (value['detail'] !== undefined && typeof value['detail'] !== 'string') {
    issues.push({ path: `${path}/detail`, message: 'detail 必须是字符串' });
  }

  if (status === 'unavailable' || status === 'degraded') {
    if (!isUnavailableReason(value['reason'])) {
      issues.push({
        path: `${path}/reason`,
        message: `不可用原因必须是 ${CAPABILITY_REASONS.join(' / ')} 之一`,
      });
    }
  }
  if (status === 'degraded' && readNonEmptyString(value['fallback']) === undefined) {
    issues.push({ path: `${path}/fallback`, message: 'degraded 必须提供非空 fallback 描述' });
  }
  if (status === 'opt-in' && readNonEmptyString(value['extension']) === undefined) {
    issues.push({ path: `${path}/extension`, message: 'opt-in 必须提供非空 extension 键' });
  }
  return issues;
}

/** 解析覆写输入为最终 Capability（深拷贝 + 冻结）。 */
export function resolveCapability(input: MockCapabilityInput | undefined, fallback: Capability): Capability {
  if (input === undefined) {
    return freezeDeep(clonePlain(fallback));
  }
  if (typeof input === 'boolean') {
    return input
      ? Object.freeze({ status: 'available' as const })
      : Object.freeze({ status: 'unavailable' as const, reason: 'NOT_SUPPORTED' as const });
  }
  return freezeDeep(clonePlain(input));
}

/** 纯类型守卫的别名（供内部阅读方便）。 */
export function capabilityAvailable(capability: Capability): boolean {
  return isCapabilityAvailable(capability);
}
