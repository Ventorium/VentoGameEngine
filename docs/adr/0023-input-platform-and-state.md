# ADR-0023 — 输入抽象：Platform Input 事件流与 Runtime InputState

> 状态：已生效 ｜ 日期：2026-12-16
> 关联：[ADR-0006](0006-headless-logic-simulation.md)、[ADR-0012](0012-distribution-channel.md)、[ADR-0017](0017-frame-lifecycle-and-target-liveness.md)
> 影响文档：[architecture/00-overview.md](../architecture/00-overview.md)、[architecture/02-platform-adapter.md](../architecture/02-platform-adapter.md)、[roadmap.md](../roadmap.md)

## 背景

02 规定输入属于 Platform Adapter 的运行时基础设施，业务不得直接依赖浏览器 / 小游戏事件 API；Runtime Core 负责输入语义（按键、指针、触摸、动作）。当前 `packages/platform` 没有 `InputPlatform`，也没有 Runtime 侧输入状态模块，P1 "基础输入"因此无法落地。

## 决策

### 1. Platform Input 接口（`packages/platform/src/types.ts`）

- `Platform` 增加 `readonly input: InputPlatform`（与 02 §1 一致）。
- 平台事件**归一化为方向无关、DOM-free 的规范事件**，不暴露 `KeyboardEvent` / `PointerEvent` / `TouchEvent` / 小游戏专有对象：
  ```ts
  export type PointerPhase = 'down' | 'move' | 'up' | 'cancel';
  export type PointerType = 'mouse' | 'touch' | 'pen' | 'unknown';
  export interface PointerInputEvent {
    readonly kind: 'pointer';
    readonly pointerId: number;
    readonly pointerType: PointerType;
    readonly phase: PointerPhase;
    /** 相对上屏画布左上角的逻辑像素（已按 backing size / CSS 尺寸换算）；无 canvas 时为 client 坐标。 */
    readonly x: number;
    readonly y: number;
    readonly button: number;       // 0 左键/主触点，1 中，2 右；非 down/up 为 -1
    readonly buttons: number;      // 当前按下的按钮位掩码
    readonly pressure: number;     // 0..1（无则 0.5 或缺省 0）
    readonly timestampMs: number;
  }
  export type KeyPhase = 'down' | 'up';
  export interface KeyInputEvent {
    readonly kind: 'key';
    readonly phase: KeyPhase;
    readonly code: string;         // 物理键位（KeyboardEvent.code 等）；非空
    readonly key: string;          // 字符值（可空）
    readonly repeat: boolean;
    readonly timestampMs: number;
  }
  export interface WheelInputEvent {
    readonly kind: 'wheel';
    readonly deltaX: number;
    readonly deltaY: number;
    readonly x: number;
    readonly y: number;
    readonly timestampMs: number;
  }
  export type InputEvent = PointerInputEvent | KeyInputEvent | WheelInputEvent;

  export interface InputCapabilities {
    readonly pointer: boolean;
    readonly touch: boolean;
    readonly keyboard: boolean;
    readonly wheel: boolean;
    readonly multiTouch: boolean;
  }
  export interface InputPlatform {
    readonly capabilities: InputCapabilities;
    onInput(listener: (event: InputEvent) => void): Unsubscribe;
  }
  ```
  说明：`onInput` 单通道按事件发生顺序投递；平台实现不得在事件发射时吞掉异常以外的处理（监听器异常行为由 `EventBus`/上层约定，见下）。能力缺失必须如实为 `false`，订阅本身不伪造事件。
- **HeadlessPlatform**：`HeadlessInputPlatform` 提供脚本化 `emit(event)` / `emitPointer` / `emitKey` / `emitWheel` 供确定性测试；`capabilities` 全部为 `false`（模拟环境没有真实输入硬件），`onInput` 正常登记监听器，`emit` 仅用于测试注入，不声称真实能力。
- **BrowserPlatform**：最小实现把 DOM 事件映射到规范事件：
  - 指针：优先 canvas 上的 `pointerdown` / `pointermove` / `pointerup` / `pointercancel`（无 canvas 监听能力时退回 window）；坐标按 canvas `getBoundingClientRect()` 与 `canvas.width / rect.width`、`canvas.height / rect.height` 换算为逻辑像素（无 rect 时用 client 坐标）。`pointerType` 映射 mouse/touch/pen，未知归一化为 `unknown`；`button` / `buttons` / `pressure` 取事件字段并校验数值。
  - 键盘：`keydown` / `keyup` 映射 `code` / `key` / `repeat`。
  - 滚轮：`wheel` 映射 `deltaX` / `deltaY` 与指针坐标；`preventDefault?` 不自动调用（由游戏/UI 层策略决定；若实现调用须记录原因，本切片默认不调用）。
  - 订阅返回 `Unsubscribe`：移除所有已注册 DOM 监听器（幂等）；无事件源（无 window/document/canvas）时 `onInput` 抛 `CAPABILITY_UNAVAILABLE`（hint 指向注入环境或使用 HeadlessInputPlatform）；`capabilities` 逐项反映实际可用事件源（如无 pointer 事件支持则 pointer/touch false）。
  - 不允许裸 `document` / `window` 标识符（与 G3 相同：通过注入环境或 `globalThis` 安全读取）；不导入 `@ventogame/graphics`。
- 小游戏 / Android WebView 输入适配留待后续平台切片；接口不变。

### 2. Runtime 输入状态（`packages/input/`，`@ventogame/input`）

- 只依赖 `@ventogame/core`（错误/事件类型）与 `@ventogame/platform` 的输入事件类型（Platform Adapter 在依赖方向下方；不导入任何平台实现类）；不含任何 DOM / GPU / 业务语义。
- 纯状态模块 `InputState`（可由 `Engine` 或测试直接驱动）：
  ```ts
  export class InputState {
    handleInput(event: InputEvent): void;
    /** 每帧结束时调用：清除本帧 pressed / released / wheel 增量，保留持续按住状态。 */
    endFrame(): void;
    isKeyDown(code: string): boolean;
    wasKeyPressed(code: string): boolean;
    wasKeyReleased(code: string): boolean;
    getPressedKeys(): readonly string[];
    isPointerDown(button?: number): boolean;       // 缺省 0
    wasPointerPressed(button?: number): boolean;
    wasPointerReleased(button?: number): boolean;
    pointerPosition(): { x: number; y: number };   // 最近一次指针 / 触点位置；无事件时 (0,0)
    getPointer(pointerId?: number): PointerSnapshot | null; // 指针 / 触摸点快照
    getPointers(): readonly PointerSnapshot[];
    getWheelDelta(): { x: number; y: number };     // 本帧累计，endFrame 清零
    getEvents(): readonly InputEvent[];            // 本帧事件缓冲（只读），endFrame 清空
    reset(): void;                                 // 清空全部状态、指针与边沿
  }
  export function bindPlatformInput(input: InputPlatform, state: InputState): Unsubscribe;
  ```
- 边沿语义：
  - `down` 设置 down；只有此前未按下时 `wasKeyPressed` / `wasPointerPressed` 为 true（重复 keydown / 重复 down 不刷新 pressed 边沿）；`up` 清除 down 并设置 released 边沿（此前未按下时 up 仍记录 released？规定：up 事件始终使 down=false，只有此前 down=true 才置 released 边沿，避免幽灵释放）。
  - 指针：按 `pointerId` 维护多个触点快照；`pointerPosition()` 取最近一次任意指针事件坐标；`isPointerDown(button)` 汇总所有 pointer 的 buttons 位或聚合状态（鼠标为主；触摸映射 button 0）。`pointer.cancel` 视为释放（若此前 down 置 released 边沿，清除该指针）。
  - 同一帧内多次 press/release 保留边沿直到 `endFrame()`；`endFrame()` 只清 pressed/released/wheel/events，保留持续状态（down 与指针位置）。
  - 非法事件（未知 kind、非有限坐标、空 key code）由 `INVALID_ARGUMENT` 拒绝，不修改状态。
- `bindPlatformInput` 订阅 `platform.onInput` 并逐事件调用 `state.handleInput`；返回 `platform` 的 `Unsubscribe`；重复绑定合法（各自独立取消）。

### 3. 与主循环 / 平台的集成边界

- `InputState` 不自动挂到 `Engine`（引擎不需要依赖 platform 输入类型来 tick；后续 Demo / Runtime 装配层创建 `InputState` 与 `bindPlatformInput`，并在每帧结束调用 `endFrame()`）。P1 验收以 `packages/input` 单测 + Headless/Browser 事件归一化测试为准。
- 事件时间戳使用平台提供的 `timestampMs`（缺失或非有限时归一化为 0）；不据此做帧步进，输入只影响逻辑状态。

## 理由

- 单一规范事件流让 Browser、Headless、未来小游戏适配器共享同一 `InputState` 语义与测试。
- 边沿状态由 Runtime 层统一处理，避免每个游戏脚本自行维护 "justPressed" 逻辑并出现重复触发 / 幽灵释放。
- 把平台事件监听器注册与 Runtime 查询解耦，便于确定性 headless 测试与脚本回放。
- 不在本切片引入 Action Map / 重绑定（键位映射是更高层功能，需单独设计 Schema 与序列化）。

## 后果

### 正面

- P1 基础输入有可测试的 Platform 接口、Browser 归一化实现与 Runtime 状态查询。
- 触摸 / 鼠标 / 键盘统一为 `InputEvent`，事件回放可用于确定性测试。

### 负面 / 代价

- Browser 的 `preventDefault`、指针捕获（pointer capture）、触摸滑动/手势识别、IME/文本输入不在本切片；这些需要后续 UI/输入切片单独定义。
- Headless 的 `capabilities` 全 false 但允许 `emit`，测试工具与真实能力判定由调用方区分（不得把 headless emit 当作真实硬件能力）。
- DOM 监听器的被动/非被动选项与滚动阻止策略未固定，可能影响移动端滚动；后续 Browser 输入硬化需补 `passive` 开关。

### 约束

- 禁止业务代码直接调用 `addEventListener` / `wx.onTouchStart` 等平台 API。
- 禁止在 `InputState` 或 `packages/input` 中引用 DOM / 小游戏 / 渲染类型。
- 禁止把平台能力缺失伪装为可用（`capabilities` 必须如实）。
- 禁止未在 `endFrame()` 清理边沿或事件缓冲导致跨帧重复触发。

## 实现状态

- 2026-12-16：契约定稿并落地：`packages/platform/src/types.ts`（`InputPlatform` / `InputEvent` / `InputCapabilities`，`Platform.input`）、`platform/browser.ts`（Browser 输入归一化）、`platform/headless.ts`（`HeadlessInputPlatform` 脚本注入）、`packages/input/`（`InputState` / `bindPlatformInput`）；测试见 `tests/platform-input.test.ts`、`tests/input-state.test.ts`。小游戏 / Android WebView 输入适配待后续平台切片。
