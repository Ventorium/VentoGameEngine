/**
 * WebGPU 后端的 RenderTarget 实现（G4b-2a）。
 *
 * 两类目标（`docs/architecture/01-render-target.md` §3.1）：
 * - 屏幕目标（ScreenRenderTarget）：由 `WebGPUScreenProvider` 提供当前帧纹理；
 *   尺寸从 provider 实时读取，`colorTexture` 恒为 `null`（ADR-0018），`resize()`
 *   抛 `CAPABILITY_UNAVAILABLE`；
 * - 离屏目标：自有颜色纹理（+ 可选深度 / 模板纹理），颜色纹理句柄
 *   `colorTexture` 归目标所有、跨 `resize()` 稳定（ADR-0018）；采样数 > 1 时
 *   `colorTexture` 为 `null`（MSAA resolve 模型属 L1）。
 *
 * 本类只维护元数据与生命周期状态；真正的原生纹理 / 视图创建、替换、销毁由
 * `WebGPUDevice` 通过 hooks 注入（设备负责失败回滚与资源层登记）。
 */

import { EngineError } from '@ventogame/core';

import type { TextureHandle } from '../api/handles';
import type {
  DepthFormat,
  FilterMode,
  PixelFormat,
  RenderTarget,
  RenderTargetId,
  ResolvedRenderTargetDescriptor,
  SampleCount,
  WrapMode,
} from '../api/render-target';
import {
  estimateResolvedRenderTargetBytes,
  resolveRenderTargetDescriptor,
} from '../api/render-target';

export interface WebGPURenderTargetHooks {
  /** 离屏目标：按新尺寸重建原生颜色 / 深度纹理与视图；失败必须抛错并保持旧资源不变。 */
  readonly rebuild?: (width: number, height: number) => void;
  /** 释放底层原生附件资源（幂等；屏幕目标释放设备维护的屏幕深度纹理）。 */
  readonly release: () => void;
  /** 屏幕目标：实时读取 provider 尺寸（provider 改变尺寸后元数据随之变化）。 */
  readonly readScreenSize?: () => { readonly width: number; readonly height: number };
}

export class WebGPURenderTarget implements RenderTarget {
  readonly id: RenderTargetId;
  readonly colorTexture: TextureHandle | null;
  readonly colorFormat: PixelFormat;
  readonly depthFormat: DepthFormat | null;
  readonly sampleCount: SampleCount;
  readonly mipmaps: boolean;
  readonly filter: FilterMode;
  readonly wrap: WrapMode;
  readonly isScreen: boolean;

  private _width: number;
  private _height: number;
  private _destroyed = false;
  private readonly hooks: WebGPURenderTargetHooks;

  constructor(
    id: RenderTargetId,
    descriptor: ResolvedRenderTargetDescriptor,
    colorTexture: TextureHandle | null,
    hooks: WebGPURenderTargetHooks,
  ) {
    this.id = id;
    this.colorTexture = colorTexture;
    this.colorFormat = descriptor.colorFormat;
    this.depthFormat = descriptor.depthFormat;
    this.sampleCount = descriptor.sampleCount;
    this.mipmaps = descriptor.mipmaps;
    this.filter = descriptor.filter;
    this.wrap = descriptor.wrap;
    this.isScreen = descriptor.isScreen;
    this._width = descriptor.width;
    this._height = descriptor.height;
    this.hooks = hooks;
  }

  get width(): number {
    if (this.hooks.readScreenSize !== undefined) {
      return this.hooks.readScreenSize().width;
    }
    return this._width;
  }

  get height(): number {
    if (this.hooks.readScreenSize !== undefined) {
      return this.hooks.readScreenSize().height;
    }
    return this._height;
  }

  get estimatedBytes(): number {
    if (this._destroyed) return 0;
    return estimateResolvedRenderTargetBytes(this.resolvedDescriptor());
  }

  get destroyed(): boolean {
    return this._destroyed;
  }

  resize(width: number, height: number): void {
    if (this._destroyed) {
      throw new EngineError('INVALID_STATE', `RenderTarget #${this.id} 已销毁，不能 resize`, {
        hint: '销毁后请重新创建 RenderTarget',
      });
    }
    if (this.isScreen) {
      throw new EngineError(
        'CAPABILITY_UNAVAILABLE',
        `ScreenRenderTarget #${this.id} 的尺寸由屏幕 provider / 平台交换链决定，WebGPU 后端不支持对其调用 resize`,
        {
          details: { targetId: this.id },
          hint: '调整 WebGPUScreenProvider 的尺寸（或重建 provider / 设备）后读取 getScreenRenderTarget().width/height',
        },
      );
    }
    const resolved = resolveRenderTargetDescriptor({
      ...this.resolvedDescriptor(),
      width,
      height,
    });
    // rebuild 抛错时保持原尺寸 / 原原生资源不变（设备负责失败回滚）。
    this.hooks.rebuild?.(resolved.width, resolved.height);
    this._width = resolved.width;
    this._height = resolved.height;
  }

  destroy(): void {
    if (this._destroyed) return;
    this._destroyed = true;
    this.hooks.release();
  }

  private resolvedDescriptor(): ResolvedRenderTargetDescriptor {
    return {
      width: this.width,
      height: this.height,
      colorFormat: this.colorFormat,
      depthFormat: this.depthFormat,
      sampleCount: this.sampleCount,
      mipmaps: this.mipmaps,
      filter: this.filter,
      wrap: this.wrap,
      isScreen: this.isScreen,
    };
  }
}
