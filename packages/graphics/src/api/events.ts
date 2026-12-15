/**
 * 图形事件。
 *
 * `GRAPHICS_FEATURE_DEGRADED` 是"降级必须可观测"的载体（ADR-0007 §3）：
 * 禁止静默降级。事件由 RenderGraph 在执行降级 Pass 时上报。
 */

import type { FeatureLevel, GraphicsBackendKind } from './capabilities';

export interface GraphicsDegradedEvent {
  /** 顶层 Pass 名（降级前声明的契约名）。 */
  readonly pass: string;
  /** 被降级的能力 / 功能名；未显式声明时等于 Pass 名。 */
  readonly feature: string;
  readonly requiredFeatureLevel: FeatureLevel;
  readonly availableFeatureLevel: FeatureLevel;
  readonly backend: GraphicsBackendKind;
  /** 实际选用的降级实现 Pass 名。 */
  readonly fallbackPass: string;
  /**
   * 主 Pass 未满足的要求，按稳定顺序列出：
   * - 主 Pass 的 `minFeatureLevel` 高于设备 featureLevel 时为 `featureLevel:${N}`；
   * - boolean 能力为能力 key（例如 `floatRenderTarget`）；
   * - 数值能力为 `key>=${N}`（例如 `msaa>=4`）；
   * - 数组能力为缺失的元素（例如 `extensions:EXT_foo`）。
   *
   * 它描述的是**主 Pass 声明**相对当前设备能力的缺口；降级链后续
   * fallback 自己的要求另行评估，不改变这里的内容。
   */
  readonly missingCapabilities: readonly string[];
}

export interface GraphicsEvents {
  GRAPHICS_FEATURE_DEGRADED: GraphicsDegradedEvent;
}
