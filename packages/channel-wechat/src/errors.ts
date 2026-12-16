/**
 * 微信渠道 SDK 错误归一化与到 `ServiceError` / 广告四态的映射。
 *
 * 映射依据（本地官方镜像快照 2026-12-15，详见 README「平台事实来源」）：
 * - `RewardedVideoAd.onError` / `BannerAd.onError` / `InterstitialAd.onError` 错误码
 *   1000–1008（`errCode` 基础库 2.2.2+）：1004 = 无合适的广告（正常情形，应做形态兼容）；
 *   1005–1008 = 审核/驳回/封禁/关闭（平台拒绝）；1002 = 广告单元无效；
 *   1000/1001/1003 = 后端失败/参数错误/内部错误；
 * - `InterstitialAd.show()` reject 错误码 2001–2005：
 *   2001 = 小程序启动一定时间内不允许展示插屏广告 → `not_shown + startup-blocked`；
 *   2002/2003 = 频次/并发限制 → `not_shown + frequency-capped`；
 *   2004/2005 = 渲染失败/调用异常 → `PLATFORM_ERROR`。
 *
 * 注意：本仓库 `docs/platform/wechat-minigame.md` §9.1 记录「插屏启动期拦截 errCode 1004」，
 * 与镜像中官方 API 参考（`InterstitialAd.show.md` 2001；`*Ad.onError` 1004 = 无合适的广告）
 * 不一致。适配器以镜像 API 参考为准，并保留 `platformCode`/`platformMessage` 原样透传；
 * 主文档待协调者按官方站点复核后更新（见 README 与最终报告）。
 */

import type {
  AdErrorResult,
  AdNotShownReason,
  AdNotShownResult,
  AdResult,
  ServiceError,
  ServiceErrorCode,
  ServiceResult,
} from '@ventogame/platform-services';

import { describeUnknownError, isPlainObject } from './util';

/** 归一化后的 SDK 错误信息。 */
export interface WeChatSdkErrorInfo {
  readonly errCode?: number;
  readonly errMsg?: string;
}

export interface WeChatErrorOptions {
  readonly hint?: string;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly platformCode?: number | string;
  readonly platformMessage?: string;
}

function readErrCode(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function readErrMsg(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  return value.length > 0 ? value : undefined;
}

/** 把任意 SDK reject / throw / onError 参数归一化为 `{ errCode?, errMsg? }`。 */
export function normalizeSdkError(value: unknown): WeChatSdkErrorInfo | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value === 'string') {
    return value.length > 0 ? { errMsg: value } : undefined;
  }
  if (isPlainObject(value)) {
    const errCode = readErrCode(value['errCode']);
    const errMsg = readErrMsg(value['errMsg']) ?? readErrMsg(value['message']);
    if (errCode === undefined && errMsg === undefined) {
      return undefined;
    }
    return {
      ...(errCode === undefined ? {} : { errCode }),
      ...(errMsg === undefined ? {} : { errMsg }),
    };
  }
  if (value instanceof Error) {
    const errMsg = readErrMsg(value.message) ?? readErrMsg(value.name);
    return errMsg === undefined ? { errMsg: '未知错误' } : { errMsg };
  }
  return { errMsg: describeUnknownError(value) };
}

/** 合并主错误与兜底错误：主错误缺失的字段由兜底补齐（用于 reject 与 onError 互补）。 */
export function mergeSdkError(
  primary: WeChatSdkErrorInfo | undefined,
  fallback: WeChatSdkErrorInfo | undefined,
): WeChatSdkErrorInfo | undefined {
  if (primary === undefined) {
    return fallback;
  }
  if (fallback === undefined) {
    return primary;
  }
  const errCode = primary.errCode ?? fallback.errCode;
  const errMsg = primary.errMsg ?? fallback.errMsg;
  if (errCode === undefined && errMsg === undefined) {
    return undefined;
  }
  return {
    ...(errCode === undefined ? {} : { errCode }),
    ...(errMsg === undefined ? {} : { errMsg }),
  };
}

function platformFields(info: WeChatSdkErrorInfo | undefined): {
  readonly platformCode?: number | string;
  readonly platformMessage?: string;
} {
  if (info === undefined) {
    return {};
  }
  return {
    ...(info.errCode === undefined ? {} : { platformCode: info.errCode }),
    ...(info.errMsg === undefined ? {} : { platformMessage: info.errMsg }),
  };
}

/** 官方 onError 错误码说明（用于面向人/AI 的消息，不参与业务分支）。 */
export function describeWeChatErrorCode(errCode: number | undefined): string {
  switch (errCode) {
    case 1000:
      return '后端接口调用失败';
    case 1001:
      return '参数错误';
    case 1002:
      return '广告单元无效';
    case 1003:
      return '内部错误';
    case 1004:
      return '无合适的广告';
    case 1005:
      return '广告组件审核中';
    case 1006:
      return '广告组件被驳回';
    case 1007:
      return '广告组件被封禁';
    case 1008:
      return '广告单元已关闭';
    case 2001:
      return '小游戏启动一定时间内不允许展示插屏广告';
    case 2002:
      return '距离上次播放时间间隔不足';
    case 2003:
      return '当前正在播放激励视频或插屏广告';
    case 2004:
      return '广告渲染失败';
    case 2005:
      return '插屏广告调用异常';
    default:
      return errCode === undefined ? '未返回平台错误码' : `平台错误码 ${errCode}`;
  }
}

function isPlatformRejectedCode(errCode: number | undefined): boolean {
  return errCode === 1002 || errCode === 1005 || errCode === 1006 || errCode === 1007 || errCode === 1008;
}

/** 将 SDK 错误归类为平台拒绝（1002/1005–1008）或通用平台错误。 */
export function classifySdkFailureCode(info: WeChatSdkErrorInfo | undefined): ServiceErrorCode {
  return isPlatformRejectedCode(info?.errCode) ? 'PLATFORM_REJECTED' : 'PLATFORM_ERROR';
}

function hintForCode(errCode: number | undefined): string {
  if (isPlatformRejectedCode(errCode)) {
    return '请前往 mp.weixin.qq.com 检查广告位 ID、广告组件审核/封禁/开关状态';
  }
  switch (errCode) {
    case 1000:
      return '平台后端接口调用失败，可稍后重试';
    case 1001:
      return '平台参数错误，检查广告位与 SDK 入参';
    case 1003:
      return '平台内部错误，可稍后重试';
    case 2001:
      return '小游戏启动短时间内平台会拦截插屏展示，稍后再试';
    case 2002:
    case 2003:
      return '平台频次/并发限制，稍后再试';
    case 2004:
      return '广告渲染失败，稍后重试';
    case 2005:
      return '插屏广告实例不允许跨页面调用';
    default:
      return '保留 platformCode / platformMessage 供诊断；稍后重试';
  }
}

function errorMessage(prefix: string, info: WeChatSdkErrorInfo | undefined): string {
  if (info === undefined) {
    return `${prefix}：平台未返回错误信息`;
  }
  if (info.errMsg !== undefined) {
    return `${prefix}：${info.errMsg}`;
  }
  if (info.errCode !== undefined) {
    return `${prefix}：${describeWeChatErrorCode(info.errCode)}（${info.errCode}）`;
  }
  return `${prefix}：未知平台错误`;
}

/** 构造 `ServiceError`（`service: 'ads'`，保留平台原始字段）。 */
export function makeWeChatServiceError(
  code: ServiceErrorCode,
  message: string,
  options: WeChatErrorOptions = {},
): ServiceError {
  const platformCode = options.platformCode;
  const platformMessage = options.platformMessage;
  return {
    code,
    service: 'ads',
    message,
    ...(options.hint === undefined ? {} : { hint: options.hint }),
    ...(options.details === undefined ? {} : { details: options.details }),
    ...(platformCode === undefined ? {} : { platformCode }),
    ...(platformMessage === undefined ? {} : { platformMessage }),
  };
}

/** 构造 error 四态结果：顶层与 error 内都保留平台原始字段。 */
export function makeAdErrorResult(
  placementId: string,
  code: ServiceErrorCode,
  message: string,
  options: WeChatErrorOptions = {},
): AdErrorResult {
  return {
    outcome: 'error',
    placementId,
    error: makeWeChatServiceError(code, message, options),
    ...(options.platformCode === undefined ? {} : { platformCode: options.platformCode }),
    ...(options.platformMessage === undefined ? {} : { platformMessage: options.platformMessage }),
  };
}

export function makeNotShownResult(
  placementId: string,
  reason: AdNotShownReason,
  info?: WeChatSdkErrorInfo,
): AdNotShownResult {
  return {
    outcome: 'not_shown',
    placementId,
    reason,
    ...platformFields(info),
  };
}

export function okVoidResult(): ServiceResult<void> {
  return { ok: true, value: undefined };
}

export function failServiceResult(error: ServiceError): ServiceResult<never> {
  return { ok: false, error };
}

export function serviceErrorFromInfo(
  code: ServiceErrorCode,
  message: string,
  info: WeChatSdkErrorInfo | undefined,
): ServiceError {
  const platformCode = info?.errCode;
  const platformMessage = info?.errMsg;
  return makeWeChatServiceError(code, message, {
    hint: hintForCode(platformCode),
    ...(platformCode === undefined ? {} : { platformCode }),
    ...(platformMessage === undefined ? {} : { platformMessage }),
  });
}

/** 激励视频展示失败映射：1004 → not_shown no-fill；1002/1005–1008 → PLATFORM_REJECTED；其余 PLATFORM_ERROR。 */
export function mapRewardedShowFailure(placementId: string, info: WeChatSdkErrorInfo | undefined): AdResult {
  if (info?.errCode === 1004) {
    return makeNotShownResult(placementId, 'no-fill', info);
  }
  const code: ServiceErrorCode = isPlatformRejectedCode(info?.errCode) ? 'PLATFORM_REJECTED' : 'PLATFORM_ERROR';
  return makeAdErrorResult(placementId, code, errorMessage('激励视频广告展示失败', info), {
    hint: hintForCode(info?.errCode),
    ...platformFields(info),
  });
}

/** 插屏展示失败映射：2001 → startup-blocked；2002/2003 → frequency-capped；1004 → no-fill；其余 error。 */
export function mapInterstitialShowFailure(placementId: string, info: WeChatSdkErrorInfo | undefined): AdResult {
  const errCode = info?.errCode;
  if (errCode === 2001) {
    return makeNotShownResult(placementId, 'startup-blocked', info);
  }
  if (errCode === 2002 || errCode === 2003) {
    return makeNotShownResult(placementId, 'frequency-capped', info);
  }
  if (errCode === 1004) {
    return makeNotShownResult(placementId, 'no-fill', info);
  }
  const code: ServiceErrorCode = isPlatformRejectedCode(errCode) ? 'PLATFORM_REJECTED' : 'PLATFORM_ERROR';
  return makeAdErrorResult(placementId, code, errorMessage('插屏广告展示失败', info), {
    hint: hintForCode(errCode),
    ...platformFields(info),
  });
}

/**
 * ServiceResult 方法（preload / showBanner）失败映射。
 *
 * ServiceResult 没有 `not_shown` 通道，因此 1004（无合适广告）在预加载/横幅场景
 * 映射为 `AD_NOT_READY`，仍保留 `platformCode: 1004` 供诊断。
 */
export function mapServiceFailure(
  info: WeChatSdkErrorInfo | undefined,
  prefix: '预加载失败' | '横幅展示失败',
): ServiceResult<never> {
  const errCode = info?.errCode;
  let code: ServiceErrorCode;
  if (errCode === 1004) {
    code = 'AD_NOT_READY';
  } else if (isPlatformRejectedCode(errCode)) {
    code = 'PLATFORM_REJECTED';
  } else {
    code = 'PLATFORM_ERROR';
  }
  return failServiceResult(
    serviceErrorFromInfo(code, errorMessage(prefix, info), info),
  );
}
