/**
 * SpriteAnimation：确定性的 2D 帧动画状态机（纯 TypeScript，无 GPU / 宿主 / 时钟依赖）。
 *
 * 职责：
 * - 校验并规范化动画 clip（帧 uvRect / 时长 / 事件 / 循环参数）；
 * - 通过 `update(deltaMs)` 手动推进播放状态（帧索引、当前帧已累计时间、循环次数、
 *   播放 / 暂停 / 完成状态），并按进入帧的顺序收集动画事件；
 * - 暴露当前帧 `uvRect` 与 `toSprite(baseSprite)`，供调用方驱动 `SpriteBatch`。
 *
 * 约束：
 * - 不依赖图集 / 纹理 / GraphicsDevice；uvRect 由调用方在 clip 定义中提供；
 * - 不读取 wall clock、不使用定时器 / 随机数 / DOM / Node API；
 * - 不按后端名分支；不在本模块处理伤害、碰撞、输入等业务逻辑；
 * - 非法输入抛 `EngineError('INVALID_ARGUMENT')`（带 `details.path` 与 `hint`），
 *   未知 clip 名抛 `EngineError('NOT_FOUND')`；校验失败或事件数超过安全上限时
 *   不修改任何状态。
 */

import { EngineError } from '@ventogame/core';

import { computeSpriteQuad } from './sprite-batch';
import type { Sprite, SpriteUvRect } from './sprite-batch';

/** 单次 `update()` 最多触发的事件数；超过上限抛 `INVALID_ARGUMENT` 且不修改状态。 */
export const MAX_SPRITE_ANIMATION_EVENTS_PER_UPDATE = 65_536;

/**
 * 一帧动画定义（纯数据，可序列化）。
 *
 * `uvRect` 使用引擎 UV 空间（v 向上），必须是 `[0,1]` 内的非空矩形：
 * `0 <= u0 < u1 <= 1` 且 `0 <= v0 < v1 <= 1`。
 * `durationMs` 必须是有限正数（> 0），单位为毫秒（未乘以播放速率）。
 * `event` 可选，非空字符串；进入该帧时按顺序收集一次。
 */
export interface SpriteAnimationFrame {
  readonly uvRect: SpriteUvRect;
  readonly durationMs: number;
  readonly event?: string;
}

/**
 * 一个动画 clip 定义（纯数据，可序列化）。
 *
 * - `name`：非空字符串，在同一个动画集合中唯一；
 * - `frames`：非空帧数组；
 * - `loop`：缺省 `true`；`false` 时播放到最后一帧结束后停在最后一帧；
 * - `playbackRate`：缺省 `1`，有限正数；与动画状态的 `speed` 相乘得到有效速率；
 * - `loopStartIndex`：缺省 `0`，必须是 `[0, frames.length - 1]` 内的安全整数；
 *   循环回绕时进入该帧（索引小于它的帧只在首次播放时作为前导播放一次）。
 *
 * 注意：`loop: false` 时 `loopStartIndex` 仍会校验范围，但播放时不使用。
 */
export interface SpriteAnimationClip {
  readonly name: string;
  readonly frames: readonly SpriteAnimationFrame[];
  readonly loop?: boolean;
  readonly playbackRate?: number;
  readonly loopStartIndex?: number;
}

/** 动画 clip 集合（纯数据，可序列化）：clip 名称必须唯一且集合非空。 */
export interface SpriteAnimationSet {
  readonly clips: readonly SpriteAnimationClip[];
}

/** `SpriteAnimation` 构造选项。 */
export interface SpriteAnimationOptions {
  /** 初始 clip 名称；缺省使用集合中第一个 clip。未知名称抛 `NOT_FOUND`。 */
  readonly initialClip?: string;
  /** 是否构造后立即播放；缺省 `true`。`false` 时停在首帧，等待 `play()` / `resume()`。 */
  readonly autoplay?: boolean;
}

/** `play()` 选项。 */
export interface SpriteAnimationPlayOptions {
  /**
   * 同一 clip 是否从首帧重新开始；缺省 `true`。
   * 切换 clip 时总是从目标 clip 首帧开始；`restart: false` 且目标为当前 clip 时保留进度。
   */
  readonly restart?: boolean;
  /** 同时设置动画状态机速度（有限正数，同 `setSpeed`）；缺省不改变当前速度。 */
  readonly speed?: number;
}

/**
 * `update(deltaMs)` 的返回值（只读快照）。
 *
 * - `changedFrame`：本次 update 期间是否发生过帧进入 / 切换（含循环回绕，
 *   即使单帧循环回绕后 `frameIndex` 仍相同也为 `true`；非循环恰好播放结束时
 *   停留在最后一帧，不会进入新帧，故为 `false`）；
 * - `frameIndex` / `currentClip` / `finished`：update 完成后的状态；
 * - `events`：本次 update 按进入帧顺序收集的事件字符串（无事件为空数组）。
 */
export interface SpriteAnimationUpdate {
  readonly changedFrame: boolean;
  readonly frameIndex: number;
  readonly currentClip: string;
  readonly finished: boolean;
  readonly events: readonly string[];
}

interface NormalizedSpriteAnimationClip extends SpriteAnimationClip {
  readonly loop: boolean;
  readonly playbackRate: number;
  readonly loopStartIndex: number;
}

const CLIP_KEYS = ['name', 'frames', 'loop', 'playbackRate', 'loopStartIndex'] as const;
const FRAME_KEYS = ['uvRect', 'durationMs', 'event'] as const;
const UV_RECT_KEYS = ['u0', 'v0', 'u1', 'v1'] as const;
const SET_KEYS = ['clips'] as const;
const OPTIONS_KEYS = ['initialClip', 'autoplay'] as const;
const PLAY_OPTIONS_KEYS = ['restart', 'speed'] as const;

const CLIP_HINT =
  '传入 { name: 非空字符串, frames: 非空帧数组, loop?: boolean, playbackRate?: 正有限数, loopStartIndex?: 帧索引 }';
const FRAME_HINT = '帧必须形如 { uvRect: { u0, v0, u1, v1 }, durationMs: 有限正数, event?: 非空字符串 }';
const UV_RECT_HINT =
  'uvRect 是引擎 UV 空间（v 向上）的图集区域，必须满足 0 <= u0 < u1 <= 1 且 0 <= v0 < v1 <= 1';
const SET_HINT = '传入非空 clip 数组或 { clips: [...] }，且所有 clip 的 name 唯一';
const OPTIONS_HINT = 'options 仅支持 { initialClip?: string, autoplay?: boolean }';
const PLAY_HINT = 'play(clipName, { restart?: boolean, speed?: 有限正数 })';
const SPEED_HINT = 'speed 必须是有限正数（> 0）；需要暂停请使用 pause()';
const DELTA_HINT = 'deltaMs 必须是有限的非负毫秒数（>= 0）；暂停请使用 pause()';
const EVENT_LIMIT_HINT =
  '单次 update 的时间跨度过大，触发事件数超过安全上限；请拆分 deltaMs 或降低播放速率';
const NOT_FOUND_HINT = '检查 clip 名称是否已在构造时提供的动画集合中定义';

function fail(
  path: string,
  message: string,
  hint: string,
  extra?: Readonly<Record<string, unknown>>,
): never {
  throw new EngineError('INVALID_ARGUMENT', `${path}: ${message}`, {
    details: { path, ...(extra ?? {}) },
    hint,
  });
}

function failClipNotFound(
  clipName: string,
  path: string,
  availableClips: readonly string[],
): never {
  throw new EngineError('NOT_FOUND', `${path}: 找不到动画 clip "${clipName}"`, {
    details: { path, clipName, availableClips: [...availableClips] },
    hint: `${NOT_FOUND_HINT}；可用 clip：${availableClips.join(', ')}`,
  });
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertNoUnknownKeys(
  record: Readonly<Record<string, unknown>>,
  allowed: readonly string[],
  path: string,
  hint: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      const keyPath = path.length === 0 ? key : `${path}.${key}`;
      fail(keyPath, `未知字段 "${key}"`, `${hint}；允许字段：${allowed.join(', ')}`, {
        key,
        allowed: [...allowed],
      });
    }
  }
}

function readFiniteNumber(value: unknown, path: string, hint: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail(path, `必须是有限数字，收到 ${String(value)}`, hint);
  }
  return value;
}

function readPositiveFinite(value: unknown, path: string, hint: string): number {
  const number = readFiniteNumber(value, path, hint);
  if (number <= 0) {
    fail(path, `必须是 > 0 的有限数字，收到 ${String(value)}`, hint);
  }
  return number;
}

function readNonEmptyString(value: unknown, path: string, hint: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    fail(path, `必须是非空字符串，收到 ${String(value)}`, hint);
  }
  return value;
}

function readUvRect(value: unknown, path: string): SpriteUvRect {
  if (!isRecord(value)) {
    fail(path, '必须是 { u0, v0, u1, v1 } 对象', UV_RECT_HINT);
  }
  assertNoUnknownKeys(value, UV_RECT_KEYS, path, UV_RECT_HINT);
  const u0 = readFiniteNumber(value['u0'], `${path}.u0`, UV_RECT_HINT);
  const v0 = readFiniteNumber(value['v0'], `${path}.v0`, UV_RECT_HINT);
  const u1 = readFiniteNumber(value['u1'], `${path}.u1`, UV_RECT_HINT);
  const v1 = readFiniteNumber(value['v1'], `${path}.v1`, UV_RECT_HINT);
  if (u0 < 0 || u0 > 1) {
    fail(`${path}.u0`, `必须在 [0,1] 内，收到 ${String(u0)}`, UV_RECT_HINT);
  }
  if (u1 < 0 || u1 > 1) {
    fail(`${path}.u1`, `必须在 [0,1] 内，收到 ${String(u1)}`, UV_RECT_HINT);
  }
  if (u0 >= u1) {
    fail(`${path}.u1`, `必须满足 u0 < u1，收到 u0=${String(u0)}, u1=${String(u1)}`, UV_RECT_HINT);
  }
  if (v0 < 0 || v0 > 1) {
    fail(`${path}.v0`, `必须在 [0,1] 内，收到 ${String(v0)}`, UV_RECT_HINT);
  }
  if (v1 < 0 || v1 > 1) {
    fail(`${path}.v1`, `必须在 [0,1] 内，收到 ${String(v1)}`, UV_RECT_HINT);
  }
  if (v0 >= v1) {
    fail(`${path}.v1`, `必须满足 v0 < v1，收到 v0=${String(v0)}, v1=${String(v1)}`, UV_RECT_HINT);
  }
  return Object.freeze({ u0, v0, u1, v1 });
}

function readFrame(value: unknown, path: string): SpriteAnimationFrame {
  if (!isRecord(value)) {
    fail(path, '必须是帧对象 { uvRect, durationMs, event? }', FRAME_HINT);
  }
  assertNoUnknownKeys(value, FRAME_KEYS, path, FRAME_HINT);
  const uvRect = readUvRect(value['uvRect'], `${path}.uvRect`);
  const durationMs = readPositiveFinite(value['durationMs'], `${path}.durationMs`, FRAME_HINT);
  const rawEvent = value['event'];
  let event: string | undefined;
  if (rawEvent !== undefined) {
    event = readNonEmptyString(rawEvent, `${path}.event`, FRAME_HINT);
  }
  return Object.freeze({
    uvRect,
    durationMs,
    ...(event === undefined ? {} : { event }),
  });
}

function readClip(value: unknown, path: string): NormalizedSpriteAnimationClip {
  if (!isRecord(value)) {
    fail(path, '必须是 SpriteAnimationClip 对象', CLIP_HINT);
  }
  assertNoUnknownKeys(value, CLIP_KEYS, path, CLIP_HINT);
  const name = readNonEmptyString(value['name'], `${path}.name`, CLIP_HINT);

  const rawFrames = value['frames'];
  if (!Array.isArray(rawFrames) || rawFrames.length === 0) {
    fail(`${path}.frames`, '必须是非空帧数组', `${CLIP_HINT}；至少提供 1 帧`);
  }
  const frames = Object.freeze(
    rawFrames.map((frame, index) => readFrame(frame, `${path}.frames[${index}]`)),
  );

  const rawLoop = value['loop'];
  let loop = true;
  if (rawLoop !== undefined) {
    if (typeof rawLoop !== 'boolean') {
      fail(`${path}.loop`, `必须是 boolean，收到 ${String(rawLoop)}`, CLIP_HINT);
    }
    loop = rawLoop;
  }

  const rawPlaybackRate = value['playbackRate'];
  let playbackRate = 1;
  if (rawPlaybackRate !== undefined) {
    playbackRate = readPositiveFinite(rawPlaybackRate, `${path}.playbackRate`, CLIP_HINT);
  }

  const rawLoopStartIndex = value['loopStartIndex'];
  let loopStartIndex = 0;
  if (rawLoopStartIndex !== undefined) {
    if (typeof rawLoopStartIndex !== 'number' || !Number.isSafeInteger(rawLoopStartIndex)) {
      fail(
        `${path}.loopStartIndex`,
        `必须是安全整数，收到 ${String(rawLoopStartIndex)}`,
        `${CLIP_HINT}；范围 [0, ${frames.length - 1}]`,
      );
    }
    if (rawLoopStartIndex < 0 || rawLoopStartIndex >= frames.length) {
      fail(
        `${path}.loopStartIndex`,
        `必须在 [0, ${frames.length - 1}] 内，收到 ${String(rawLoopStartIndex)}`,
        `loopStartIndex 必须是 frames 的有效下标（0..${frames.length - 1}）`,
        { frameCount: frames.length },
      );
    }
    loopStartIndex = rawLoopStartIndex;
  }

  return Object.freeze({
    name,
    frames,
    loop,
    playbackRate,
    loopStartIndex,
  });
}

function readClipList(value: unknown, path: string): readonly NormalizedSpriteAnimationClip[] {
  if (!Array.isArray(value) || value.length === 0) {
    fail(path, '必须是非空 clip 数组', `${SET_HINT}；至少提供 1 个 clip`);
  }
  const clips: NormalizedSpriteAnimationClip[] = [];
  const seen = new Map<string, number>();
  for (let index = 0; index < value.length; index += 1) {
    const clip = readClip(value[index], `${path}[${index}]`);
    const firstIndex = seen.get(clip.name);
    if (firstIndex !== undefined) {
      fail(
        `${path}[${index}].name`,
        `clip 名称 "${clip.name}" 重复（首次出现在 ${path}[${firstIndex}]）`,
        '同一动画集合内 clip 名称必须唯一',
        { name: clip.name, firstIndex, duplicateIndex: index },
      );
    }
    seen.set(clip.name, index);
    clips.push(clip);
  }
  return Object.freeze(clips);
}

function normalizeClipCollection(
  input: unknown,
): readonly NormalizedSpriteAnimationClip[] {
  if (Array.isArray(input)) {
    return readClipList(input, 'clips');
  }
  if (isRecord(input)) {
    assertNoUnknownKeys(input, SET_KEYS, 'clips', SET_HINT);
    return readClipList(input['clips'], 'clips.clips');
  }
  fail('clips', '必须是 clip 数组或 { clips: [...] } 集合', SET_HINT);
}

/**
 * 校验单个 clip 定义并返回规范化后的不可变副本（填充缺省
 * `loop: true` / `playbackRate: 1` / `loopStartIndex: 0`）。
 * 不修改输入；未知字段、非法帧 / uvRect / 时长 / loopStartIndex 抛
 * `EngineError('INVALID_ARGUMENT')`（带 `details.path` 与 `hint`）。
 */
export function validateAnimationClip(clip: unknown): SpriteAnimationClip {
  return readClip(clip, 'clip');
}

/** 校验并规范化 clip 定义；等价于 `validateAnimationClip(clip)`。 */
export function createSpriteAnimationClip(clip: SpriteAnimationClip): SpriteAnimationClip {
  return readClip(clip, 'clip');
}

/**
 * 校验 `{ clips }` 动画集合：非空、逐 clip 校验、名称唯一。
 * 返回规范化后的不可变副本，不修改输入。
 */
export function validateAnimationSet(set: unknown): SpriteAnimationSet {
  if (!isRecord(set)) {
    fail('set', '必须是 { clips: [...] } 对象', SET_HINT);
  }
  assertNoUnknownKeys(set, SET_KEYS, 'set', SET_HINT);
  return Object.freeze({ clips: readClipList(set['clips'], 'set.clips') });
}

/** 从 clip 数组校验并创建不可变动画集合。 */
export function createSpriteAnimationSet(
  clips: readonly SpriteAnimationClip[],
): SpriteAnimationSet {
  return Object.freeze({ clips: readClipList(clips, 'clips') });
}

function readPlayOptions(value: unknown): { restart: boolean; speed: number | undefined } {
  if (!isRecord(value)) {
    fail('options', '必须是对象 { restart?: boolean, speed?: 有限正数 }', PLAY_HINT);
  }
  assertNoUnknownKeys(value, PLAY_OPTIONS_KEYS, 'options', PLAY_HINT);
  let restart = true;
  if (value['restart'] !== undefined) {
    if (typeof value['restart'] !== 'boolean') {
      fail('options.restart', `必须是 boolean，收到 ${String(value['restart'])}`, PLAY_HINT);
    }
    restart = value['restart'];
  }
  let speed: number | undefined;
  if (value['speed'] !== undefined) {
    speed = readPositiveFinite(value['speed'], 'options.speed', SPEED_HINT);
  }
  return { restart, speed };
}

/**
 * 确定性 2D 帧动画状态机。
 *
 * 状态与语义：
 * - 完全由 `update(deltaMs)` 手动推进，内部无时钟 / 定时器；
 * - 有效速率为 `speed × 当前 clip.playbackRate`，实际推进的动画时间为
 *   `deltaMs × 有效速率`（与帧 `durationMs` 同量纲）；
 * - `elapsedMs` 是当前帧已累计的动画时间（已乘有效速率），正常播放时满足
 *   `0 <= elapsedMs < frame.durationMs`；非循环 clip 播放完成后停在最后一帧且
 *   `elapsedMs === 最后一帧.durationMs`；
 * - 一次 update 恰好到达帧末尾（`elapsedMs + 推进量 === durationMs`）时进入下一帧、
 *   循环 clip 回绕到 `loopStartIndex`，新帧 `elapsedMs = 0`；
 * - 进入带有 `event` 的帧时按顺序收集事件；初始进入（构造 / `play()` / `stop()` 重置）
 *   不触发事件，只有 `update()` 推进进入（含循环回绕）才触发；循环每轮回绕都会再次触发；
 * - 非循环 clip 完成后 `playing = false`、`finished = true`，后续 update 不推进、
 *   不触发事件，`frame` / `uvRect` 停在最后一帧，直到 `play()` / `stop()` 重置；
 * - 暂停时 `update()` 不推进、不触发事件，返回 `changedFrame: false`；
 * - 单次 update 跨多帧 / 多轮时按时间顺序收集所有事件，循环使用周期数学批量推进；
 *   若触发事件数超过 `MAX_SPRITE_ANIMATION_EVENTS_PER_UPDATE`，抛
 *   `EngineError('INVALID_ARGUMENT')` 且状态保持不变。
 *
 * 别名：`SpriteAnimator`（同 `SpriteAnimation`）。
 */
export class SpriteAnimation {
  private readonly clipMap: ReadonlyMap<string, NormalizedSpriteAnimationClip>;
  private readonly clipList: readonly NormalizedSpriteAnimationClip[];
  private currentClipName: string;
  private frameIndexValue = 0;
  private elapsedMsValue = 0;
  private completedLoopsValue = 0;
  private playingValue: boolean;
  private pausedValue: boolean;
  private finishedValue = false;
  private speedValue = 1;

  /**
   * 构造动画状态机。`clips` 可以是 clip 数组或 `{ clips }` 集合（校验后规范化，
   * 不修改调用方对象）；`options.initialClip` 缺省为第一个 clip。
   *
   * 构造 / 切换到初始 clip 时进入第 0 帧但不触发该帧的 `event`。
   * `autoplay: false` 时停在首帧（`playing: false, paused: true`），等待 `play()` / `resume()`。
   */
  constructor(
    clips: readonly SpriteAnimationClip[] | SpriteAnimationSet,
    options: SpriteAnimationOptions = {},
  ) {
    if (!isRecord(options)) {
      fail('options', '必须是对象 { initialClip?: string, autoplay?: boolean }', OPTIONS_HINT);
    }
    assertNoUnknownKeys(options, OPTIONS_KEYS, 'options', OPTIONS_HINT);

    const rawInitialClip = options['initialClip'];
    let initialClipName: string | undefined;
    if (rawInitialClip !== undefined) {
      initialClipName = readNonEmptyString(rawInitialClip, 'options.initialClip', OPTIONS_HINT);
    }
    let autoplay = true;
    if (options['autoplay'] !== undefined) {
      if (typeof options['autoplay'] !== 'boolean') {
        fail(
          'options.autoplay',
          `必须是 boolean，收到 ${String(options['autoplay'])}`,
          OPTIONS_HINT,
        );
      }
      autoplay = options['autoplay'];
    }

    const normalizedClips = normalizeClipCollection(clips);
    const map = new Map<string, NormalizedSpriteAnimationClip>();
    for (const clip of normalizedClips) {
      map.set(clip.name, clip);
    }

    let initialClip: NormalizedSpriteAnimationClip;
    if (initialClipName === undefined) {
      initialClip = normalizedClips[0]!;
    } else {
      const found = map.get(initialClipName);
      if (found === undefined) {
        failClipNotFound(initialClipName, 'options.initialClip', [...map.keys()]);
      }
      initialClip = found;
    }

    this.clipMap = map;
    this.clipList = normalizedClips;
    this.currentClipName = initialClip.name;
    this.playingValue = autoplay;
    this.pausedValue = !autoplay;
  }

  /** 规范化后的全部 clip（不可变）。 */
  get clips(): readonly SpriteAnimationClip[] {
    return this.clipList;
  }

  /** 当前 clip 名称。 */
  get currentClip(): string {
    return this.currentClipName;
  }

  /** 当前 clip 的规范化定义。 */
  get clip(): SpriteAnimationClip {
    return this.currentClipData;
  }

  /** 当前帧索引。 */
  get frameIndex(): number {
    return this.frameIndexValue;
  }

  /** 当前帧对象（与 `currentFrame` 同义）。 */
  get frame(): SpriteAnimationFrame {
    return this.activeFrame();
  }

  /** 当前帧对象。 */
  get currentFrame(): SpriteAnimationFrame {
    return this.activeFrame();
  }

  /** 当前帧的 uvRect（与 `currentFrame.uvRect` 同一不可变对象）。 */
  get uvRect(): SpriteUvRect {
    return this.activeFrame().uvRect;
  }

  /** 当前帧已累计的动画时间（已乘 `speed × clip.playbackRate`，与 durationMs 同量纲）。 */
  get elapsedMs(): number {
    return this.elapsedMsValue;
  }

  /** 是否正在播放（暂停 / 停止 / 完成时为 false）。 */
  get playing(): boolean {
    return this.playingValue;
  }

  /** 是否处于显式暂停（或 `autoplay: false` 的初始暂停状态）。 */
  get paused(): boolean {
    return this.pausedValue;
  }

  /** 非循环 clip 是否已播放完成。 */
  get finished(): boolean {
    return this.finishedValue;
  }

  /** 当前 clip 已完成的循环回绕次数（切换 clip / 重播 / stop 时归零）。 */
  get completedLoops(): number {
    return this.completedLoopsValue;
  }

  /** `completedLoops` 的别名。 */
  get loopCount(): number {
    return this.completedLoopsValue;
  }

  /** 动画状态机速度（与 clip.playbackRate 相乘）；缺省 1。 */
  get speed(): number {
    return this.speedValue;
  }

  /** `speed` 的别名。 */
  get playbackRate(): number {
    return this.speedValue;
  }

  /** 返回当前帧的 uvRect（供 `SpriteBatch.add({ ...sprite, uvRect: animator.getSpriteUvRect() })`）。 */
  getSpriteUvRect(): SpriteUvRect {
    return this.activeFrame().uvRect;
  }

  /**
   * 设置动画状态机速度（有限正数 > 0）。非法值抛 `INVALID_ARGUMENT` 且不修改状态。
   * 速度只影响后续 `update()` 的推进量，不改变当前帧已累计的 `elapsedMs`。
   */
  setSpeed(rate: number): void {
    const speed = readPositiveFinite(rate, 'speed', SPEED_HINT);
    this.speedValue = speed;
  }

  /**
   * 播放指定 clip。
   *
   * - 未知 clip 名抛 `EngineError('NOT_FOUND')`（带 details.clipName / availableClips / hint），
   *   不修改状态；
   * - 目标 clip 与当前不同：切换到目标 clip 并从第 0 帧开始播放（重置进度 / 循环计数 / 完成标记）；
   * - 目标 clip 与当前相同：
   *   - `restart: true`（缺省）：回到第 0 帧重新播放；
   *   - `restart: false`：保留当前帧与进度；未完成时进入播放状态（可从暂停 / 停止恢复），
   *     已完成时保持 `finished` 状态（需要重播请传 `restart: true`）；
   * - 可选 `speed` 在全部校验通过后应用（持久生效，等同 `setSpeed`）；
   * - 进入首帧不触发事件（事件只在后续 `update()` 进入帧时触发）。
   */
  play(clipName: string, options: SpriteAnimationPlayOptions = {}): void {
    const name = readNonEmptyString(clipName, 'clipName', PLAY_HINT);
    const { restart, speed } = readPlayOptions(options);
    const target = this.clipMap.get(name);
    if (target === undefined) {
      failClipNotFound(name, 'clipName', [...this.clipMap.keys()]);
    }

    if (speed !== undefined) {
      this.speedValue = speed;
    }
    if (name !== this.currentClipName) {
      this.currentClipName = name;
      this.resetProgress(true);
    } else if (restart) {
      this.resetProgress(true);
    } else if (!this.finishedValue) {
      this.playingValue = true;
      this.pausedValue = false;
    }
  }

  /** 暂停：保留当前帧与 elapsedMs；完成后暂停无效果。 */
  pause(): void {
    if (this.finishedValue) return;
    this.playingValue = false;
    this.pausedValue = true;
  }

  /**
   * 恢复播放：从当前帧 / elapsedMs 继续；完成后恢复无效果。
   * 也可用于启动 `autoplay: false` 或 `stop()` 后的状态。
   */
  resume(): void {
    if (this.finishedValue) return;
    this.playingValue = true;
    this.pausedValue = false;
  }

  /** 停止并回到当前 clip 第 0 帧（清空进度 / 循环计数 / 完成标记，不触发事件）。 */
  stop(): void {
    this.frameIndexValue = 0;
    this.elapsedMsValue = 0;
    this.completedLoopsValue = 0;
    this.finishedValue = false;
    this.playingValue = false;
    this.pausedValue = false;
  }

  /**
   * 返回替换了 `uvRect` 的新 Sprite（浅拷贝，不修改输入）。
   * 复用 `SpriteBatch` 的 Sprite 校验（通过 `computeSpriteQuad` 校验所有字段），
   * 非法输入抛 `EngineError('INVALID_ARGUMENT')`（带 hint）。
   */
  toSprite(baseSprite: Sprite): Sprite {
    // 仅做校验：与 SpriteBatch.add / computeSpriteQuad 使用同一套规则。
    computeSpriteQuad(baseSprite);
    return {
      ...baseSprite,
      uvRect: { ...this.activeFrame().uvRect },
    };
  }

  /**
   * 使用 `deltaMs` 毫秒推进动画状态机（已按有效速率缩放）。
   *
   * - `deltaMs` 必须是有限非负数；非法值抛 `INVALID_ARGUMENT` 且不修改状态；
   * - `deltaMs === 0`、暂停 / 停止 / 已完成：no-op，返回当前快照与空 events；
   * - 循环 clip 使用周期数学批量推进（巨大 delta 不逐轮循环），事件按进入帧顺序收集；
   * - 触发事件数超过 `MAX_SPRITE_ANIMATION_EVENTS_PER_UPDATE` 时抛 `INVALID_ARGUMENT`
   *   且状态保持不变。
   */
  update(deltaMs: number): SpriteAnimationUpdate {
    if (typeof deltaMs !== 'number' || !Number.isFinite(deltaMs) || deltaMs < 0) {
      fail('deltaMs', `必须是有限的非负数字，收到 ${String(deltaMs)}`, DELTA_HINT);
    }
    if (deltaMs === 0 || !this.playingValue) {
      return this.snapshot(false, []);
    }

    const clip = this.currentClipData;
    const frames = clip.frames;
    const frameCount = frames.length;
    const loopStart = clip.loopStartIndex;

    const rate = this.speedValue * clip.playbackRate;
    if (!Number.isFinite(rate)) {
      fail(
        'speed',
        `有效播放速率（speed × clip.playbackRate）不是有限数字（${String(rate)}）`,
        SPEED_HINT,
      );
    }
    const scaledDelta = deltaMs * rate;
    if (!Number.isFinite(scaledDelta)) {
      fail(
        'deltaMs',
        `deltaMs × 有效播放速率 溢出为非有限数字（${String(scaledDelta)}）`,
        DELTA_HINT,
      );
    }
    if (scaledDelta === 0) {
      return this.snapshot(false, []);
    }

    let frameIndex = this.frameIndexValue;
    let elapsed = this.elapsedMsValue;
    let completedLoops = this.completedLoopsValue;
    let finished = false;
    let changedFrame = false;
    const events: string[] = [];

    const pushEvent = (frame: SpriteAnimationFrame): void => {
      if (frame.event === undefined) return;
      if (events.length >= MAX_SPRITE_ANIMATION_EVENTS_PER_UPDATE) {
        fail('deltaMs', `单次 update 触发的事件数超过安全上限 ${MAX_SPRITE_ANIMATION_EVENTS_PER_UPDATE}`, EVENT_LIMIT_HINT, {
          maxEvents: MAX_SPRITE_ANIMATION_EVENTS_PER_UPDATE,
        });
      }
      events.push(frame.event);
    };

    let remaining = scaledDelta;

    if (!clip.loop) {
      // 非循环：逐帧消耗至完成；帧数有限，最多推进 frameCount 次。
      for (;;) {
        const frame = frames[frameIndex]!;
        const toNext = frame.durationMs - elapsed;
        if (remaining < toNext) {
          elapsed += remaining;
          remaining = 0;
          break;
        }
        remaining -= toNext;
        if (frameIndex === frameCount - 1) {
          elapsed = frame.durationMs;
          finished = true;
          break;
        }
        frameIndex += 1;
        elapsed = 0;
        changedFrame = true;
        pushEvent(frames[frameIndex]!);
        if (remaining === 0) break;
      }
    } else {
      // 前导帧（索引 < loopStartIndex）：仅首次播放，不参与循环。
      while (frameIndex < loopStart && remaining > 0) {
        const frame = frames[frameIndex]!;
        const toNext = frame.durationMs - elapsed;
        if (remaining < toNext) {
          elapsed += remaining;
          remaining = 0;
          break;
        }
        remaining -= toNext;
        frameIndex += 1;
        elapsed = 0;
        changedFrame = true;
        pushEvent(frames[frameIndex]!);
        if (remaining === 0) break;
      }

      if (remaining > 0) {
        // 从当前位置到本轮循环回绕（进入 loopStartIndex）的剩余时间。
        let toWrap = frames[frameIndex]!.durationMs - elapsed;
        for (let index = frameIndex + 1; index < frameCount; index += 1) {
          toWrap += frames[index]!.durationMs;
        }

        /**
         * 在循环区间内逐帧推进（amount 必须小于一个完整循环周期，
         * 因此最多跨越 1 次回绕、迭代次数有界）。
         */
        const advanceWithinCycle = (amount: number): void => {
          let rest = amount;
          while (rest > 0) {
            const frame = frames[frameIndex]!;
            const toNext = frame.durationMs - elapsed;
            if (rest < toNext) {
              elapsed += rest;
              rest = 0;
              break;
            }
            rest -= toNext;
            if (frameIndex === frameCount - 1) {
              frameIndex = loopStart;
              elapsed = 0;
              completedLoops += 1;
              changedFrame = true;
              pushEvent(frames[frameIndex]!);
            } else {
              frameIndex += 1;
              elapsed = 0;
              changedFrame = true;
              pushEvent(frames[frameIndex]!);
            }
            if (rest === 0) break;
          }
        };

        if (remaining < toWrap) {
          advanceWithinCycle(remaining);
          remaining = 0;
        } else {
          // 到达本轮末尾并回绕一次（恰好到边界时也进入 loopStartIndex）。
          while (frameIndex < frameCount - 1) {
            const frame = frames[frameIndex]!;
            const toNext = frame.durationMs - elapsed;
            remaining -= toNext;
            frameIndex += 1;
            elapsed = 0;
            changedFrame = true;
            pushEvent(frames[frameIndex]!);
          }
          remaining -= frames[frameCount - 1]!.durationMs - elapsed;
          if (remaining < 0) remaining = 0;
          frameIndex = loopStart;
          elapsed = 0;
          completedLoops += 1;
          changedFrame = true;
          pushEvent(frames[frameIndex]!);

          if (remaining > 0) {
            // 一个完整循环周期（从 loopStartIndex 到下一次回绕进入 loopStartIndex）。
            let cycleTotal = 0;
            for (let index = loopStart; index < frameCount; index += 1) {
              cycleTotal += frames[index]!.durationMs;
            }
            const cycles = Math.floor(remaining / cycleTotal);
            if (cycles > 0) {
              const cycleEvents: string[] = [];
              for (let index = loopStart + 1; index < frameCount; index += 1) {
                const event = frames[index]!.event;
                if (event !== undefined) cycleEvents.push(event);
              }
              const wrapEvent = frames[loopStart]!.event;
              if (wrapEvent !== undefined) cycleEvents.push(wrapEvent);

              if (cycleEvents.length > 0) {
                const remainingCapacity = MAX_SPRITE_ANIMATION_EVENTS_PER_UPDATE - events.length;
                const maxCycles = Math.floor(remainingCapacity / cycleEvents.length);
                if (cycles > maxCycles) {
                  fail(
                    'deltaMs',
                    `单次 update 需要触发超过 ${MAX_SPRITE_ANIMATION_EVENTS_PER_UPDATE} 个动画事件`,
                    EVENT_LIMIT_HINT,
                    {
                      maxEvents: MAX_SPRITE_ANIMATION_EVENTS_PER_UPDATE,
                      atLeastEvents: events.length + cycles * cycleEvents.length,
                    },
                  );
                }
                for (let cycle = 0; cycle < cycles; cycle += 1) {
                  for (const event of cycleEvents) {
                    events.push(event);
                  }
                }
              }
              completedLoops += cycles;
              changedFrame = true;
              remaining -= cycles * cycleTotal;
              if (remaining < 0) remaining = 0;
            }
            if (remaining > 0) {
              advanceWithinCycle(remaining);
              remaining = 0;
            }
          }
        }
      }
    }

    this.frameIndexValue = frameIndex;
    this.elapsedMsValue = elapsed;
    this.completedLoopsValue = completedLoops;
    if (finished) {
      this.finishedValue = true;
      this.playingValue = false;
      this.pausedValue = false;
    }
    return this.snapshot(changedFrame, events);
  }

  private get currentClipData(): NormalizedSpriteAnimationClip {
    return this.clipMap.get(this.currentClipName)!;
  }

  private activeFrame(): SpriteAnimationFrame {
    return this.currentClipData.frames[this.frameIndexValue]!;
  }

  private resetProgress(playing: boolean): void {
    this.frameIndexValue = 0;
    this.elapsedMsValue = 0;
    this.completedLoopsValue = 0;
    this.finishedValue = false;
    this.playingValue = playing;
    this.pausedValue = !playing;
  }

  private snapshot(changedFrame: boolean, events: readonly string[]): SpriteAnimationUpdate {
    return {
      changedFrame,
      frameIndex: this.frameIndexValue,
      currentClip: this.currentClipName,
      finished: this.finishedValue,
      events,
    };
  }
}

/** `SpriteAnimation` 的别名。 */
export { SpriteAnimation as SpriteAnimator };

/** 创建 `SpriteAnimation` 的工厂函数（与 `new SpriteAnimation(clips, options)` 等价）。 */
export function createSpriteAnimator(
  clips: readonly SpriteAnimationClip[] | SpriteAnimationSet,
  options: SpriteAnimationOptions = {},
): SpriteAnimation {
  return new SpriteAnimation(clips, options);
}
