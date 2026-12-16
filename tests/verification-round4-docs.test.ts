/**
 * 第四轮独立验收 — 文档一致性（只读断言，不修改文档）。
 *
 * 锁定 WebGL2 前置 API 收口切片的文档状态：
 * - ADR-0018 已生效并记录实现状态与所有权契约；
 * - 01 的 colorTexture 接口 / 所有权 / 统计边界；
 * - 07 的 shader / vertex / draw / present 失败规则与实现状态；
 * - 关联 ADR 0010/0011 与平台文档没有被当前 API 契约推翻的旧表述。
 *
 * roadmap / README 的测试计数、版本与“下一组切片”属于会随切片演进的
 * 快照信息，只在验收报告中人工核对，避免让长期保留的测试锁定易变数字。
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const REPO_ROOT = resolve(import.meta.dir, '..');

function read(relativePath: string): string {
  return readFileSync(resolve(REPO_ROOT, relativePath), 'utf8');
}

describe('第四轮验收 — 文档一致性（ADR-0018 / 01 / 07 与关联文档）', () => {
  test('ADR-0018 状态为已生效，并记录 colorTexture 出口、所有权与实现状态', () => {
    const adr = read('docs/adr/0018-rendertarget-color-texture-export.md');
    expect(adr).toContain('状态：已生效');
    expect(adr).toContain('## 实现状态');
    expect(adr).toContain('`RenderTarget` 增加 `readonly colorTexture: TextureHandle | null`');
    expect(adr).toContain('可以在 `BindGroup` 的 texture entry 中使用，也可以作为 `writeTexture` 的宿主上传目标');
    expect(adr).toContain('该调用返回 `INVALID_ARGUMENT`');
    expect(adr).toContain('保持颜色纹理句柄**稳定**');
    expect(adr).toContain('返回 `NOT_FOUND`');
    expect(adr).toContain('不重复计入显式资源 `resourcesLive`');
    expect(adr).toContain('屏幕目标与 MSAA 目标的 `colorTexture` 必须为 `null`');
  });

  test('01 的 colorTexture 接口、所有权与 RenderGraph inputs 表达与实现一致', () => {
    const doc = read('docs/architecture/01-render-target.md');
    expect(doc).toContain('readonly colorTexture: TextureHandle | null;');
    expect(doc).toContain('**不得**用 `device.destroy(handle)` 单独销毁（`INVALID_ARGUMENT`）');
    expect(doc).toContain('句柄 id 保持不变');
    expect(doc).toContain('句柄返回 `NOT_FOUND`');
    expect(doc).toContain('不计入显式资源 `resourcesLive`');
    expect(doc).toContain('Multi-Pass 采样：Pass 的 `inputs` 仍用 RenderTarget 表达依赖');
    expect(doc).toContain('`input.colorTexture`');
    expect(doc).toContain('实现状态（2026-12-16）');
  });

  test('07 记录 shader / vertex / draw 规则、present 失败语义与已知限制', () => {
    const doc = read('docs/architecture/07-graphics-abstraction.md');
    expect(doc).toContain('必须显式提供非空 `entryPoint`');
    expect(doc).toContain("`language: 'glsl-es-300'` 必须提供 `bindings`");
    expect(doc).toContain('空 meta `{ uniformBlocks: [], textures: [] }` 合法');
    expect(doc).toContain('两阶段语言一致');
    expect(doc).toContain("`stage: 'compute'` 在 `caps.compute === false` 时创建失败");
    expect(doc).toContain('`arrayStride` 与 attribute `offset` 必须 4 字节对齐');
    expect(doc).toContain('`arrayStride <= limits.maxVertexBufferArrayStride`');
    expect(doc).toContain('`shaderLocation < limits.maxVertexAttributes`');
    expect(doc).toContain('`setVertexBuffer` 的 offset 也要求 4 字节对齐');
    expect(doc).toContain('已知限制');
    expect(doc).toContain('命令流不读回索引值');
    expect(doc).toContain('`present()` 失败不改变待 present 状态，可重试');
    expect(doc).toContain('屏幕目标与 MSAA 目标返回 `null`');
    expect(doc).toContain('`RenderTarget.colorTexture`（ADR-0018）');
    // 2026-12-16 ADR-0029 后状态句同步为 WebGPU 后端 L0 已落地、context restore 尚未实现。
    expect(doc).toContain('WebGL2 后端的资源与管线（G2b）、draw / 帧状态机（G2c）与 readPixels / 截图（G2d，ADR-0020）已落地');
    expect(doc).toContain('context restore 尚未实现');
    expect(doc).toContain('WebGPU 后端 L0 设备/绘制/真实回读/mipmap/帧内写 COW');
    // 旧入口点字段已从当前 API 文档移除（ADR-0016 背景中的历史提及不算）。
    expect(doc).not.toContain('vertexEntryPoint');
    expect(doc).not.toContain('fragmentEntryPoint');
  });

  test('关联 ADR 0010/0011、ADR-0008 与平台文档没有被当前 API 契约推翻的表述', () => {
    const adr0010 = read('docs/adr/0010-project-structure-convention.md');
    expect(adr0010).toContain('状态：已生效');

    const adr0011 = read('docs/adr/0011-android-native-render-escalation.md');
    expect(adr0011).toContain('已被 [ADR-0015](0015-rendergraph-serialization-boundary.md) 澄清');
    expect(adr0011).toContain('只需命令流可序列化');

    const adr0008 = read('docs/adr/0008-wgsl-single-source.md');
    expect(adr0008).toContain('实现状态（2026-12-15）');
    expect(adr0008).toContain('tools/shader-compiler');

    const platform = read('docs/platform/web-and-android.md');
    expect(platform).toContain('命令流中的资源与 RenderTarget 用句柄 / ID 引用');
    expect(platform).toContain('WebGL2 验证证据等级');
  });
});
