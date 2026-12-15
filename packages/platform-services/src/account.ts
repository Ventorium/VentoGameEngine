/**
 * account 服务接口（账号 / 会话）。
 *
 * ## 约束
 *
 * 1. **不得假设一定可登录**：本服务的全部方法都是可选的，能力由 `caps` 如实表达
 *    （红线 14）。整个服务未提供时由 `registry.ts` 的 `ServiceRef` 表达，
 *    而不是塞一个假装可用的空实现。
 * 2. **不返回平台原始授权码**：`AuthSession` 只携带服务端换发的会话标识，
 *    客户端不得持有长期凭证（`docs/architecture/08-platform-services.md` §3.1）。
 * 3. **不内置任何渠道/provider 名**：`provider` 是不透明字符串，具体列表由项目
 *    配置声明（红线 22）。
 * 4. 引擎不实现账号后端，只做登录流程封装与会话状态管理。
 */

import type { Capability } from './capability';
import type { ServiceResult } from './errors';

/** 登录方式。实现只支持其中一部分，由 `AccountCapabilities` 表达。 */
export type AccountAuthMethod =
  /** 静默登录（不弹授权窗，可能失败）。 */
  | 'silent'
  /** 匿名会话（不绑定任何账号）。 */
  | 'anonymous'
  /** 交互式登录（会弹授权窗，必须由用户手势触发）。 */
  | 'interactive'
  /** 第三方登录，具体来源由 `LoginRequest.provider` 指定。 */
  | 'third-party';

/** 登录请求。 */
export interface LoginRequest {
  readonly method: AccountAuthMethod;
  /**
   * 第三方登录的 provider 标识。
   *
   * 不透明字符串：具体取值由项目 `services/account.json` 声明，
   * 服务层不内置任何渠道/provider 名（红线 22）。
   * `method !== 'third-party'` 时必须省略。
   */
  readonly provider?: string;
}

/**
 * 会话。
 *
 * **只包含服务端换发的标识**，不得携带平台原始授权码或长期凭证。
 */
export interface AuthSession {
  /** 会话标识。由服务端换发，客户端不得自行构造。 */
  readonly sessionId: string;
  /** 过期时间戳（毫秒）。平台不提供时为 `undefined`，不得伪造。 */
  readonly expiresAt?: number;
  /** 是否为匿名会话。 */
  readonly anonymous: boolean;
}

/**
 * 会话状态。
 *
 * 判别联合而非 boolean：`expired`（需要重新登录）与 `none`（从未登录）
 * 对业务的处理方式不同，压成 boolean 会丢掉这个区别。
 */
export type AccountSessionState =
  | { readonly status: 'authenticated'; readonly session: AuthSession }
  | { readonly status: 'anonymous'; readonly session: AuthSession }
  | { readonly status: 'expired' }
  | { readonly status: 'none' };

/**
 * 账号资料。
 *
 * 平台给什么就透传什么：`displayName` / `avatarUrl` 缺失即为 `undefined`，
 * 不得用占位值填充。`raw` 保留平台原始负载供诊断，业务不得依赖其内部结构。
 */
export interface AccountProfile {
  readonly displayName?: string;
  readonly avatarUrl?: string;
  readonly raw?: Readonly<Record<string, unknown>>;
}

/** account 服务能力。 */
export interface AccountCapabilities {
  /** 是否可以发起登录（任何方式）。 */
  readonly login: Capability;
  /** 是否支持静默登录。 */
  readonly silentLogin: Capability;
  /** 是否支持匿名会话。 */
  readonly anonymousSession: Capability;
  /** 是否支持交互式登录（需要用户手势）。 */
  readonly interactiveLogin: Capability;
  /** 是否支持第三方登录。 */
  readonly thirdPartyLogin: Capability;
  /** 是否能查询会话有效性。 */
  readonly sessionCheck: Capability;
  /** 是否能登出。 */
  readonly logout: Capability;
  /** 是否能读取账号资料。 */
  readonly profile: Capability;
  /**
   * 登录是否必须经服务端换发会话。
   *
   * 为 `unavailable`（`REQUIRES_SERVER`）时，客户端拿到的只是平台授权码，
   * 必须由业务服务端换发会话——引擎不实现账号后端。
   */
  readonly serverSessionExchange: Capability;
}

/**
 * account 服务。
 *
 * 所有方法可选：对应 `caps` 声明为不可用的能力**不得存在方法**。
 * 调用方必须先做能力检查（例如 `if (account.getProfile) { ... }`），
 * 未检查直接调用是类型错误。
 */
export interface AccountService {
  readonly caps: AccountCapabilities;

  /** 发起登录。能力不可用时方法不存在；实现仍提供时必须返回 `CAPABILITY_UNAVAILABLE`。 */
  login?(request: LoginRequest): Promise<ServiceResult<AuthSession>>;

  /** 查询当前会话状态。 */
  checkSession?(): Promise<ServiceResult<AccountSessionState>>;

  /** 登出。不得假设一定可登出（部分渠道只提供匿名态）。 */
  logout?(): Promise<ServiceResult<void>>;

  /** 读取账号资料。平台不提供时方法不存在，不得返回伪造的空资料。 */
  getProfile?(): Promise<ServiceResult<AccountProfile>>;
}
