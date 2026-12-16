/**
 * `EnvironmentUniformBuffer`：环境全局参数块的 GPU 上传器（后端无关）。
 *
 * 职责：
 * - 创建 96 字节（24 floats）UBO，usage 含 `'uniform'` 与 `'copy-dst'`；
 * - 构造时立即上传一次当前 `EnvironmentController.uniforms`（`environmentUniformBytes`
 *   的 little-endian 字节，各图形设备逐字节一致）；
 * - `sync()` 只在 `controller.uniformVersion` 变化时写入一次（不逐物体、不逐帧无条件上传），
 *   版本未变化时立即返回 `false`，不写 GPU、不分配字节缓冲；
 * - `dispose()` 幂等销毁自有的 GPU Buffer；不销毁 controller；
 * - MULTIPLE Pass（Sky / Weather / 后续自定义材质 Pass）可共享同一个实例。
 *
 * 约束：不按后端名分支，全部 GPU 调用只经 `GraphicsDevice`。
 */

import { EngineError } from '@ventogame/core';
import {
  EnvironmentController,
  ENVIRONMENT_UNIFORM_BYTES,
  environmentUniformBytes,
  type EnvironmentUniforms,
} from '@ventogame/environment';
import type { BufferHandle, GraphicsDevice } from '@ventogame/graphics';

import { invalidArgument, isRecord } from './validation';

const DEVICE_HINT = '传入符合 GraphicsDevice 接口的设备实现实例（任意图形设备均可）';
const CONTROLLER_HINT = '传入 @ventogame/environment 的 EnvironmentController 实例';
const OPTIONS_HINT = '传入 { label?: string } 或省略 options';
const DISPOSED_HINT =
  'EnvironmentUniformBuffer 已 dispose；重新创建 EnvironmentUniformBuffer，或检查资源生命周期调用顺序';

export interface EnvironmentUniformBufferOptions {
  /** 调试标签；缺省 `'environment-uniforms'`。 */
  readonly label?: string;
}

function assertDevice(device: unknown): asserts device is GraphicsDevice {
  if (
    !isRecord(device) ||
    typeof device['createBuffer'] !== 'function' ||
    typeof device['writeBuffer'] !== 'function' ||
    typeof device['destroy'] !== 'function'
  ) {
    invalidArgument('EnvironmentUniformBuffer 的 device 必须是 GraphicsDevice', DEVICE_HINT);
  }
}

/** 环境全局参数块上传器（96 字节 UBO）。 */
export class EnvironmentUniformBuffer {
  /** 当前 GPU Buffer 句柄（归本实例所有；dispose 后失效）。 */
  readonly handle: BufferHandle;
  /** 固定为 `ENVIRONMENT_UNIFORM_BYTES`（96）。 */
  readonly byteLength: number = ENVIRONMENT_UNIFORM_BYTES;

  private readonly device: GraphicsDevice;
  private readonly controller: EnvironmentController;
  private readonly label: string;
  private lastVersion: number;
  private uploads = 1;
  private disposed = false;

  constructor(
    device: GraphicsDevice,
    controller: EnvironmentController,
    options?: EnvironmentUniformBufferOptions,
  ) {
    assertDevice(device);
    if (!(controller instanceof EnvironmentController)) {
      invalidArgument(
        'EnvironmentUniformBuffer 的 controller 必须是 EnvironmentController 实例',
        CONTROLLER_HINT,
      );
    }
    let label = 'environment-uniforms';
    if (options !== undefined) {
      if (!isRecord(options)) {
        invalidArgument('EnvironmentUniformBuffer 的 options 必须是对象', OPTIONS_HINT);
      }
      const rawLabel = options['label'];
      if (rawLabel !== undefined) {
        if (typeof rawLabel !== 'string') {
          invalidArgument('options.label 必须是字符串', OPTIONS_HINT);
        }
        if (rawLabel.trim().length > 0) {
          label = rawLabel;
        }
      }
    }

    this.device = device;
    this.controller = controller;
    this.label = label;

    const handle = device.createBuffer({
      label: this.label,
      size: ENVIRONMENT_UNIFORM_BYTES,
      usage: ['uniform', 'copy-dst'],
    });
    try {
      device.writeBuffer(handle, environmentUniformBytes(controller.uniforms));
    } catch (error) {
      // 初始上传失败：显式释放已创建的 Buffer，不泄漏；保留原始错误。
      try {
        device.destroy(handle);
      } catch {
        // 清理失败不覆盖原始构造错误。
      }
      this.disposed = true;
      throw error;
    }
    this.handle = handle;
    this.lastVersion = controller.uniformVersion;
  }

  /** 最近一次上传对应的 `controller.uniformVersion`（只读诊断；dispose 后仍可读）。 */
  get lastUploadedVersion(): number {
    return this.lastVersion;
  }

  /** 累计上传次数（构造时初始上传计 1 次；只读诊断；dispose 后仍可读）。 */
  get uploadCount(): number {
    return this.uploads;
  }

  /** 是否已 dispose。 */
  get isDisposed(): boolean {
    return this.disposed;
  }

  /**
   * 同步当前环境参数到 GPU。
   *
   * - `controller.uniformVersion === lastUploadedVersion`：返回 `false`，不写 GPU、不分配；
   * - 否则打包 `environmentUniformBytes(controller.uniforms)` 并 `device.writeBuffer` 写入一次，
   *   更新版本与计数，返回 `true`。
   * @throws EngineError('INVALID_STATE') 已 dispose。
   */
  sync(): boolean {
    if (this.disposed) {
      throw new EngineError('INVALID_STATE', 'EnvironmentUniformBuffer 已 dispose，不能调用 sync()', {
        hint: DISPOSED_HINT,
      });
    }
    const version = this.controller.uniformVersion;
    if (version === this.lastVersion) {
      return false;
    }
    const uniforms: Readonly<EnvironmentUniforms> = this.controller.uniforms;
    const bytes = environmentUniformBytes(uniforms);
    this.device.writeBuffer(this.handle, bytes);
    this.lastVersion = version;
    this.uploads += 1;
    return true;
  }

  /**
   * 幂等销毁自有 GPU Buffer（不销毁 controller）。
   * 重复调用无副作用；dispose 后 `sync()` 抛 `INVALID_STATE`，`uploadCount` / `lastUploadedVersion`
   * 作为只读诊断仍可查询。
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.device.destroy(this.handle);
  }
}
