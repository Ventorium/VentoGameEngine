/**
 * RenderGraph：把 RenderTarget 串成管线。
 *
 * 首切片职责（`docs/architecture/01-render-target.md` §4）：
 * - 依赖拓扑排序（target 写入 → input 读取）；
 * - Pass 未启用时跳过；
 * - 按 Capability / Feature Level 选择降级实现，并强制上报
 *   `GRAPHICS_FEATURE_DEGRADED`（禁止静默降级）。
 *
 * 降级判定使用**单项 Capability**（`requires`）与 Feature Level（`minFeatureLevel`）
 * 两个独立维度：`minFeatureLevel` 是整组能力的下限，`requires` 是逐项要求。
 * 是否满足单项能力一律读 `device.caps`，不要用 `featureLevel` 数字代替。
 *
 * 临时 RenderTarget（ADR-0021）：Pass 可以用 `TransientTargetSpec` 声明临时目标，
 * 由 `TransientTargetPool` 在 `execute()` 内按匹配键 acquire 并在帧结束后归还；
 * `compile()` 保持纯计划语义（不 acquire / 不修改池统计）。
 */

import { assertArgument, EngineError } from '@ventogame/core';
import type { EventBus } from '@ventogame/core';

import type { FeatureLevel, GraphicsCapabilities, ShaderLanguage } from './capabilities';
import type { FrameEncoder, GraphicsDevice, PassDesc, PassEncoder } from './device';
import type { GraphicsDegradedEvent, GraphicsEvents } from './events';
import { resolveRenderTargetDescriptor } from './render-target';
import type {
  RenderTarget,
  RenderTargetDescriptor,
  ResolvedRenderTargetDescriptor,
} from './render-target';
import { transientTargetMatchKey } from './transient-targets';
import type { TransientTargetPool } from './transient-targets';

/**
 * 临时 RenderTarget 声明（ADR-0021 §1）。
 *
 * 描述符按规范化后的匹配键识别身份；同一帧内同一匹配键的多个引用会解析为同一个
 * 具体 `RenderTarget`。`label` / `isScreen` 不参与身份；`isScreen: true` 非法。
 */
export interface TransientTargetSpec {
  /** 由 TransientTargetPool 在帧内按此描述符 acquire / 复用。 */
  readonly transient: RenderTargetDescriptor;
}

export type RenderTargetRef = RenderTarget | TransientTargetSpec;
export type RenderPassTarget = RenderTargetRef | readonly RenderTargetRef[];

export interface RenderContext {
  readonly device: GraphicsDevice;
  readonly frameEncoder: FrameEncoder;
  readonly passEncoder: PassEncoder;
  /** 实际执行的 Pass 名（选用降级实现时为降级实现的名字）。 */
  readonly name: string;
  readonly target: RenderTarget | readonly RenderTarget[];
  readonly inputs: readonly RenderTarget[];
}

/**
 * Pass 契约。
 *
 * `target` / `inputs` 是后端无关的 RenderTarget 引用。
 * `minFeatureLevel > 0` 或 `requires` 非空的 Pass 是**有条件 Pass**，**必须**
 * 提供 `fallback`（链式下降，最终落到 minFeatureLevel 为 0 且无 requires 的
 * 无条件 Pass）。`execute` 是引擎内部的管线编排；其内部绘制指令必须通过
 * `passEncoder` 发出同步、可序列化的命令，不得把闭包传进渲染指令。
 */
export interface RenderPass {
  readonly name: string;
  /** 被降级的能力名（事件用）；缺省等于 Pass 名。 */
  readonly feature?: string;
  readonly target: RenderPassTarget;
  readonly inputs: readonly RenderTargetRef[];
  /** 本帧是否执行；缺省 true。可运行时切换以跳过 Pass。 */
  enabled?: boolean;
  readonly minFeatureLevel?: FeatureLevel;
  /**
   * 必须满足的单项 Capability 集合。判定规则：
   * - boolean 能力只能要求 `true`（`false` 非法）；
   * - `msaa` 要求设备值 >= 要求值（要求值只能是 1 / 2 / 4）；
   * - `mrt` 要求设备值 >= 要求值（要求值为非负整数）；
   * - `shaderLanguage` / `extensions` 要求设备数组包含全部要求元素。
   *
   * 空对象等同于无要求。未知 key、类型非法在 `addPass` 阶段报 `INVALID_ARGUMENT`。
   */
  readonly requires?: Partial<GraphicsCapabilities>;
  /** 本 Pass 的颜色清除值；缺省不发出 clearColor。 */
  readonly clearColor?: readonly [number, number, number, number];
  /** 本 Pass 的深度清除值；缺省不发出 clearDepth。 */
  readonly clearDepth?: number;
  /** 本 Pass 的模板清除值；缺省不发出 clearStencil。 */
  readonly clearStencil?: number;
  readonly fallback?: RenderPass;
  execute(context: RenderContext): void;
}

export interface PlannedPass {
  /** 顶层 Pass 名（降级前声明的契约名）。 */
  readonly name: string;
  /** 实际执行的 Pass（可能是降级实现）。 */
  readonly pass: RenderPass;
  readonly degraded: boolean;
}

export interface RenderGraphPlan {
  readonly passes: readonly PlannedPass[];
  readonly skipped: readonly string[];
  readonly degradations: readonly GraphicsDegradedEvent[];
}

export interface RenderGraphReport {
  /** 按执行顺序排列的顶层 Pass 名。 */
  readonly executed: readonly string[];
  readonly skipped: readonly string[];
  readonly degradations: readonly GraphicsDegradedEvent[];
}

export interface RenderGraphOptions {
  /**
   * 显式指定的降级事件总线；缺省时 `execute(device)` 上报到 `device.events`。
   *
   * 显式传入时只发到该总线，不同时发设备总线（避免同一订阅者收到重复事件）。
   */
  readonly events?: EventBus<GraphicsEvents>;
  /**
   * 临时 RenderTarget 池（ADR-0021）。
   *
   * 使用 `TransientTargetSpec` 时必须配置；池绑定的设备必须与 compile / execute
   * 传入的设备一致，否则 `INVALID_ARGUMENT`。未使用 transient spec 时不会调用池。
   */
  readonly transientPool?: TransientTargetPool;
}

interface PlanNode {
  /** 顶层声明顺序，用于稳定拓扑排序。 */
  readonly index: number;
  readonly name: string;
  readonly pass: RenderPass;
  readonly degraded: boolean;
}

type MutableCapabilityRequirements = {
  -readonly [K in keyof GraphicsCapabilities]?: GraphicsCapabilities[K];
};

type BooleanCapabilityKey = {
  [K in keyof GraphicsCapabilities]: GraphicsCapabilities[K] extends boolean ? K : never;
}[keyof GraphicsCapabilities];

/** 单项能力 key 的稳定顺序（与 GraphicsCapabilities 接口顺序一致）。 */
const CAPABILITY_KEYS = [
  'uniformBuffer',
  'instancing',
  'nonPowerOfTwoMipmap',
  'floatRenderTarget',
  'depthTextureSampling',
  'msaa',
  'mrt',
  'compute',
  'storageBuffer',
  'storageTexture',
  'indirectDraw',
  'timestampQuery',
  'asyncPipelineCompile',
  'errorScope',
  'shaderLanguage',
  'extensions',
] as const;

type CapabilityKey = (typeof CAPABILITY_KEYS)[number];

const CAPABILITY_KEY_SET: ReadonlySet<string> = new Set(CAPABILITY_KEYS);

const BOOLEAN_CAPABILITY_KEYS: readonly BooleanCapabilityKey[] = [
  'uniformBuffer',
  'instancing',
  'nonPowerOfTwoMipmap',
  'floatRenderTarget',
  'depthTextureSampling',
  'compute',
  'storageBuffer',
  'storageTexture',
  'indirectDraw',
  'timestampQuery',
  'asyncPipelineCompile',
  'errorScope',
];

const BOOLEAN_CAPABILITY_KEY_SET: ReadonlySet<string> = new Set(BOOLEAN_CAPABILITY_KEYS);

function targetList(target: RenderPassTarget): readonly RenderTargetRef[] {
  return Array.isArray(target) ? target : [target as RenderTargetRef];
}

/** 识别 TransientTargetSpec：对象含非 null 对象 `transient` 字段且无 number `id`（ADR-0021 §1）。 */
export function isTransientTargetSpec(value: unknown): value is TransientTargetSpec {
  if (!isRecord(value)) return false;
  if (typeof (value as { readonly id?: unknown }).id === 'number') return false;
  return isRecord((value as { readonly transient?: unknown }).transient);
}

function assertRenderTarget(value: unknown, context: string): asserts value is RenderTarget {
  assertArgument(
    value !== null &&
      typeof value === 'object' &&
      typeof (value as { readonly id?: unknown }).id === 'number',
    `${context} 不是合法的 RenderTarget`,
    'Pass 的 target / inputs 必须引用由 GraphicsDevice 创建的 RenderTarget 或 TransientTargetSpec',
  );
}

function resolveTransientDescriptor(
  spec: TransientTargetSpec,
  context: string,
): ResolvedRenderTargetDescriptor {
  let resolved: ResolvedRenderTargetDescriptor;
  try {
    resolved = resolveRenderTargetDescriptor(spec.transient);
  } catch (error) {
    if (error instanceof EngineError && error.code === 'INVALID_ARGUMENT') {
      throw new EngineError(
        'INVALID_ARGUMENT',
        `${context} 的临时 RenderTarget 描述符无效：${error.message}`,
        {
          cause: error,
          ...(error.details === undefined ? {} : { details: error.details }),
          hint: error.hint ?? '传入合法的 RenderTargetDescriptor（width / height / colorFormat 等）',
        },
      );
    }
    throw error;
  }
  assertArgument(
    resolved.isScreen !== true,
    `${context} 的临时 RenderTarget 描述符不能设置 isScreen: true`,
    '临时目标池不接受屏幕目标；屏幕目标由 device.getScreenRenderTarget() 提供',
  );
  return resolved;
}

function assertRenderTargetRef(value: unknown, context: string): asserts value is RenderTargetRef {
  if (isTransientTargetSpec(value)) {
    resolveTransientDescriptor(value, context);
    return;
  }
  assertRenderTarget(value, context);
}

function assertTransientPoolConfigured(hasPool: boolean, context: string): void {
  assertArgument(
    hasPool,
    `${context} 使用了 TransientTargetSpec，但 RenderGraphOptions.transientPool 未配置`,
    '在 new RenderGraph({ transientPool: pool }) 中传入 TransientTargetPool（与执行图使用同一 GraphicsDevice 创建）',
  );
}

interface TargetRefInfo {
  readonly key: string;
  readonly transient: boolean;
  readonly descriptor?: ResolvedRenderTargetDescriptor;
  readonly targetId?: number;
}

/** 校验引用形状并计算身份键：concrete → `id:<id>`；transient → `transient:<matchKey>`。 */
function inspectTargetRef(value: unknown, context: string): TargetRefInfo {
  if (isTransientTargetSpec(value)) {
    const descriptor = resolveTransientDescriptor(value, context);
    return {
      key: `transient:${transientTargetMatchKey(descriptor)}`,
      transient: true,
      descriptor,
    };
  }
  assertRenderTargetRef(value, context);
  const target = value as RenderTarget;
  return { key: `id:${target.id}`, transient: false, targetId: target.id };
}

function describeTransientRef(info: TargetRefInfo): string {
  const descriptor = info.descriptor;
  if (descriptor === undefined) return info.key;
  return `${info.key}（${descriptor.width}×${descriptor.height} ${descriptor.colorFormat}）`;
}

function readMinFeatureLevel(pass: RenderPass, context: string): FeatureLevel {
  const level = pass.minFeatureLevel ?? 0;
  assertArgument(
    level === 0 || level === 1 || level === 2 || level === 3,
    `${context} 的 minFeatureLevel 必须是 0–3，收到 ${String(level)}`,
    'minFeatureLevel 只能是 0 / 1 / 2 / 3',
  );
  return level;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 校验并规范化 `requires`。
 *
 * 规范化规则：`undefined` 字段视为省略；空数组（`shaderLanguage` / `extensions`）
 * 视为无要求；数组元素去重并保留声明顺序。返回值只包含实际要求的 key。
 */
function readRequirements(pass: RenderPass, context: string): MutableCapabilityRequirements {
  const requires: unknown = pass.requires;
  if (requires === undefined) return {};
  assertArgument(
    isRecord(requires),
    `${context} 的 requires 必须是对象`,
    'requires 形如 { floatRenderTarget: true, msaa: 2, extensions: ["EXT_x"] }',
  );

  const normalized: MutableCapabilityRequirements = {};
  for (const key of Object.keys(requires)) {
    if (!CAPABILITY_KEY_SET.has(key)) {
      throw new EngineError('INVALID_ARGUMENT', `${context} 的 requires 含未知能力 "${key}"`, {
        hint: `可用能力：${CAPABILITY_KEYS.join(' / ')}`,
      });
    }
    const value = requires[key];
    if (value === undefined) continue;

    if (BOOLEAN_CAPABILITY_KEY_SET.has(key)) {
      assertArgument(
        value === true,
        `${context} 的 requires.${key} 只能要求 true，收到 ${String(value)}`,
        'boolean 能力不要求时省略该字段；不能要求 false',
      );
      normalized[key as BooleanCapabilityKey] = true;
      continue;
    }

    switch (key as CapabilityKey) {
      case 'msaa':
        assertArgument(
          value === 1 || value === 2 || value === 4,
          `${context} 的 requires.msaa 必须是 1 / 2 / 4，收到 ${String(value)}`,
          'msaa 要求值是采样数，只能是 1 / 2 / 4',
        );
        normalized.msaa = value;
        break;
      case 'mrt':
        assertArgument(
          typeof value === 'number' && Number.isInteger(value) && value >= 0,
          `${context} 的 requires.mrt 必须是非负整数，收到 ${String(value)}`,
          'mrt 要求最大 Color Attachment 数，建议 >= 1',
        );
        normalized.mrt = value;
        break;
      case 'shaderLanguage': {
        assertArgument(
          Array.isArray(value),
          `${context} 的 requires.shaderLanguage 必须是数组`,
          '期望值形如 ["wgsl"] 或 ["wgsl", "glsl-es-300"]',
        );
        const list: ShaderLanguage[] = [];
        for (const item of value) {
          assertArgument(
            item === 'wgsl' || item === 'glsl-es-300',
            `${context} 的 requires.shaderLanguage 含非法元素 ${String(item)}`,
            '可用着色语言：wgsl / glsl-es-300',
          );
          if (!list.includes(item)) list.push(item);
        }
        if (list.length > 0) normalized.shaderLanguage = list;
        break;
      }
      case 'extensions': {
        assertArgument(
          Array.isArray(value),
          `${context} 的 requires.extensions 必须是数组`,
          '期望值形如 ["EXT_color_buffer_float"]',
        );
        const list: string[] = [];
        for (const item of value) {
          assertArgument(
            typeof item === 'string' && item.length > 0,
            `${context} 的 requires.extensions 含非法元素 ${String(item)}`,
            '扩展名必须是非空字符串',
          );
          if (!list.includes(item)) list.push(item);
        }
        if (list.length > 0) normalized.extensions = list;
        break;
      }
      default:
        // CAPABILITY_KEY_SET 已排除未知 key，这里只可能是 boolean / msaa / mrt /
        // shaderLanguage / extensions 之外的 key，防御性报错。
        throw new EngineError(
          'INVALID_ARGUMENT',
          `${context} 的 requires 含不支持的能力 "${String(key)}"`,
          { hint: `可用能力：${CAPABILITY_KEYS.join(' / ')}` },
        );
    }
  }
  return normalized;
}

function hasRequirements(requirements: MutableCapabilityRequirements): boolean {
  return Object.keys(requirements).length > 0;
}

function describeRequirements(requirements: MutableCapabilityRequirements): string {
  return hasRequirements(requirements) ? JSON.stringify(requirements) : '无';
}

function formatRequirement(key: CapabilityKey, value: unknown): string {
  if (key === 'msaa' || key === 'mrt') return `${key}>=${String(value)}`;
  if (key === 'shaderLanguage' || key === 'extensions') {
    return `${key}:${(value as readonly string[]).join(',')}`;
  }
  return key;
}

/**
 * 判断 fallback 相对 current 是否只减不增。
 *
 * 返回 `violation` 表示 fallback 新增 / 提高了要求；`weaker` 表示至少有一个
 * 维度严格变弱（要求被省略、数值降低或数组缩小）。Feature Level 的比较由调用方
 * 单独完成。
 */
function compareRequirements(
  current: MutableCapabilityRequirements,
  fallback: MutableCapabilityRequirements,
): { readonly weaker: boolean; readonly violation?: string } {
  let weaker = false;

  for (const key of CAPABILITY_KEYS) {
    const fallbackValue = (fallback as Record<string, unknown>)[key];
    if (fallbackValue === undefined) continue;
    const currentValue = (current as Record<string, unknown>)[key];
    if (currentValue === undefined) {
      return {
        weaker,
        violation: `新增了当前没有的能力要求 "${formatRequirement(key, fallbackValue)}"`,
      };
    }

    if (BOOLEAN_CAPABILITY_KEY_SET.has(key)) {
      // 两边都只能是 true；要求相同，不构成严格变弱。
      continue;
    }

    if (key === 'msaa' || key === 'mrt') {
      const fallbackNumber = fallbackValue as number;
      const currentNumber = currentValue as number;
      if (fallbackNumber > currentNumber) {
        return {
          weaker,
          violation: `${key} 要求 ${fallbackNumber} 高于当前的 ${currentNumber}`,
        };
      }
      if (fallbackNumber < currentNumber) weaker = true;
      continue;
    }

    const fallbackList = fallbackValue as readonly string[];
    const currentList = currentValue as readonly string[];
    for (const item of fallbackList) {
      if (!currentList.includes(item)) {
        return {
          weaker,
          violation: `${key} 新增了当前没有的要求 "${item}"`,
        };
      }
    }
    // 规范化后数组元素唯一；长度更小意味着是严格子集（要求被缩小）。
    if (fallbackList.length < currentList.length) weaker = true;
  }

  // 当前有、fallback 没有的要求即被省略，构成严格变弱。
  for (const key of CAPABILITY_KEYS) {
    const currentValue = (current as Record<string, unknown>)[key];
    const fallbackValue = (fallback as Record<string, unknown>)[key];
    if (currentValue !== undefined && fallbackValue === undefined) weaker = true;
  }

  return { weaker };
}

function collectMissingRequirements(
  pass: RenderPass,
  requirements: MutableCapabilityRequirements,
  device: GraphicsDevice,
): string[] {
  const missing: string[] = [];
  const seen = new Set<string>();
  const add = (token: string): void => {
    if (seen.has(token)) return;
    seen.add(token);
    missing.push(token);
  };

  const requiredLevel = pass.minFeatureLevel ?? 0;
  if (device.featureLevel < requiredLevel) add(`featureLevel:${requiredLevel}`);

  for (const key of CAPABILITY_KEYS) {
    const required = (requirements as Record<string, unknown>)[key];
    if (required === undefined) continue;

    if (BOOLEAN_CAPABILITY_KEY_SET.has(key)) {
      if (!device.caps[key as BooleanCapabilityKey]) add(key);
      continue;
    }

    if (key === 'msaa' || key === 'mrt') {
      if (device.caps[key] < (required as number)) add(`${key}>=${String(required)}`);
      continue;
    }

    const requiredList = required as readonly string[];
    const availableList: readonly string[] =
      key === 'shaderLanguage' ? device.caps.shaderLanguage : device.caps.extensions;
    for (const item of requiredList) {
      if (!availableList.includes(item)) add(`${key}:${item}`);
    }
  }

  return missing;
}

function validatePassShape(
  pass: RenderPass,
  hasTransientPool: boolean,
): MutableCapabilityRequirements {
  assertArgument(
    typeof pass.name === 'string' && pass.name.trim().length > 0,
    'RenderPass.name 不能为空',
    '每个 Pass 都必须有唯一且非空的名字',
  );
  const context = `Pass "${pass.name}"`;
  const targets = targetList(pass.target);
  assertArgument(targets.length > 0, `${context} 没有 target`, '每个 Pass 至少写入一个 RenderTarget');

  const seen = new Map<string, TargetRefInfo>();
  for (const target of targets) {
    const targetContext = `${context} 的 target`;
    const info = inspectTargetRef(target, targetContext);
    if (info.transient) assertTransientPoolConfigured(hasTransientPool, targetContext);
    if (seen.has(info.key)) {
      if (info.transient) {
        throw new EngineError(
          'INVALID_ARGUMENT',
          `${context} 重复写入临时 RenderTarget ${describeTransientRef(info)}`,
          {
            hint: '同一个 Pass 的 targets 不能出现重复目标；相同匹配键的 TransientTargetSpec 视为同一个临时目标',
          },
        );
      }
      throw new EngineError(
        'INVALID_ARGUMENT',
        `${context} 重复写入 RenderTarget #${info.targetId}`,
        { hint: '同一个 Pass 的 targets 不能出现重复目标' },
      );
    }
    seen.set(info.key, info);
  }

  assertArgument(
    Array.isArray(pass.inputs),
    `${context} 的 inputs 必须是数组`,
    '每个 Pass 都必须提供 inputs（可以是空数组）',
  );
  for (const input of pass.inputs) {
    const inputContext = `${context} 的 input`;
    const info = inspectTargetRef(input, inputContext);
    if (info.transient) assertTransientPoolConfigured(hasTransientPool, inputContext);
    if (!seen.has(info.key)) continue;
    if (info.transient) {
      throw new EngineError(
        'INVALID_ARGUMENT',
        `${context} 的 targets 与 inputs 引用了同一个临时 RenderTarget ${describeTransientRef(info)}`,
        {
          hint: `临时目标 ${info.key} 既被本 Pass 写入又被本 Pass 采样；请拆分为两个 Pass（先写入、后采样），或改为正确的输入目标（相同匹配键的 TransientTargetSpec 视为同一个临时目标）`,
        },
      );
    }
    throw new EngineError(
      'INVALID_ARGUMENT',
      `${context} 的 targets 与 inputs 引用了同一个 RenderTarget #${info.targetId}`,
      {
        hint: `目标 #${info.targetId} 既被本 Pass 写入又被本 Pass 采样；请拆分为两个 Pass（先写入、后采样），或改为正确的输入目标`,
      },
    );
  }

  return readRequirements(pass, context);
}

/**
 * 校验 Pass 实际引用的 RenderTarget 属于当前设备且仍存活（ADR-0017）。
 *
 * 与设备 `beginPass` 的归属 / 存活校验保持同一个错误码 `NOT_FOUND`，但把失败
 * 前移到 `compile`（因此 `execute` 在 `beginFrame` 之前就会失败，不会开启帧）。
 */
function assertTargetUsable(
  device: GraphicsDevice,
  target: RenderTarget,
  passName: string,
  role: 'target' | 'input',
): void {
  if (target.destroyed === true) {
    throw new EngineError(
      'NOT_FOUND',
      `Pass "${passName}" 的 ${role} RenderTarget #${target.id} 已销毁`,
      {
        details: { pass: passName, role, targetId: target.id, reason: 'destroyed' },
        hint: '必须传入由当前 GraphicsDevice 创建且未 destroy 的 RenderTarget；为失效目标重建 RenderTarget，或禁用该 Pass',
      },
    );
  }
  if (!device.ownsRenderTarget(target)) {
    throw new EngineError(
      'NOT_FOUND',
      `Pass "${passName}" 的 ${role} RenderTarget #${target.id} 不属于当前 GraphicsDevice`,
      {
        details: { pass: passName, role, targetId: target.id, reason: 'not-owned' },
        hint: '必须传入由当前 GraphicsDevice 创建且未 destroy 的 RenderTarget（屏幕目标用 getScreenRenderTarget()）；不能跨设备或使用伪造对象',
      },
    );
  }
}

function validatePassStructure(pass: RenderPass, hasTransientPool: boolean): void {
  let current = pass;
  let currentRequires = validatePassShape(pass, hasTransientPool);
  const seenPasses = new Set<RenderPass>([pass]);
  const seenNames = new Set<string>([pass.name]);

  for (;;) {
    const currentLevel = readMinFeatureLevel(current, `Pass "${current.name}"`);
    if (currentLevel === 0 && !hasRequirements(currentRequires)) break;

    const fallback = current.fallback;
    assertArgument(
      fallback !== undefined,
      `Pass "${pass.name}" 的条件 Pass "${current.name}"（minFeatureLevel=${currentLevel}，` +
        `requires=${describeRequirements(currentRequires)}）缺少 fallback`,
      '只要声明了 minFeatureLevel > 0 或 requires，就必须提供降级实现，最终落到无条件 Pass',
    );

    const fallbackRequires = validatePassShape(fallback, hasTransientPool);
    const fallbackLevel = readMinFeatureLevel(
      fallback,
      `Pass "${pass.name}" 的 fallback "${fallback.name}"`,
    );
    assertArgument(
      !seenPasses.has(fallback) && !seenNames.has(fallback.name),
      `Pass "${pass.name}" 的降级链存在循环或重复 Pass 名：${fallback.name}`,
      'fallback 链必须严格变弱并最终终止，降级实现必须有可区分的名字',
    );
    assertArgument(
      fallbackLevel <= currentLevel,
      `Pass "${pass.name}" 的 fallback "${fallback.name}" 的 minFeatureLevel(${fallbackLevel}) ` +
        `不能高于当前 Pass "${current.name}"(${currentLevel})`,
      'fallback 不得提高 Feature Level 要求',
    );

    const comparison = compareRequirements(currentRequires, fallbackRequires);
    assertArgument(
      comparison.violation === undefined,
      `Pass "${pass.name}" 的 fallback "${fallback.name}" ${comparison.violation ?? ''}`,
      'fallback 不得新增或提高能力要求（降级链必须只减不增）',
    );
    assertArgument(
      fallbackLevel < currentLevel || comparison.weaker,
      `Pass "${pass.name}" 的 fallback "${fallback.name}" 必须严格弱于当前 Pass "${current.name}"`,
      '至少一项要求被降低 / 省略 / 缩小，或 minFeatureLevel 更低',
    );

    seenPasses.add(fallback);
    seenNames.add(fallback.name);
    current = fallback;
    currentRequires = fallbackRequires;
  }
}

function orderNodes(nodes: readonly PlanNode[]): PlanNode[] {
  if (nodes.length === 0) return [];

  const outgoing = new Map<PlanNode, Set<PlanNode>>();
  const indegree = new Map<PlanNode, number>();
  for (const node of nodes) {
    outgoing.set(node, new Set());
    indegree.set(node, 0);
  }

  const addEdge = (from: PlanNode, to: PlanNode): void => {
    if (from === to) return;
    const edges = outgoing.get(from);
    if (edges === undefined || edges.has(to)) return;
    edges.add(to);
    indegree.set(to, (indegree.get(to) ?? 0) + 1);
  };

  // 同一 target 的多次写入按声明顺序串行（WAW）。
  // 身份键：concrete → `id:<id>`；transient → `transient:<matchKey>`（ADR-0021 §2）。
  const writers = new Map<string, PlanNode[]>();
  for (const node of nodes) {
    for (const target of targetList(node.pass.target)) {
      const key = inspectTargetRef(target, `Pass "${node.name}" 的 target`).key;
      const list = writers.get(key);
      if (list === undefined) writers.set(key, [node]);
      else list.push(node);
    }
  }

  const lastWriter = new Map<string, PlanNode>();
  for (const [targetKey, list] of writers) {
    for (let i = 1; i < list.length; i += 1) {
      addEdge(list[i - 1]!, list[i]!);
    }
    lastWriter.set(targetKey, list[list.length - 1]!);
  }

  // 读取依赖：读者依赖该 target 的最后写入者（同 Pass 自读写忽略自环）。
  for (const node of nodes) {
    for (const input of node.pass.inputs) {
      const key = inspectTargetRef(input, `Pass "${node.name}" 的 input`).key;
      const writer = lastWriter.get(key);
      if (writer !== undefined) addEdge(writer, node);
    }
  }

  const ready = nodes
    .filter((node) => indegree.get(node) === 0)
    .sort((a, b) => a.index - b.index);
  const ordered: PlanNode[] = [];

  while (ready.length > 0) {
    const next = ready.shift()!;
    ordered.push(next);
    for (const to of outgoing.get(next) ?? []) {
      const remaining = (indegree.get(to) ?? 0) - 1;
      indegree.set(to, remaining);
      if (remaining === 0) {
        ready.push(to);
        ready.sort((a, b) => a.index - b.index);
      }
    }
  }

  if (ordered.length !== nodes.length) {
    const placed = new Set(ordered);
    const remaining = nodes.filter((node) => !placed.has(node)).map((node) => node.name);
    throw new EngineError('INVALID_ARGUMENT', `RenderGraph 存在循环依赖：${remaining.join(' → ')}`, {
      details: { passes: remaining },
      hint: '检查 Pass 的 target / inputs 依赖，拆掉读写环路',
    });
  }

  return ordered;
}

function passUsesTransientSpec(pass: RenderPass): boolean {
  return (
    targetList(pass.target).some((ref) => isTransientTargetSpec(ref)) ||
    pass.inputs.some((ref) => isTransientTargetSpec(ref))
  );
}

function transientSpecKey(spec: TransientTargetSpec, context: string): string {
  const descriptor = resolveTransientDescriptor(spec, context);
  return `transient:${transientTargetMatchKey(descriptor)}`;
}

function acquireTransientRef(
  ref: RenderTargetRef,
  context: string,
  pool: TransientTargetPool,
  targetsByKey: Map<string, RenderTarget>,
  acquired: RenderTarget[],
): void {
  if (!isTransientTargetSpec(ref)) return;
  const descriptor = resolveTransientDescriptor(ref, context);
  const key = `transient:${transientTargetMatchKey(descriptor)}`;
  if (targetsByKey.has(key)) return;
  const target = pool.acquire(descriptor);
  targetsByKey.set(key, target);
  acquired.push(target);
}

function resolveTargetRefForExecution(
  ref: RenderTargetRef,
  targetsByKey: ReadonlyMap<string, RenderTarget>,
  context: string,
): RenderTarget {
  if (!isTransientTargetSpec(ref)) return ref;
  const key = transientSpecKey(ref, context);
  const target = targetsByKey.get(key);
  if (target === undefined) {
    throw new EngineError('INTERNAL', `${context} 的临时 RenderTarget 未在本次 execute 中 acquire`, {
      hint: 'TransientTargetSpec 必须先在 execute 的 acquire 阶段按匹配键解析；检查 RenderGraph 实现是否正确建立映射',
    });
  }
  return target;
}

interface ResolvedPlannedPass {
  readonly pass: RenderPass;
  /** 保持原始单值 / 数组形态，Pass 收到的 target 始终是具体 RenderTarget。 */
  readonly target: RenderTarget | readonly RenderTarget[];
  readonly targets: readonly RenderTarget[];
  readonly inputs: readonly RenderTarget[];
}

function resolvePlannedPass(
  planned: PlannedPass,
  targetsByKey: ReadonlyMap<string, RenderTarget>,
): ResolvedPlannedPass {
  const pass = planned.pass;
  const rawTarget = pass.target;
  let contextTarget: RenderTarget | readonly RenderTarget[];
  let targets: readonly RenderTarget[];
  if (Array.isArray(rawTarget)) {
    const list = rawTarget as readonly RenderTargetRef[];
    const resolved = list.map((ref) =>
      resolveTargetRefForExecution(ref, targetsByKey, `Pass "${pass.name}" 的 target`),
    );
    contextTarget = resolved;
    targets = resolved;
  } else {
    const resolved = resolveTargetRefForExecution(
      rawTarget as RenderTargetRef,
      targetsByKey,
      `Pass "${pass.name}" 的 target`,
    );
    contextTarget = resolved;
    targets = [resolved];
  }
  const inputs = pass.inputs.map((input) =>
    resolveTargetRefForExecution(input, targetsByKey, `Pass "${pass.name}" 的 input`),
  );
  return { pass, target: contextTarget, targets, inputs };
}

export class RenderGraph {
  private readonly passes: RenderPass[] = [];
  /** 显式传入的事件总线；未传时执行期上报到 `device.events`（不创建丢弃通道）。 */
  private readonly events: EventBus<GraphicsEvents> | undefined;
  /** 临时 RenderTarget 池（ADR-0021）；未配置时不允许使用 TransientTargetSpec。 */
  private readonly transientPool: TransientTargetPool | undefined;
  private readonly reportedDegradations = new Set<string>();

  constructor(options: RenderGraphOptions = {}) {
    this.events = options.events;
    this.transientPool = options.transientPool;
  }

  get passCount(): number {
    return this.passes.length;
  }

  /**
   * 添加 Pass。结构错误（缺 fallback、降级链不成立、requires 非法、重复名字、
   * target 与 input 引用同一 RenderTarget / 临时目标、transient 描述符非法或
   * 未配置 transientPool 等）在添加时抛出，而不是等运行时才发现。
   */
  addPass(pass: RenderPass): this {
    validatePassStructure(pass, this.transientPool !== undefined);
    if (this.passes.some((existing) => existing.name === pass.name)) {
      throw new EngineError('INVALID_ARGUMENT', `RenderGraph 中已存在名为 "${pass.name}" 的 Pass`, {
        hint: 'Pass 名必须唯一',
      });
    }
    this.passes.push(pass);
    return this;
  }

  /**
   * 按当前设备能力编译执行计划：跳过 disabled Pass、选择降级实现、拓扑排序。
   * 纯计划语义，不改设备状态，供工具与调试读取；不产生事件，不 acquire / 修改池统计。
   *
   * 对计划实际执行的 Pass（selected）校验 target / inputs 的归属与存活：
   * 已销毁、其他设备创建或伪造的 concrete RenderTarget 报 `NOT_FOUND`（与设备
   * `beginPass` 一致）；transient spec 只校验形状与池配置，不在计划阶段 acquire。
   * 配置了 transientPool 但其绑定设备与 `device` 不一致时报 `INVALID_ARGUMENT`。
   * 被 disabled 跳过的 Pass 与未选中的 fallback 不参与校验。
   */
  compile(device: GraphicsDevice): RenderGraphPlan {
    const pool = this.transientPool;
    if (pool !== undefined && pool.device !== device) {
      throw new EngineError(
        'INVALID_ARGUMENT',
        `TransientTargetPool 绑定的设备（backend=${pool.device.backend}）与 RenderGraph 计划设备（backend=${device.backend}）不一致`,
        {
          details: { poolBackend: pool.device.backend, deviceBackend: device.backend },
          hint: '使用同一 GraphicsDevice 创建 TransientTargetPool 并以 transientPool 传入 RenderGraph；compile / execute 也必须使用该设备',
        },
      );
    }

    const nodes: PlanNode[] = [];
    const skipped: string[] = [];
    const degradations: GraphicsDegradedEvent[] = [];

    for (const [index, pass] of this.passes.entries()) {
      if (pass.enabled === false) {
        skipped.push(pass.name);
        continue;
      }

      const primaryRequires = readRequirements(pass, `Pass "${pass.name}"`);
      const requiredFeatureLevel = pass.minFeatureLevel ?? 0;
      const primaryMissing = collectMissingRequirements(pass, primaryRequires, device);

      let selected = pass;
      let selectedMissing = primaryMissing;
      const seenPasses = new Set<RenderPass>([pass]);
      const seenNames = new Set<string>([pass.name]);
      while (selectedMissing.length > 0) {
        const fallback = selected.fallback;
        if (fallback === undefined) {
          // addPass 已做结构校验，这里是防御性兜底（例如外部运行时改了 pass 字段）。
          throw new EngineError(
            'INVALID_ARGUMENT',
            `Pass "${pass.name}" 的降级实现 "${selected.name}" 不满足当前设备` +
              `（device.featureLevel=${device.featureLevel}），且没有 fallback`,
            { hint: '为 Pass 提供更弱的 fallback，链最终落到无条件 Pass' },
          );
        }
        if (seenPasses.has(fallback) || seenNames.has(fallback.name)) {
          throw new EngineError(
            'INVALID_ARGUMENT',
            `Pass "${pass.name}" 的降级链存在循环：${fallback.name}`,
            { hint: 'fallback 链必须严格变弱，不能回环' },
          );
        }
        seenPasses.add(fallback);
        seenNames.add(fallback.name);
        selected = fallback;
        const selectedRequires = readRequirements(selected, `Pass "${selected.name}"`);
        selectedMissing = collectMissingRequirements(selected, selectedRequires, device);
      }

      if (selected.enabled === false) {
        skipped.push(pass.name);
        continue;
      }

      // 只校验实际计划执行的 Pass（已跳过 disabled、已选择 fallback）：
      // concrete 的失效 / 跨设备 / 伪造在执行前即报 NOT_FOUND；
      // transient spec 只校验形状与池配置（不在 compile 阶段 acquire）。
      for (const target of targetList(selected.target)) {
        if (isTransientTargetSpec(target)) {
          assertTransientPoolConfigured(
            pool !== undefined,
            `Pass "${selected.name}" 的 target`,
          );
          resolveTransientDescriptor(target, `Pass "${selected.name}" 的 target`);
        } else {
          assertTargetUsable(device, target, selected.name, 'target');
        }
      }
      for (const input of selected.inputs) {
        if (isTransientTargetSpec(input)) {
          assertTransientPoolConfigured(
            pool !== undefined,
            `Pass "${selected.name}" 的 input`,
          );
          resolveTransientDescriptor(input, `Pass "${selected.name}" 的 input`);
        } else {
          assertTargetUsable(device, input, selected.name, 'input');
        }
      }

      const degraded = selected !== pass;
      if (degraded) {
        degradations.push({
          pass: pass.name,
          feature: pass.feature ?? pass.name,
          requiredFeatureLevel,
          availableFeatureLevel: device.featureLevel,
          backend: device.backend,
          fallbackPass: selected.name,
          missingCapabilities: primaryMissing,
        });
      }

      nodes.push({ index, name: pass.name, pass: selected, degraded });
    }

    const ordered = orderNodes(nodes);
    return {
      passes: ordered.map((node) => ({
        name: node.name,
        pass: node.pass,
        degraded: node.degraded,
      })),
      skipped,
      degradations,
    };
  }

  /**
   * 执行一帧：编译计划 → 上报降级 →（临时目标）acquire → beginFrame → 逐 Pass →
   * submit → present →（临时目标）release / endFrame。
   * 降级事件按相同签名去重（同一次签名只上报一次，避免每帧刷事件）。
   *
   * 失败路径（ADR-0017 / ADR-0021）：
   * - compile 先于任何帧开始校验 concrete target / inputs 归属与存活；
   * - 临时目标在 `device.beginFrame()` 之前通过池 acquire；若池阶段失败，不开启
   *   设备帧，仍按已 acquire 目标逆序 release（若池帧已开）并 endFrame；
   * - 设备帧开始后 Pass / beginPass 抛错时 finally 结束当前 Pass，catch 里不 submit
   *   半帧，而是 `device.abortFrame(encoder)` 丢弃未提交帧，然后继续抛出原错误；
   *   已提交后的失败（例如 present 失败）不 abort，按原错误传播；
   * - 无论设备帧成功或失败，设备帧结束后都 release 本帧所有临时目标并 endFrame；
   *   若已有原始帧错误，池收尾错误不得覆盖原始错误；否则池收尾错误照常抛出。
   *
   * 事件总线：显式传入 `options.events` 时只发到该总线；否则发到
   * `device.events`。`RenderGraph` 本身不持有默认丢弃总线。
   */
  execute(device: GraphicsDevice): RenderGraphReport {
    const plan = this.compile(device);
    if (plan.passes.length === 0) {
      return { executed: [], skipped: plan.skipped, degradations: plan.degradations };
    }

    this.emitDegradations(this.events ?? device.events, plan.degradations);

    const usesTransient = plan.passes.some((planned) => passUsesTransientSpec(planned.pass));
    const pool = usesTransient ? this.transientPool : undefined;
    if (usesTransient && pool === undefined) {
      // addPass / compile 已拦截；防御运行时变更配置后的兜底。
      throw new EngineError(
        'INVALID_ARGUMENT',
        'RenderGraph 的选中 Pass 使用了 TransientTargetSpec，但未配置 transientPool',
        {
          hint: '在 new RenderGraph({ transientPool: pool }) 中传入与执行设备匹配的 TransientTargetPool',
        },
      );
    }

    const acquired: RenderTarget[] = [];
    const targetsByKey = new Map<string, RenderTarget>();
    let views: readonly ResolvedPlannedPass[];

    if (pool !== undefined) {
      let poolFrameOpen = false;
      try {
        pool.beginFrame();
        poolFrameOpen = true;
        for (const planned of plan.passes) {
          for (const target of targetList(planned.pass.target)) {
            acquireTransientRef(
              target,
              `Pass "${planned.pass.name}" 的 target`,
              pool,
              targetsByKey,
              acquired,
            );
          }
          for (const input of planned.pass.inputs) {
            acquireTransientRef(
              input,
              `Pass "${planned.pass.name}" 的 input`,
              pool,
              targetsByKey,
              acquired,
            );
          }
        }
        views = plan.passes.map((planned) => resolvePlannedPass(planned, targetsByKey));
      } catch (error) {
        if (poolFrameOpen) {
          try {
            this.releaseAcquiredTargets(pool, acquired);
          } catch {
            // 池阶段原始错误优先；收尾错误不覆盖（ADR-0021 §4）。
          }
        }
        throw error;
      }
    } else {
      views = plan.passes.map((planned) => resolvePlannedPass(planned, targetsByKey));
    }

    let hasFrameError = false;
    let frameError: unknown;
    try {
      const encoder = device.beginFrame();
      let submitted = false;
      try {
        for (const view of views) {
          const pass = view.pass;
          const passDesc: PassDesc = {
            label: pass.name,
            targets: view.targets.map((target) => target.id),
            ...(pass.clearColor === undefined ? {} : { clearColor: pass.clearColor }),
            ...(pass.clearDepth === undefined ? {} : { clearDepth: pass.clearDepth }),
            ...(pass.clearStencil === undefined ? {} : { clearStencil: pass.clearStencil }),
          };
          const passEncoder = encoder.beginPass(passDesc);
          let passFailed = false;
          try {
            pass.execute({
              device,
              frameEncoder: encoder,
              passEncoder,
              name: pass.name,
              target: view.target,
              inputs: view.inputs,
            });
          } catch (error) {
            passFailed = true;
            throw error;
          } finally {
            try {
              encoder.endPass();
            } catch (endPassError) {
              // Pass 执行已抛错时必须保留原始错误（ADR-0017：收尾后继续抛出原错误）；
              // 只有 Pass 本身成功时，endPass 的错误才成为本帧错误。
              if (!passFailed) throw endPassError;
            }
          }
        }
        device.submit(encoder);
        submitted = true;
        device.present();
      } catch (error) {
        if (!submitted) {
          // 失败帧不 submit（ADR-0017）：丢弃未提交帧，避免半帧进入呈现路径。
          try {
            device.abortFrame(encoder);
          } catch {
            // 原始错误优先；abort 失败只可能是设备本身已不处于可 abort 状态。
          }
        }
        throw error;
      }
    } catch (error) {
      hasFrameError = true;
      frameError = error;
    } finally {
      if (pool !== undefined) {
        if (hasFrameError) {
          try {
            this.releaseAcquiredTargets(pool, acquired);
          } catch {
            // 已有原始帧错误：池收尾错误不得覆盖（ADR-0017 / ADR-0021 §4）。
          }
        } else {
          // 帧阶段无原始错误：池收尾失败照常抛出（设备帧已 present）。
          this.releaseAcquiredTargets(pool, acquired);
        }
      }
    }

    if (hasFrameError) throw frameError;

    return {
      executed: plan.passes.map((planned) => planned.name),
      skipped: plan.skipped,
      degradations: plan.degradations,
    };
  }

  /**
   * 归还本帧 acquire 的全部临时目标并结束池帧。
   *
   * 按 acquire 逆序 release 保证确定性；即使某个 release 失败也继续尝试其余目标与
   * endFrame，最后抛出第一个收尾错误（调用方可在已有原始错误时忽略）。
   */
  private releaseAcquiredTargets(
    pool: TransientTargetPool,
    acquired: readonly RenderTarget[],
  ): void {
    let hasError = false;
    let firstError: unknown;
    for (let i = acquired.length - 1; i >= 0; i -= 1) {
      try {
        pool.release(acquired[i]!);
      } catch (error) {
        if (!hasError) {
          hasError = true;
          firstError = error;
        }
      }
    }
    try {
      pool.endFrame();
    } catch (error) {
      if (!hasError) {
        hasError = true;
        firstError = error;
      }
    }
    if (hasError) throw firstError;
  }

  private emitDegradations(
    bus: EventBus<GraphicsEvents>,
    degradations: readonly GraphicsDegradedEvent[],
  ): void {
    for (const event of degradations) {
      const key = [
        event.backend,
        event.pass,
        event.feature,
        event.requiredFeatureLevel,
        event.availableFeatureLevel,
        event.fallbackPass,
        JSON.stringify(event.missingCapabilities),
      ].join('|');
      if (this.reportedDegradations.has(key)) continue;
      this.reportedDegradations.add(key);
      bus.emit('GRAPHICS_FEATURE_DEGRADED', event);
    }
  }
}
