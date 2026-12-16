import { describe, expect, test } from 'bun:test';

import { EngineError } from '../packages/core/src/index';
import {
  HeadlessAudioPlatform,
  HeadlessPlatform,
  MemoryFileSystem,
  MemoryStorage,
  NullNetwork,
} from '../packages/platform/src/index';

describe('HeadlessFramePlatform', () => {
  test('pump 推进时钟并执行排队回调，回调中新增的请求排到下一帧', () => {
    const platform = new HeadlessPlatform({ frameDeltaMs: 10 });
    const times: number[] = [];

    platform.frame.requestFrame((t) => {
      times.push(t);
      platform.frame.requestFrame((t2) => times.push(t2));
    });

    expect(platform.pump(1)).toBe(1);
    expect(times).toEqual([10]);

    platform.pump(1);
    expect(times).toEqual([10, 20]);
  });

  test('cancelFrame 后回调不再执行', () => {
    const platform = new HeadlessPlatform({ frameDeltaMs: 10 });
    let called = 0;
    const id = platform.frame.requestFrame(() => {
      called += 1;
    });

    platform.frame.cancelFrame(id);
    platform.pump(3);
    expect(called).toBe(0);
  });
});

describe('MemoryFileSystem', () => {
  test('代码包只读，用户文件可读写', async () => {
    const packageData = new ArrayBuffer(3);
    new Uint8Array(packageData).set([1, 2, 3]);
    const fs = new MemoryFileSystem({ packageFiles: { 'assets/a.bin': packageData } });

    const pkg = await fs.readPackageFile('/assets/a.bin');
    expect(new Uint8Array(pkg)).toEqual(new Uint8Array([1, 2, 3]));

    expect(await fs.exists('assets/a.bin', 'package')).toBe(true);
    expect(await fs.exists('assets/a.bin', 'user')).toBe(false);

    await fs.writeUserFile('save/slot1.json', new TextEncoder().encode('{}').buffer as ArrayBuffer);
    expect(await fs.exists('save/slot1.json')).toBe(true);

    const read = await fs.readUserFile('save/slot1.json');
    expect(new TextDecoder().decode(read)).toBe('{}');

    await fs.removeUserFile('save/slot1.json');
    expect(await fs.exists('save/slot1.json')).toBe(false);
  });

  test('缺失文件抛 NOT_FOUND，空路径抛 INVALID_ARGUMENT', async () => {
    const fs = new MemoryFileSystem();
    await expect(fs.readPackageFile('missing.bin')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(fs.readUserFile('./')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  test('超出配额抛 OUT_OF_MEMORY', async () => {
    const fs = new MemoryFileSystem({ quotaBytes: 8 });
    await expect(fs.writeUserFile('big.bin', new ArrayBuffer(16))).rejects.toMatchObject({
      code: 'OUT_OF_MEMORY',
    });
  });

  test('getQuota 统计已用字节', async () => {
    const fs = new MemoryFileSystem({ quotaBytes: 100 });
    await fs.writeUserFile('a.bin', new ArrayBuffer(10));
    await fs.writeUserFile('b.bin', new ArrayBuffer(5));
    expect(await fs.getQuota()).toEqual({ total: 100, used: 15 });
  });
});

describe('MemoryStorage', () => {
  test('存取 / 删除 / 列举', async () => {
    const storage = new MemoryStorage();
    expect(await storage.get('missing')).toBeUndefined();

    await storage.set('slot1', { gold: 10 });
    expect(await storage.get('slot1')).toEqual({ gold: 10 });
    expect(await storage.keys()).toEqual(['slot1']);

    await storage.remove('slot1');
    expect(await storage.keys()).toEqual([]);
  });

  test('写入 undefined 等同删除', async () => {
    const storage = new MemoryStorage();
    await storage.set('k', 1);
    await storage.set('k', undefined);
    expect(await storage.get('k')).toBeUndefined();
  });
});

describe('NullNetwork', () => {
  test('如实返回 CAPABILITY_UNAVAILABLE，不提供假实现', async () => {
    const net = new NullNetwork();
    const promise = net.request({ url: 'https://example.com' });
    await expect(promise).rejects.toBeInstanceOf(EngineError);
    await expect(promise).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
  });
});

describe('HeadlessPlatform', () => {
  test('能力如实表达：内存文件可用，网络与持久存储不可用', () => {
    const platform = new HeadlessPlatform();
    expect(platform.type).toBe('headless');
    expect(platform.info.headless).toBe(true);
    expect(platform.capabilities.network).toBe(false);
    expect(platform.capabilities.persistentStorage).toBe(false);
    expect(platform.capabilities.userFileSystem).toBe(true);
    expect(platform.input.capabilities).toEqual({
      pointer: false,
      touch: false,
      keyboard: false,
      wheel: false,
      multiTouch: false,
    });
  });

  test('audio 能力如实缺失：Platform.audio 为 HeadlessAudioPlatform', () => {
    const platform = new HeadlessPlatform();
    expect(platform.audio).toBeInstanceOf(HeadlessAudioPlatform);
    expect(platform.audio).toBe(platform.audio);
    expect(platform.audio.capabilities).toEqual({
      streamPlayback: false,
      bufferPlayback: false,
      decode: false,
      webAudio: false,
      maxConcurrentVoices: 0,
    });
    expect(platform.audio.maxConcurrentVoices).toBe(0);
  });

  test('生命周期事件可手动触发，resize 更新屏幕信息', () => {
    const platform = new HeadlessPlatform();
    const events: string[] = [];

    platform.lifecycle.onShow(() => events.push('show'));
    platform.lifecycle.onHide(() => events.push('hide'));
    platform.lifecycle.onResize((info) => events.push(`resize:${info.width}x${info.height}`));

    platform.lifecycle.emitShow();
    platform.lifecycle.emitHide();
    platform.resize({ width: 640, height: 480 });

    expect(events).toEqual(['show', 'hide', 'resize:640x480']);
    expect(platform.screen.width).toBe(640);
  });

  test('取消订阅后不再收到事件', () => {
    const platform = new HeadlessPlatform();
    let count = 0;
    const off = platform.lifecycle.onShow(() => {
      count += 1;
    });

    platform.lifecycle.emitShow();
    off();
    platform.lifecycle.emitShow();

    expect(count).toBe(1);
  });
});
