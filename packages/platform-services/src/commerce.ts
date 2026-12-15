/**
 * commerce 服务接口（支付 / 内购）。
 *
 * ## 硬规则
 *
 * 1. **订单状态以服务端为准**：客户端支付成功回调**不作为发货依据**
 *    （`docs/architecture/08-platform-services.md` §3.3）。
 *    `PurchaseResult` 因此把"客户端已完成"与"服务端已确认"明确分开。
 * 2. **不得在客户端判定可付费**（红线 13）：本接口**没有** `canPay()` 之类的判定方法。
 *    实名 / 防沉迷 / 适龄 / 付费限额的判定权威在平台或服务端，
 *    业务只能通过 `compliance` 服务读取平台透传的状态。
 * 3. **高价值资产不得无服务端校验发放**（红线 19）：`OrderFulfillment` 明确区分
 *    "渠道已服务端确认"与"必须业务服务端二次确认"。
 * 4. **不得假设一定可支付**：方法可选，能力由 `caps` 如实表达（红线 14）。
 * 5. 接口里不出现任何渠道名（红线 22）。
 */

import type { Capability } from './capability';
import type { ServiceError, ServiceResult } from './errors';

/**
 * 商品信息。
 *
 * `displayPrice` 是**展示用字符串**，客户端不得解析成数值做任何判定
 * （例如"余额是否足够""是否超出限额"）——判定权威在平台或服务端。
 */
export interface ProductInfo {
  readonly id: string;
  readonly title: string;
  readonly description?: string;
  readonly displayPrice: string;
}

/** 下单请求。 */
export interface PurchaseRequest {
  readonly productId: string;
  /**
   * 业务侧生成的幂等键。
   *
   * 用于服务端去重，防止重复下单 / 重复发货。**服务层不实现风控**（ADR-0013 §1），
   * 只保证接口能表达这个语义。
   */
  readonly idempotencyKey: string;
  readonly quantity?: number;
  /** 透传给服务端的自定义负载（业务语义，服务层不解释）。 */
  readonly payload?: string;
}

/**
 * 发货凭据。
 *
 * 两种情形的可信度完全不同，因此用判别联合而非 boolean。
 */
export type OrderFulfillment =
  /** 渠道已完成服务端确认，可凭 `receipt` 发货。 */
  | { readonly kind: 'server-verified'; readonly receipt: string }
  /**
   * 客户端回调已触发，但**必须由业务服务端二次确认后才能发货**。
   * 客户端拿到 `receipt` 不等于已发货。
   */
  | { readonly kind: 'server-required'; readonly receipt: string };

/**
 * 下单结果。
 *
 * 判别联合而非 boolean / throw：`pending`（待服务端确认）与 `failed` 对业务的意义完全不同。
 */
export type PurchaseResult =
  | { readonly status: 'completed'; readonly orderId: string; readonly fulfillment: OrderFulfillment }
  /** 订单已创建但尚未确认，业务不得据此发货。 */
  | { readonly status: 'pending'; readonly orderId: string }
  /** 用户主动取消。 */
  | { readonly status: 'cancelled' }
  | { readonly status: 'failed'; readonly error: ServiceError };

/**
 * 订单状态。
 *
 * **以服务端为准**：客户端只能查询，不能自行推进状态。
 */
export type OrderStatus =
  | { readonly state: 'pending'; readonly orderId: string }
  | { readonly state: 'paid'; readonly orderId: string; readonly fulfillment: OrderFulfillment }
  | { readonly state: 'refunded'; readonly orderId: string }
  | { readonly state: 'closed'; readonly orderId: string };

/** commerce 服务能力。 */
export interface CommerceCapabilities {
  /** 是否能列出商品。 */
  readonly catalog: Capability;
  /** 是否能下单支付。需平台开通 / 审核时为 `unavailable` + `REQUIRES_PLATFORM_APPROVAL`。 */
  readonly purchase: Capability;
  /** 是否能查询订单状态。 */
  readonly orderQuery: Capability;
  /**
   * 渠道是否提供服务端发货确认。
   *
   * 为 `unavailable` 时，所有 `OrderFulfillment` 只能是 `server-required`，
   * 业务必须自建服务端校验（红线 19）。
   */
  readonly serverVerifiedFulfillment: Capability;
}

/**
 * commerce 服务。
 *
 * 所有方法可选。整个服务未提供时由 `registry.ts` 的 `ServiceRef` 表达。
 */
export interface CommerceService {
  readonly caps: CommerceCapabilities;

  /** 列出可售商品。仅用于展示，不构成"可付费"判定。 */
  listProducts?(): Promise<ServiceResult<readonly ProductInfo[]>>;

  /** 下单支付。 */
  purchase?(request: PurchaseRequest): Promise<ServiceResult<PurchaseResult>>;

  /** 查询订单状态（以服务端为准）。 */
  queryOrder?(orderId: string): Promise<ServiceResult<OrderStatus>>;
}
