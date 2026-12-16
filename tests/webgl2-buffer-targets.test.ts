/**
 * WebGL2GraphicsDevice Buffer 目标回归测试（真实浏览器缺陷 #1，2026-12-16）。
 *
 * WebGL2 规定一个 WebGLBuffer 只能绑定到一个 target；再次绑定到其它 target 会
 * INVALID_OPERATION（0x502）。设备按 usage 为每个实际 GL 绑定目标维护独立副本，
 * writeBuffer 同步写入全部副本，draw 路径按目标取用，destroy 删除全部副本。
 */

import { describe, expect, test } from 'bun:test';

import { EngineError } from '../packages/core/src/index';
import { WebGL2GraphicsDevice } from '../packages/graphics/src/index';
import {
  ARRAY_BUFFER,
  ELEMENT_ARRAY_BUFFER,
  UNIFORM_BUFFER,
} from '../packages/graphics/src/webgl2/constants';
import type { GLObjectHandle, GLObjectKind } from '../packages/graphics/src/webgl2/context';
import { FakeWebGL2Context } from './fixtures/webgl2-fake-context';

function callsOf(gl: FakeWebGL2Context, method: string) {
  return gl.calls.filter((call) => call.method === method);
}

function bufferRecords(gl: FakeWebGL2Context) {
  return gl.createdHandles.filter((record) => record.kind === 'buffer');
}

function targetsFor(gl: FakeWebGL2Context, handle: GLObjectHandle<GLObjectKind>): number[] {
  return callsOf(gl, 'bindBuffer')
    .filter((call) => call.args[1] === handle)
    .map((call) => call.args[0] as number);
}

describe('WebGL2GraphicsDevice — Buffer 按 GL target 分配与写入（WebGL 单目标约束）', () => {
  test("usage ['vertex'] → 仅 ARRAY_BUFFER；writeBuffer / destroy 使用同一 GL buffer", () => {
    const gl = new FakeWebGL2Context();
    const device = new WebGL2GraphicsDevice(gl);
    const buffer = device.createBuffer({ size: 16, usage: ['vertex'] });
    const [record] = bufferRecords(gl);
    expect(bufferRecords(gl)).toHaveLength(1);
    expect(callsOf(gl, 'bufferData').map((call) => [call.args[0], call.args[1]])).toEqual([
      [ARRAY_BUFFER, 16],
    ]);
    expect(new Set(targetsFor(gl, record!.handle))).toEqual(new Set([ARRAY_BUFFER]));

    gl.clearCalls();
    device.writeBuffer(buffer, new Uint8Array([1, 2, 3, 4]), 4);
    expect(callsOf(gl, 'bufferSubData').map((call) => [call.args[0], call.args[1]])).toEqual([
      [ARRAY_BUFFER, 4],
    ]);
    expect(targetsFor(gl, record!.handle)).toEqual([ARRAY_BUFFER]);
    device.destroy(buffer);
    expect(callsOf(gl, 'deleteBuffer')).toHaveLength(1);
    expect(gl.isHandleDeleted(record!.handle)).toBe(true);
  });

  test("usage ['index'] → 仅 ELEMENT_ARRAY_BUFFER；不再触碰 ARRAY_BUFFER（修复 drawIndexed 0x502）", () => {
    const gl = new FakeWebGL2Context();
    const device = new WebGL2GraphicsDevice(gl);
    const buffer = device.createBuffer({ size: 24, usage: ['index'] });
    const [record] = bufferRecords(gl);
    expect(bufferRecords(gl)).toHaveLength(1);
    expect(callsOf(gl, 'bufferData').map((call) => call.args[0])).toEqual([ELEMENT_ARRAY_BUFFER]);
    expect(new Set(targetsFor(gl, record!.handle))).toEqual(new Set([ELEMENT_ARRAY_BUFFER]));

    gl.clearCalls();
    device.writeBuffer(buffer, new Uint32Array([0, 1, 2]));
    expect(callsOf(gl, 'bufferSubData').map((call) => call.args[0])).toEqual([ELEMENT_ARRAY_BUFFER]);
    expect(targetsFor(gl, record!.handle)).toEqual([ELEMENT_ARRAY_BUFFER]);
    expect(targetsFor(gl, record!.handle)).not.toContain(ARRAY_BUFFER);
  });

  test("usage ['uniform'] → 仅 UNIFORM_BUFFER；writeBuffer 走 UNIFORM_BUFFER", () => {
    const gl = new FakeWebGL2Context({ uniformBlockDataSize: 64 });
    const device = new WebGL2GraphicsDevice(gl);
    const buffer = device.createBuffer({ size: 64, usage: ['uniform'] });
    const [record] = bufferRecords(gl);
    expect(bufferRecords(gl)).toHaveLength(1);
    expect(callsOf(gl, 'bufferData').map((call) => call.args[0])).toEqual([UNIFORM_BUFFER]);
    gl.clearCalls();
    device.writeBuffer(buffer, new Float32Array(16));
    expect(callsOf(gl, 'bufferSubData').map((call) => call.args[0])).toEqual([UNIFORM_BUFFER]);
    expect(new Set(targetsFor(gl, record!.handle))).toEqual(new Set([UNIFORM_BUFFER]));
  });

  test("多 target usage → 每个目标独立 GL buffer；一次 writeBuffer 同步写入全部副本；destroy 删除全部", () => {
    const gl = new FakeWebGL2Context();
    const device = new WebGL2GraphicsDevice(gl);
    const buffer = device.createBuffer({
      size: 128,
      usage: ['vertex', 'index', 'uniform'],
    });
    expect(bufferRecords(gl)).toHaveLength(3);
    expect(callsOf(gl, 'bufferData').map((call) => call.args[0])).toEqual([
      ARRAY_BUFFER,
      ELEMENT_ARRAY_BUFFER,
      UNIFORM_BUFFER,
    ]);
    const records = bufferRecords(gl);
    for (const record of records) {
      expect(new Set(targetsFor(gl, record.handle)).size).toBe(1);
    }
    expect(records.map((record) => targetsFor(gl, record.handle)[0])).toEqual([
      ARRAY_BUFFER,
      ELEMENT_ARRAY_BUFFER,
      UNIFORM_BUFFER,
    ]);

    gl.clearCalls();
    const bytes = new Uint8Array([9, 8, 7, 6]);
    device.writeBuffer(buffer, bytes, 16);
    const uploads = callsOf(gl, 'bufferSubData');
    expect(uploads.map((call) => call.args[0])).toEqual([
      ARRAY_BUFFER,
      ELEMENT_ARRAY_BUFFER,
      UNIFORM_BUFFER,
    ]);
    expect(uploads.map((call) => call.args[1])).toEqual([16, 16, 16]);
    for (const upload of uploads) {
      expect(upload.args[2]).toBe(bytes);
    }

    gl.clearCalls();
    device.destroy(buffer);
    expect(callsOf(gl, 'deleteBuffer')).toHaveLength(3);
    for (const record of records) {
      expect(gl.isHandleDeleted(record.handle)).toBe(true);
    }
  });

  test("copy-* / storage-only usage 兜底为单个 ARRAY_BUFFER 副本", () => {
    const gl = new FakeWebGL2Context();
    const device = new WebGL2GraphicsDevice(gl);
    const copy = device.createBuffer({ size: 8, usage: ['copy-src', 'copy-dst'] });
    const storage = device.createBuffer({ size: 8, usage: ['storage'] });
    expect(bufferRecords(gl)).toHaveLength(2);
    expect(callsOf(gl, 'bufferData').map((call) => call.args[0])).toEqual([
      ARRAY_BUFFER,
      ARRAY_BUFFER,
    ]);
    device.destroy(copy);
    device.destroy(storage);
    expect(callsOf(gl, 'deleteBuffer')).toHaveLength(2);
  });

  test('多 target 创建中途 createBuffer 失败：删除已创建 GL buffer 并保留原始错误', () => {
    const gl = new FakeWebGL2Context();
    const device = new WebGL2GraphicsDevice(gl);
    const original = gl.createBuffer.bind(gl);
    let count = 0;
    gl.createBuffer = () => {
      count += 1;
      return count === 1 ? original() : null;
    };
    let caught: unknown;
    try {
      device.createBuffer({ size: 16, usage: ['vertex', 'index'] });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(EngineError);
    expect((caught as EngineError).code).toBe('OUT_OF_MEMORY');
    expect((caught as EngineError).hint).toBeTruthy();
    expect(callsOf(gl, 'deleteBuffer')).toHaveLength(1);
    expect(gl.createdHandles.filter((r) => r.kind === 'buffer' && !gl.isHandleDeleted(r.handle))).toHaveLength(0);
  });
});
