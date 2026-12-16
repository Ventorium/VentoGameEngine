/**
 * 环境全屏 Pass 渲染器：Sky（不透明背景）与 Weather（alpha blend 覆盖层），后端无关。
 *
 * 两个 pass 共用同一套实现：
 * - 构造时创建 vertex / fragment shader 句柄、group 0 binding 0 的 `uniform-buffer` 布局、
 *   render pipeline（无顶点缓冲、全屏三角形、`depthTest=false` / `depthWrite=false` /
 *   `cullMode='none'` / `sampleCount=1`）与引用共享 `EnvironmentUniformBuffer.handle` 的
 *   BindGroup；
 * - `render(passEncoder)`：调用 `uniforms.sync()`（仅当环境版本变化时上传一次）→
 *   `setPipeline` → `setBindGroup(0, bindGroup)` → `draw(3, 1, 0, 0)`；
 * - `dispose()` 幂等销毁自有的 pipeline / bindGroup / layout / shaders；**不销毁**共享
 *   `EnvironmentUniformBuffer`；
 * - 构造中途失败会按逆序销毁已经创建的自有句柄，不泄漏；不吞掉设备抛出的错误。
 *
 * 约束：不按后端名分支；着色器语言 / GLSL / WGSL 由传入的 `EnvironmentShader` 决定，
 * 本模块只把 `language` / `entryPoint` / `bindings` 原样传给 `GraphicsDevice`。
 */

import { EngineError } from '@ventogame/core';
import {
  type BindGroupHandle,
  type BindGroupLayoutHandle,
  type BlendMode,
  type GraphicsDevice,
  type PassEncoder,
  type PipelineHandle,
  type PixelFormat,
  type ResourceHandle,
  type ShaderBindingMeta,
  type ShaderDesc,
  type ShaderHandle,
  type ShaderStage,
} from '@ventogame/graphics';

import { normalizeEnvironmentShader, type EnvironmentShader } from './shader';
import { EnvironmentUniformBuffer } from './uniform-buffer';
import { invalidArgument, isRecord } from './validation';

/** Sky / Weather Pass 的公共构造选项。 */
export interface EnvironmentPassOptions {
  /** 环境着色器描述（GLSL 构建产物或 WGSL 源码）。 */
  readonly shader: EnvironmentShader;
  /** 管线颜色格式；缺省 `'RGBA8'`。 */
  readonly colorFormat?: PixelFormat;
  /** 调试标签前缀；缺省 `'environment-sky'` / `'environment-weather'`。 */
  readonly label?: string;
  /**
   * 混合模式；缺省 Sky 为 `'none'`、Weather 为 `'alpha'`。
   * 需要自定义时显式传入；Weather 默认 alpha 以保证半透明覆盖层正确混合。
   */
  readonly blend?: BlendMode;
}

/** 单个 Pass 渲染器的累计统计（只读快照；dispose 后仍可查询）。 */
export interface EnvironmentPassStats {
  readonly drawCount: number;
  /** 本渲染器调用 `uniforms.sync()` 实际触发 GPU 上传的次数。 */
  readonly uniformUploadCount: number;
  readonly disposed: boolean;
}

/** 环境 Pass 渲染器公共接口。 */
export interface EnvironmentPassRenderer {
  readonly disposed: boolean;
  render(passEncoder: PassEncoder): void;
  dispose(): void;
  getStats(): EnvironmentPassStats;
}

const DEVICE_HINT = '传入符合 GraphicsDevice 接口的设备实现实例';
const UNIFORMS_HINT =
  '传入 EnvironmentUniformBuffer 实例（Sky / Weather 可共享同一个实例；所有权仍归调用方）';
const OPTIONS_HINT =
  '传入 { shader, colorFormat?, label?, blend? }；blend 可用值 none / alpha / additive';
const PASS_HINT = '在 FrameEncoder.beginPass(...) 返回的 PassEncoder 上调用 render(passEncoder)';
const DISPOSED_HINT = '渲染器已 dispose；重新创建 Sky / Weather 渲染器，或检查资源生命周期调用顺序';

function hasUniformBindingAt(
  bindings: ShaderBindingMeta | undefined,
  group: number,
  binding: number,
): boolean {
  if (bindings === undefined) return false;
  return bindings.uniformBlocks.some(
    (block) => block.group === group && block.binding === binding,
  );
}

/**
 * 根据传入 shader 的逐阶段 binding meta 合并 group 0 binding 0 的可见性：
 * - GLSL 构建产物通常只有 fragment 引用 environment UBO → `['fragment']`；
 * - WGSL helper 不携带 meta（bindings 省略）→ 退化为 `['vertex', 'fragment']`，
 *   覆盖 WGSL 可能在任一阶段使用该绑定的情况。
 */
function resolveUniformVisibility(shader: EnvironmentShader): readonly ShaderStage[] {
  const stages: ShaderStage[] = [];
  if (hasUniformBindingAt(shader.vertexBindings, 0, 0)) stages.push('vertex');
  if (hasUniformBindingAt(shader.fragmentBindings, 0, 0)) stages.push('fragment');
  if (stages.length === 0) return ['vertex', 'fragment'];
  return stages;
}

interface PassDefaults {
  readonly label: string;
  readonly blend: BlendMode;
}

class EnvironmentPassRendererCore implements EnvironmentPassRenderer {
  private readonly device: GraphicsDevice;
  private readonly uniforms: EnvironmentUniformBuffer;
  private readonly vertexShader: ShaderHandle;
  private readonly fragmentShader: ShaderHandle;
  private readonly bindGroupLayout: BindGroupLayoutHandle;
  private readonly pipeline: PipelineHandle;
  private readonly bindGroup: BindGroupHandle;
  private drawCount = 0;
  private uniformUploadCount = 0;
  private disposedFlag = false;

  constructor(
    device: GraphicsDevice,
    uniforms: EnvironmentUniformBuffer,
    options: EnvironmentPassOptions,
    defaults: PassDefaults,
  ) {
    if (
      !isRecord(device) ||
      typeof device['createShader'] !== 'function' ||
      typeof device['createRenderPipeline'] !== 'function' ||
      typeof device['createBindGroupLayout'] !== 'function' ||
      typeof device['createBindGroup'] !== 'function' ||
      typeof device['destroy'] !== 'function'
    ) {
      invalidArgument('EnvironmentPassRenderer 的 device 必须是 GraphicsDevice', DEVICE_HINT);
    }
    if (!(uniforms instanceof EnvironmentUniformBuffer)) {
      invalidArgument(
        'EnvironmentPassRenderer 的 uniforms 必须是 EnvironmentUniformBuffer 实例',
        UNIFORMS_HINT,
      );
    }
    if (!isRecord(options)) {
      invalidArgument('EnvironmentPassRenderer 的 options 必须是对象', OPTIONS_HINT);
    }
    const shader = normalizeEnvironmentShader(options['shader']);
    const rawLabel = options['label'];
    if (rawLabel !== undefined && typeof rawLabel !== 'string') {
      invalidArgument('options.label 必须是字符串', OPTIONS_HINT);
    }
    const label =
      rawLabel === undefined || rawLabel.trim().length === 0 ? defaults.label : rawLabel;
    const rawBlend = options['blend'];
    if (rawBlend !== undefined && typeof rawBlend !== 'string') {
      invalidArgument(
        'options.blend 必须是 BlendMode 字符串',
        '可用值：none / alpha / additive',
      );
    }
    const blend = rawBlend === undefined ? defaults.blend : (rawBlend as BlendMode);
    const rawColorFormat = options['colorFormat'];
    if (rawColorFormat !== undefined && typeof rawColorFormat !== 'string') {
      invalidArgument('options.colorFormat 必须是像素格式字符串', '例如 "RGBA8"');
    }
    const colorFormat = (rawColorFormat === undefined ? 'RGBA8' : rawColorFormat) as PixelFormat;

    this.device = device;
    this.uniforms = uniforms;

    const created: ResourceHandle[] = [];
    const track = <T extends ResourceHandle>(handle: T): T => {
      created.push(handle);
      return handle;
    };
    try {
      this.vertexShader = track(
        device.createShader({
          label: `${label}:vertex`,
          language: shader.language,
          stage: 'vertex',
          code: shader.vertexCode,
          entryPoint: shader.vertexEntryPoint,
          ...(shader.vertexBindings === undefined ? {} : { bindings: shader.vertexBindings }),
        } satisfies ShaderDesc),
      );
      this.fragmentShader = track(
        device.createShader({
          label: `${label}:fragment`,
          language: shader.language,
          stage: 'fragment',
          code: shader.fragmentCode,
          entryPoint: shader.fragmentEntryPoint,
          ...(shader.fragmentBindings === undefined ? {} : { bindings: shader.fragmentBindings }),
        } satisfies ShaderDesc),
      );
      this.bindGroupLayout = track(
        device.createBindGroupLayout({
          label: `${label}:layout`,
          entries: [
            {
              binding: 0,
              visibility: resolveUniformVisibility(shader),
              kind: 'uniform-buffer',
            },
          ],
        }),
      );
      this.pipeline = track(
        device.createRenderPipeline({
          label: `${label}:pipeline`,
          vertexShader: this.vertexShader,
          fragmentShader: this.fragmentShader,
          bindGroupLayouts: [this.bindGroupLayout],
          vertexBuffers: [],
          primitive: 'triangle-list',
          colorFormat,
          depthFormat: null,
          depthTest: false,
          depthWrite: false,
          cullMode: 'none',
          blend,
          sampleCount: 1,
        }),
      );
      this.bindGroup = track(
        device.createBindGroup({
          label: `${label}:bind-group`,
          layout: this.bindGroupLayout,
          entries: [
            {
              binding: 0,
              buffer: uniforms.handle,
              offsetBytes: 0,
              sizeBytes: uniforms.byteLength,
            },
          ],
        }),
      );
    } catch (error) {
      // 构造失败：逆序销毁已创建的自有句柄（不触碰传入的 uniforms buffer）；保留原始错误。
      for (let i = created.length - 1; i >= 0; i -= 1) {
        try {
          device.destroy(created[i]!);
        } catch {
          // 清理失败不覆盖原始构造错误。
        }
      }
      this.disposedFlag = true;
      throw error;
    }
  }

  get disposed(): boolean {
    return this.disposedFlag;
  }

  render(passEncoder: PassEncoder): void {
    this.assertNotDisposed('render');
    if (passEncoder === null || typeof passEncoder !== 'object') {
      invalidArgument('render(passEncoder) 的 passEncoder 必须是 PassEncoder', PASS_HINT);
    }
    // 只在 controller.uniformVersion 变化时上传一次；同帧多个 pass 共享时只第一个实际上传。
    const uploaded = this.uniforms.sync();
    if (uploaded) {
      this.uniformUploadCount += 1;
    }
    passEncoder.setPipeline(this.pipeline);
    passEncoder.setBindGroup(0, this.bindGroup);
    passEncoder.draw(3, 1, 0, 0);
    this.drawCount += 1;
  }

  dispose(): void {
    if (this.disposedFlag) return;
    this.disposedFlag = true;
    const handles: ResourceHandle[] = [
      this.pipeline,
      this.bindGroup,
      this.bindGroupLayout,
      this.vertexShader,
      this.fragmentShader,
    ];
    let firstError: unknown;
    let hasError = false;
    for (const handle of handles) {
      try {
        this.device.destroy(handle);
      } catch (error) {
        if (!hasError) {
          firstError = error;
          hasError = true;
        }
      }
    }
    if (hasError) {
      throw firstError;
    }
  }

  getStats(): EnvironmentPassStats {
    return {
      drawCount: this.drawCount,
      uniformUploadCount: this.uniformUploadCount,
      disposed: this.disposedFlag,
    };
  }

  private assertNotDisposed(operation: string): void {
    if (this.disposedFlag) {
      throw new EngineError('INVALID_STATE', `环境 Pass 渲染器已 dispose，不能调用 ${operation}()`, {
        hint: DISPOSED_HINT,
      });
    }
  }
}

/** 天空全屏 Pass 渲染器：默认 `blend: 'none'`（不透明背景），全屏三角形 3 顶点。 */
export class EnvironmentSkyRenderer implements EnvironmentPassRenderer {
  private readonly core: EnvironmentPassRendererCore;

  constructor(
    device: GraphicsDevice,
    uniforms: EnvironmentUniformBuffer,
    options: EnvironmentPassOptions,
  ) {
    this.core = new EnvironmentPassRendererCore(device, uniforms, options, {
      label: 'environment-sky',
      blend: 'none',
    });
  }

  get disposed(): boolean {
    return this.core.disposed;
  }

  render(passEncoder: PassEncoder): void {
    this.core.render(passEncoder);
  }

  dispose(): void {
    this.core.dispose();
  }

  getStats(): EnvironmentPassStats {
    return this.core.getStats();
  }
}

/** 天气覆盖层全屏 Pass 渲染器：默认 `blend: 'alpha'`（半透明雨 / 雪 / 雾覆盖）。 */
export class EnvironmentWeatherRenderer implements EnvironmentPassRenderer {
  private readonly core: EnvironmentPassRendererCore;

  constructor(
    device: GraphicsDevice,
    uniforms: EnvironmentUniformBuffer,
    options: EnvironmentPassOptions,
  ) {
    this.core = new EnvironmentPassRendererCore(device, uniforms, options, {
      label: 'environment-weather',
      blend: 'alpha',
    });
  }

  get disposed(): boolean {
    return this.core.disposed;
  }

  render(passEncoder: PassEncoder): void {
    this.core.render(passEncoder);
  }

  dispose(): void {
    this.core.dispose();
  }

  getStats(): EnvironmentPassStats {
    return this.core.getStats();
  }
}

/** 创建 Sky 渲染器（等价于 `new EnvironmentSkyRenderer(...)`；便于调用方按统一工厂使用）。 */
export function createEnvironmentSkyRenderer(
  device: GraphicsDevice,
  uniforms: EnvironmentUniformBuffer,
  options: EnvironmentPassOptions,
): EnvironmentSkyRenderer {
  return new EnvironmentSkyRenderer(device, uniforms, options);
}

/**
 * 通用环境全屏 Pass 渲染器：调用方提供自定义 shader 与 blend（缺省 label
 * `'environment-fullscreen'`、blend `'none'`），与 Sky / Weather 共用同一
 * `EnvironmentUniformBuffer`，不销毁该 buffer。
 */
export class EnvironmentFullscreenPassRenderer implements EnvironmentPassRenderer {
  private readonly core: EnvironmentPassRendererCore;

  constructor(
    device: GraphicsDevice,
    uniforms: EnvironmentUniformBuffer,
    options: EnvironmentPassOptions,
  ) {
    this.core = new EnvironmentPassRendererCore(device, uniforms, options, {
      label: 'environment-fullscreen',
      blend: 'none',
    });
  }

  get disposed(): boolean {
    return this.core.disposed;
  }

  render(passEncoder: PassEncoder): void {
    this.core.render(passEncoder);
  }

  dispose(): void {
    this.core.dispose();
  }

  getStats(): EnvironmentPassStats {
    return this.core.getStats();
  }
}

/**
 * 地表 / 地图全屏 Pass 渲染器：缺省 `blend: 'alpha'`（片元 alpha=0 的像素保留下层
 * 天空输出，alpha=1 的地表覆盖天空），label 缺省 `'environment-surface'`。
 */
export class EnvironmentSurfaceRenderer implements EnvironmentPassRenderer {
  private readonly core: EnvironmentPassRendererCore;

  constructor(
    device: GraphicsDevice,
    uniforms: EnvironmentUniformBuffer,
    options: EnvironmentPassOptions,
  ) {
    this.core = new EnvironmentPassRendererCore(device, uniforms, options, {
      label: 'environment-surface',
      blend: 'alpha',
    });
  }

  get disposed(): boolean {
    return this.core.disposed;
  }

  render(passEncoder: PassEncoder): void {
    this.core.render(passEncoder);
  }

  dispose(): void {
    this.core.dispose();
  }

  getStats(): EnvironmentPassStats {
    return this.core.getStats();
  }
}

/** 创建 Weather 渲染器（等价于 `new EnvironmentWeatherRenderer(...)`）。 */
export function createEnvironmentWeatherRenderer(
  device: GraphicsDevice,
  uniforms: EnvironmentUniformBuffer,
  options: EnvironmentPassOptions,
): EnvironmentWeatherRenderer {
  return new EnvironmentWeatherRenderer(device, uniforms, options);
}

/** 创建通用全屏 Pass 渲染器（等价于 `new EnvironmentFullscreenPassRenderer(...)`）。 */
export function createEnvironmentFullscreenPassRenderer(
  device: GraphicsDevice,
  uniforms: EnvironmentUniformBuffer,
  options: EnvironmentPassOptions,
): EnvironmentFullscreenPassRenderer {
  return new EnvironmentFullscreenPassRenderer(device, uniforms, options);
}

/** 创建地表全屏 Pass 渲染器（等价于 `new EnvironmentSurfaceRenderer(...)`）。 */
export function createEnvironmentSurfaceRenderer(
  device: GraphicsDevice,
  uniforms: EnvironmentUniformBuffer,
  options: EnvironmentPassOptions,
): EnvironmentSurfaceRenderer {
  return new EnvironmentSurfaceRenderer(device, uniforms, options);
}
