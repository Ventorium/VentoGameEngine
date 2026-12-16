/**
 * 最小 `MockGameplayStateService`：记录渠道通用生命周期上报的调用顺序 / 次数。
 *
 * - 独立于 `AdsService`（红线 20：`gameplayStart/Stop`、`loadingStart/Stop`、`happytime`
 *   不是广告 API）；
 * - 方法同步 `void`、幂等、绝不抛错（与接口约定一致）；
 * - 本切片**不接 Engine / 主循环 / 场景切换**（红线 24），只提供可断言的调用记录；
 * - 能力不可用 = 方法不存在；能力默认全可用，可通过 `caps` 覆写关闭。
 */

import {
  isCapabilityAvailable,
  type GameplayStateCapabilities,
  type GameplayStateService,
} from '@ventogame/platform-services';

import { resolveCapability } from './capability';
import { assertValidGameplayOptions } from './config';
import type {
  MockGameplayStateCall,
  MockGameplayStateMethod,
  MockGameplayStateOptions,
} from './types';
import { freezeDeep } from './util';

const DEFAULT_GAMEPLAY_CAPS: GameplayStateCapabilities = {
  loading: { status: 'available' },
  gameplay: { status: 'available' },
  happyTime: { status: 'available' },
};

export class MockGameplayStateService implements GameplayStateService {
  readonly caps: GameplayStateCapabilities;

  private readonly records: MockGameplayStateCall[] = [];
  private seq = 0;

  declare loadingStart?: () => void;
  declare loadingStop?: () => void;
  declare gameplayStart?: () => void;
  declare gameplayStop?: () => void;
  declare happyTime?: () => void;

  constructor(options?: MockGameplayStateOptions) {
    assertValidGameplayOptions(options);
    const overrides = options?.caps;

    this.caps = freezeDeep<GameplayStateCapabilities>({
      loading: resolveCapability(overrides?.loading, DEFAULT_GAMEPLAY_CAPS.loading),
      gameplay: resolveCapability(overrides?.gameplay, DEFAULT_GAMEPLAY_CAPS.gameplay),
      happyTime: resolveCapability(overrides?.happyTime, DEFAULT_GAMEPLAY_CAPS.happyTime),
    });

    if (isCapabilityAvailable(this.caps.loading)) {
      this.loadingStart = () => this.record('loadingStart');
      this.loadingStop = () => this.record('loadingStop');
    }
    if (isCapabilityAvailable(this.caps.gameplay)) {
      this.gameplayStart = () => this.record('gameplayStart');
      this.gameplayStop = () => this.record('gameplayStop');
    }
    if (isCapabilityAvailable(this.caps.happyTime)) {
      this.happyTime = () => this.record('happyTime');
    }
  }

  get history(): readonly MockGameplayStateCall[] {
    return [...this.records];
  }

  get calls(): readonly MockGameplayStateCall[] {
    return [...this.records];
  }

  clearHistory(): void {
    this.records.length = 0;
    this.seq = 0;
  }

  callCount(method?: MockGameplayStateMethod): number {
    if (method === undefined) {
      return this.records.length;
    }
    return this.records.filter((item) => item.method === method).length;
  }

  private record(method: MockGameplayStateMethod): void {
    this.seq += 1;
    this.records.push(Object.freeze({ seq: this.seq, method }));
  }
}

export function createMockGameplayStateService(
  options?: MockGameplayStateOptions,
): MockGameplayStateService {
  return new MockGameplayStateService(options);
}

/** 供内部/测试复用的 Capability 默认值（只读）。 */
export const MOCK_GAMEPLAY_DEFAULT_CAPS: Readonly<GameplayStateCapabilities> = freezeDeep(
  DEFAULT_GAMEPLAY_CAPS,
);
