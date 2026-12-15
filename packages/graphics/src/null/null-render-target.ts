/**
 * Null 后端的 RenderTarget 实现。
 *
 * 不分配 GPU 资源（Headless / 逻辑模拟），但完整保留描述符、尺寸变化与显存估算，
 * 使上层代码走与真实后端相同的 RenderTarget 路径。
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

export class NullRenderTarget implements RenderTarget {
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
  private readonly onResize: ((width: number, height: number) => void) | undefined;
  private readonly onDestroy: () => void;

  constructor(
    id: RenderTargetId,
    descriptor: ResolvedRenderTargetDescriptor,
    hooks: {
      readonly colorTexture?: TextureHandle | null;
      readonly onResize?: (width: number, height: number) => void;
      readonly onDestroy: () => void;
    },
  ) {
    this.id = id;
    this.colorTexture = hooks.colorTexture ?? null;
    this.colorFormat = descriptor.colorFormat;
    this.depthFormat = descriptor.depthFormat;
    this.sampleCount = descriptor.sampleCount;
    this.mipmaps = descriptor.mipmaps;
    this.filter = descriptor.filter;
    this.wrap = descriptor.wrap;
    this.isScreen = descriptor.isScreen;
    this._width = descriptor.width;
    this._height = descriptor.height;
    this.onResize = hooks.onResize;
    this.onDestroy = hooks.onDestroy;
  }

  get width(): number {
    return this._width;
  }

  get height(): number {
    return this._height;
  }

  get estimatedBytes(): number {
    return this._destroyed ? 0 : estimateResolvedRenderTargetBytes(this.resolvedDescriptor());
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
    const resolved = resolveRenderTargetDescriptor({
      ...this.resolvedDescriptor(),
      width,
      height,
    });
    this._width = resolved.width;
    this._height = resolved.height;
    // 目标自有颜色纹理的尺寸元数据跟随目标更新（句柄 id 保持稳定，ADR-0018）。
    this.onResize?.(resolved.width, resolved.height);
  }

  destroy(): void {
    if (this._destroyed) return;
    this._destroyed = true;
    this.onDestroy();
  }

  private resolvedDescriptor(): ResolvedRenderTargetDescriptor {
    return {
      width: this._width,
      height: this._height,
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
