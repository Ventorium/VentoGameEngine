/**
 * 校验项清单（`docs/architecture/09-project-structure.md` §10）。
 *
 * **每个检查项都必须在这里登记**，并且只有两种状态：
 * - `implemented`：本切片实现了，失败时产出结构化 issue；
 * - `skipped`：**显式不检查**，必须在结果里以 `skipped: [{ check, reason }]` 出现，
 *   绝不静默通过 —— AI 需要知道「这一项没有被验证」。
 *
 * 条件跳过（例如没有注入组件 catalog 时跳过组件相关检查）不在本表里，
 * 由 `validateProject` 在运行时追加 `skipped` 条目，原因同样是显式的。
 */

/** 检查项 id（稳定标识，供 CLI / MCP / AI 按项过滤与解释）。 */
export type CheckId =
  | 'directory-structure'
  | 'json-schema'
  | 'json-canonical'
  | 'uid-consistency'
  | 'reference-integrity'
  | 'asset-existence'
  | 'script-platform-api'
  | 'component-definition'
  | 'component-instance'
  | 'scene-semantics'
  | 'bundle-budget'
  | 'shader-wgsl-lint'
  | 'min-feature-level'
  | 'services-availability'
  | 'services-schema'
  | 'ad-placement-refs';

export type CheckStatus = 'implemented' | 'skipped';

/** 该项产出的最高级别（`mixed` = 既有错误也有警告）。 */
export type CheckLevel = 'error' | 'warning' | 'mixed';

export interface CheckDescriptor {
  readonly id: CheckId;
  readonly title: string;
  readonly status: CheckStatus;
  readonly level: CheckLevel;
  /** 对应 09-project-structure.md §10 表格里的行。 */
  readonly spec: string;
  /** `skipped` 时必填：为什么没有检查。 */
  readonly reason?: string;
}

/** 全部检查项（顺序 = 09 §10 表格顺序 + 本切片补充的引用拆分）。 */
export const CHECKS: readonly CheckDescriptor[] = [
  {
    id: 'directory-structure',
    title: '目录结构符合约定',
    status: 'implemented',
    level: 'mixed',
    spec: '约定目录缺失 → 错误；未知顶层目录 → 警告',
  },
  {
    id: 'json-schema',
    title: '所有 JSON 符合 Schema（含 version 迁移检查）',
    status: 'implemented',
    level: 'error',
    spec: '错误',
  },
  {
    id: 'json-canonical',
    title: 'JSON 规范化（可由 `vento fmt` 修复）',
    status: 'implemented',
    level: 'error',
    spec: '错误',
  },
  {
    id: 'uid-consistency',
    title: 'UID 表与磁盘文件双向一致（孤儿 / 冲突）',
    status: 'implemented',
    level: 'mixed',
    spec: '错误',
  },
  {
    id: 'reference-integrity',
    title: '所有 UID + path 引用已登记且 path 与 UID 表一致',
    status: 'implemented',
    level: 'error',
    spec: '错误',
  },
  {
    id: 'asset-existence',
    title: '被引用的文件在磁盘上存在（场景 → 资源 / 导入产物 / 脚本）',
    status: 'implemented',
    level: 'mixed',
    spec: '错误',
  },
  {
    id: 'script-platform-api',
    title: '脚本无平台专有 API / 动态代码 / CommonJS / 直接读写项目文件',
    status: 'implemented',
    level: 'mixed',
    spec: '错误',
  },
  {
    id: 'component-definition',
    title: '组件 schema 与实现一致（defaults / 序列化往返）',
    status: 'implemented',
    level: 'error',
    spec: '错误',
  },
  {
    id: 'component-instance',
    title: '场景里的组件实例符合组件 schema（未注册类型 → COMPONENT_NOT_FOUND）',
    status: 'implemented',
    level: 'error',
    spec: '错误',
  },
  {
    id: 'scene-semantics',
    title: '场景语义：实体 id 唯一、parent 存在且无环、场景 id 项目内唯一、entry 场景存在',
    status: 'implemented',
    level: 'error',
    spec: '错误',
  },
  {
    id: 'bundle-budget',
    title: 'Bundle 体积与预算',
    status: 'implemented',
    level: 'warning',
    spec: '警告 / 超预算错误（本切片只产出警告）',
  },
  {
    id: 'shader-wgsl-lint',
    title: '着色器通过 WGSL linter（ADR-0008）',
    status: 'skipped',
    level: 'error',
    spec: '错误',
    reason: 'WGSL linter 已在 tools/shaders/lint-wgsl.ts（构建期工具）落地；尚未接入 Project Validator（接线排后续切片），未做任何验证',
  },
  {
    id: 'min-feature-level',
    title: '声明的 minFeatureLevel 在目标平台可达',
    status: 'skipped',
    level: 'error',
    spec: '错误（按平台）',
    reason: '需要 P1 的 Capability 数据（当前没有任何平台能力表），无法判定可达性',
  },
  {
    id: 'services-availability',
    title: '声明的 services 在目标平台可用',
    status: 'skipped',
    level: 'error',
    spec: '错误（按平台）',
    reason:
      '目前没有可用的 Platform + Channel Capability 表（P4 仅落地 Mock 渠道适配器，真实渠道与平台能力表待后续切片），无法判定 services 在目标平台可用',
  },
  {
    id: 'services-schema',
    title: 'services/*.json 符合 Schema（services/ads.json 已接入 ads.schema.json）',
    status: 'implemented',
    level: 'error',
    spec: '错误（ads.json 走 specs/ads.schema.json + 跨字段规则；其余服务配置尚无 Schema → 条件跳过）',
  },
  {
    id: 'ad-placement-refs',
    title: '广告点位引用完整',
    status: 'skipped',
    level: 'error',
    spec: '错误',
    reason:
      '广告点位声明已由 services-schema 校验（specs/ads.schema.json + 跨字段规则）；业务脚本对点位 ID 的引用扫描尚未实现（需脚本静态分析接入），未校验业务代码是否只引用已声明点位',
  },
];

/** 本切片**无条件**跳过的检查项（无论项目内容如何都会出现在 `skipped` 里）。 */
export const ALWAYS_SKIPPED_CHECKS: readonly CheckDescriptor[] = CHECKS.filter(
  (descriptor) => descriptor.status === 'skipped',
);

/** 按 id 取检查项描述；未知 id 返回 `undefined`。 */
export function describeCheck(id: CheckId): CheckDescriptor | undefined {
  return CHECKS.find((descriptor) => descriptor.id === id);
}
