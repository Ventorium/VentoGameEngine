/**
 * WebGL2 后端的 RenderTarget 实现（G2b）。
 *
 * 两类目标（`docs/architecture/01-render-target.md` §3.1）：
 * - ScreenRenderTarget：默认帧缓冲（`bindFramebuffer(FRAMEBUFFER, null)`），尺寸实时取自
 *   `WebGL2Context.drawingBufferWidth/Height`，`colorTexture` 恒为 `null`（ADR-0018）；
 * - 离屏 RenderTarget：自有 FBO + 颜色纹理（+ 可选深度 renderbuffer），颜色纹理句柄
 *   `colorTexture` 归目标所有、跨 `resize()` 稳定（ADR-0018）。
 *
 * 本类只维护元数据与生命周期状态；真正的 GL 资源创建 / 重建 / 释放由设备通过 hooks
 * 注入（设备负责 context loss 门控与错误清理）。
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

export interface WebGL2RenderTargetHooks {
  /** 离屏目标：按新尺寸重建底层 FBO / 附件；失败必须抛错并保持旧资源不变。 */
  readonly rebuild?: (width: number, height: number) => void;
  /** 释放底层 GL 资源（幂等；是否真正调用 GL 由设备按 context 状态决定）。 */
  readonly release: () => void;
  /** 屏幕目标：实时读取 drawingBuffer 尺寸（canvas 调整尺寸后元数据随之变化）。 */
  readonly readScreenSize?: () => { readonly width: number; readonly height: number };
}

export class WebGL2RenderTarget implements RenderTarget {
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
  private readonly hooks: WebGL2RenderTargetHooks;

  constructor(
    id: RenderTargetId,
    descriptor: ResolvedRenderTargetDescriptor,
    colorTexture: TextureHandle | null,
    hooks: WebGL2RenderTargetHooks,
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
        `ScreenRenderTarget #${this.id} 的尺寸由平台画布 / drawingBuffer 决定，WebGL2 后端不支持对其调用 resize`,
        {
          details: { targetId: this.id },
          hint: '调整宿主 canvas 尺寸后读取 getScreenRenderTarget().width/height（drawingBuffer 实时尺寸）',
        },
      );
    }
    const resolved = resolveRenderTargetDescriptor({
      ...this.resolvedDescriptor(),
      width,
      height,
    });
    // rebuild 抛错时保持原尺寸 / 原 GL 资源不变（设备负责失败回滚）。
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
