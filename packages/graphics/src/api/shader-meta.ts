/**
 * 构建期 naga meta JSON → 运行期 `ShaderBindingMeta` 的纯数据加载 / 归一化层（ADR-0016）。
 *
 * 输入是 `tools/shader-compiler` 生成的 `*.webgl2.meta.json` **解析后的对象**；
 * 输出按 stage 拆分的 `LoadedNagaShaderStage[]`，其中 `bindings` 可直接传给
 * `ShaderDesc.bindings`。本模块不读文件、不联网、不依赖 DOM，也不做任何
 * 运行时转译或从 GLSL 反推绑定（ADR-0008 / ADR-0016）。
 *
 * 归一化规则（与 naga 31.0.1 的实际输出对齐；见 `tools/shader-compiler/src/lib.rs`）：
 * - 只接受 `schemaVersion === 1`、`language === 'glsl-es-300'`、`glslVersion === 300`；
 * - `stages` 必须是非空数组；每项必须有 `stage` / `entryPoint` / `file` /
 *   `uniformBlocks` / `textures`，未知字段一律拒绝；
 * - `name` 为空字符串或缺失时**省略**（不保留空字符串，`ShaderBindingLocation.name?` 才有意义）；
 * - `sampler: null`（或缺失）时**省略** `sampler` 字段，而不是传 `null`；
 * - `glslName` / `entryPoint` / `file` 必须是非空字符串；group / binding 必须是非负整数；
 * - `kind` 接受 `ShaderTextureBindingKind` 的全部四种值（`sampled-texture` /
 *   `storage-texture` / `depth-texture` / `external-texture`），未知 kind 拒绝；
 *   loader 只做格式加载，不按后端或当前 L0 profile 拒绝 kind——设备 / pipeline
 *   必须按 Capability 门控（depth 采样 L1、storage 非 WebGL2 L0、external 非 L0）；
 * - 同一 stage 内绑定位置、glslName 不能重复；同一 meta 内 `stage+entryPoint`、
 *   `entryPoint`、`file` 不能重复。多个入口同一 stage 是合法的（构建工具按
 *   `stage` 分组排序并生成不同文件名），loader 保留全部条目。
 * - 共享 sampler 合法：同一 sampler 的 (group, binding) 可被多个 texture 条目引用；
 *   但 sampler 位置不能与 uniform block / texture 位置冲突。
 *
 * 所有校验失败都抛 `EngineError('INVALID_ARGUMENT')`，消息带字段路径与原因。
 */

import { EngineError } from '@ventogame/core';

import type { ShaderStage } from './bindings';
import type {
  ShaderBindingLocation,
  ShaderBindingMeta,
  ShaderTextureBinding,
  ShaderTextureBindingKind,
  ShaderUniformBlockBinding,
} from './resources';

/** naga meta 顶层允许出现的字段。`generator` 由当前 Rust 工具实际输出，属可选溯源字段。 */
const ROOT_FIELDS = [
  'schemaVersion',
  'generator',
  'nagaVersion',
  'source',
  'language',
  'glslVersion',
  'stages',
] as const;
const STAGE_FIELDS = ['stage', 'entryPoint', 'file', 'uniformBlocks', 'textures'] as const;
const UNIFORM_BLOCK_FIELDS = ['group', 'binding', 'name', 'glslName'] as const;
const TEXTURE_FIELDS = ['kind', 'glslName', 'texture', 'sampler'] as const;
const BINDING_LOCATION_FIELDS = ['group', 'binding', 'name'] as const;

const SHADER_STAGES: readonly ShaderStage[] = ['vertex', 'fragment', 'compute'];
/**
 * 与 `ShaderTextureBindingKind` 保持一致：naga 的四种 ImageClass 输出全部接受。
 * 这里只做格式校验，不做能力门控（设备 / pipeline 负责按 Capability 拒绝不可用的 kind）。
 */
const SHADER_TEXTURE_BINDING_KINDS: readonly ShaderTextureBindingKind[] = [
  'sampled-texture',
  'storage-texture',
  'depth-texture',
  'external-texture',
];

const ROOT_PATH = 'NagaShaderMeta';

const ROOT_HINT =
  '传入 tools/shader-compiler 输出的 *.webgl2.meta.json 的 JSON.parse 结果；顶层字段应与构建工具一致，升级 naga 工具后新增字段需同步更新 loader';
const STAGE_HINT =
  'stages 每项形如 { stage, entryPoint, file, uniformBlocks, textures }；stage 只接受 vertex / fragment / compute';
const UNIFORM_BLOCK_HINT =
  'uniformBlocks 每项形如 { group, binding, name?, glslName }，名字必须来自构建期 naga meta';
const TEXTURE_HINT =
  'textures 每项形如 { kind, glslName, texture: { group, binding, name? }, sampler: { group, binding, name? } | null }';
const LOCATION_HINT = '绑定位置形如 { group, binding, name? }，对应 WGSL 的 @group / @binding';
const PROVENANCE_HINT =
  'generator / nagaVersion / source 是构建期溯源字段，必须是构建工具写入的非空字符串';

/** naga meta 的原始绑定位置。`name` 在原始输出中总是存在（可能是空字符串）；空值在加载时省略。 */
export interface NagaShaderBindingLocation {
  readonly group: number;
  readonly binding: number;
  readonly name?: string;
}

/** naga meta 中一个 WGSL uniform buffer → GLSL uniform block 的原始条目。 */
export interface NagaShaderMetaUniformBlock extends NagaShaderBindingLocation {
  readonly glslName: string;
}

/** naga meta 中一个 texture / sampler 的原始条目。`sampler` 为 `null` 时加载结果省略该字段。 */
export interface NagaShaderMetaTexture {
  readonly kind: ShaderTextureBindingKind;
  readonly glslName: string;
  readonly texture: NagaShaderBindingLocation;
  readonly sampler?: NagaShaderBindingLocation | null;
}

/** naga meta 中一个 stage 入口的原始条目。 */
export interface NagaShaderMetaStage {
  readonly stage: ShaderStage;
  readonly entryPoint: string;
  readonly file: string;
  readonly uniformBlocks: readonly NagaShaderMetaUniformBlock[];
  readonly textures: readonly NagaShaderMetaTexture[];
}

/** naga meta JSON 的对象结构（校验通过后可用作类型标注；loader 入参仍是 `unknown`）。 */
export interface NagaShaderMeta {
  readonly schemaVersion: 1;
  readonly generator?: string;
  readonly nagaVersion?: string;
  readonly source?: string;
  readonly language: 'glsl-es-300';
  readonly glslVersion: 300;
  readonly stages: readonly NagaShaderMetaStage[];
}

/** loader 拆出的单个 stage：可直接用于构造 `ShaderDesc`（`bindings` 字段）。 */
export interface LoadedNagaShaderStage {
  readonly stage: ShaderStage;
  readonly entryPoint: string;
  readonly file: string;
  readonly bindings: ShaderBindingMeta;
}

type UnknownRecord = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function describeType(value: unknown): string {
  if (value === null) {
    return 'null';
  }
  if (Array.isArray(value)) {
    return '数组';
  }
  return typeof value;
}

/** 错误消息里的值预览：字符串带引号，其余保持简短。 */
function preview(value: unknown): string {
  if (typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (value === null || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return describeType(value);
}

function fail(path: string, reason: string, hint: string): never {
  throw new EngineError('INVALID_ARGUMENT', `${path} ${reason}`, { hint });
}

function hasOwn(record: UnknownRecord, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function requireObject(value: unknown, path: string, hint: string): UnknownRecord {
  if (!isRecord(value)) {
    fail(path, `必须是对象，收到 ${describeType(value)}`, hint);
  }
  return value;
}

function requireField(record: UnknownRecord, key: string, path: string, hint: string): unknown {
  if (!hasOwn(record, key)) {
    fail(`${path}.${key}`, '缺失（必需字段）', hint);
  }
  return record[key];
}

function rejectUnknownFields(
  record: UnknownRecord,
  allowed: readonly string[],
  path: string,
  hint: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      fail(`${path}.${key}`, '是未知字段', hint);
    }
  }
}

function requireNonEmptyString(value: unknown, path: string, hint: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    fail(path, `必须是非空字符串，收到 ${preview(value)}`, hint);
  }
  return value;
}

function requireNonNegativeInteger(value: unknown, path: string, hint: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    fail(path, `必须是非负整数，收到 ${preview(value)}`, hint);
  }
  return value;
}

/** 读取已校验过字段名的 location 记录（group / binding / name?）。 */
function readLocation(record: UnknownRecord, path: string, hint: string): ShaderBindingLocation {
  const group = requireNonNegativeInteger(
    requireField(record, 'group', path, hint),
    `${path}.group`,
    hint,
  );
  const binding = requireNonNegativeInteger(
    requireField(record, 'binding', path, hint),
    `${path}.binding`,
    hint,
  );
  const rawName = record['name'];
  let name: string | undefined;
  if (rawName !== undefined) {
    if (typeof rawName !== 'string') {
      fail(`${path}.name`, `必须是字符串，收到 ${preview(rawName)}`, hint);
    }
    // 空字符串 / 纯空白 name 一律省略，避免 ShaderBindingLocation.name? 约定漂移。
    if (rawName.trim().length > 0) {
      name = rawName;
    }
  }
  return name === undefined ? { group, binding } : { group, binding, name };
}

function normalizeBindingLocation(
  value: unknown,
  path: string,
  hint: string,
): ShaderBindingLocation {
  const record = requireObject(value, path, hint);
  rejectUnknownFields(record, BINDING_LOCATION_FIELDS, path, hint);
  return readLocation(record, path, hint);
}

function normalizeUniformBlock(value: unknown, path: string): ShaderUniformBlockBinding {
  const record = requireObject(value, path, UNIFORM_BLOCK_HINT);
  rejectUnknownFields(record, UNIFORM_BLOCK_FIELDS, path, UNIFORM_BLOCK_HINT);
  const location = readLocation(record, path, UNIFORM_BLOCK_HINT);
  const glslName = requireNonEmptyString(
    requireField(record, 'glslName', path, UNIFORM_BLOCK_HINT),
    `${path}.glslName`,
    UNIFORM_BLOCK_HINT,
  );
  return { ...location, glslName };
}

function normalizeTexture(value: unknown, path: string): ShaderTextureBinding {
  const record = requireObject(value, path, TEXTURE_HINT);
  rejectUnknownFields(record, TEXTURE_FIELDS, path, TEXTURE_HINT);

  const kindValue = requireField(record, 'kind', path, TEXTURE_HINT);
  if (
    typeof kindValue !== 'string' ||
    !(SHADER_TEXTURE_BINDING_KINDS as readonly string[]).includes(kindValue)
  ) {
    fail(
      `${path}.kind`,
      `不是支持的纹理绑定类型：${preview(kindValue)}（可用：${SHADER_TEXTURE_BINDING_KINDS.join(' / ')}）`,
      'kind 必须符合 ShaderTextureBindingKind（sampled-texture / storage-texture / depth-texture / external-texture）；设备 / pipeline 按 Capability 门控，loader 不做能力判定',
    );
  }
  const kind = kindValue as ShaderTextureBindingKind;

  const glslName = requireNonEmptyString(
    requireField(record, 'glslName', path, TEXTURE_HINT),
    `${path}.glslName`,
    TEXTURE_HINT,
  );
  const texture = normalizeBindingLocation(
    requireField(record, 'texture', path, TEXTURE_HINT),
    `${path}.texture`,
    LOCATION_HINT,
  );

  // `sampler: null` 与缺失都归一化为「省略 sampler 字段」，不能把 null 传进 ShaderBindingMeta。
  const samplerValue = record['sampler'];
  let sampler: ShaderBindingLocation | undefined;
  if (samplerValue !== undefined && samplerValue !== null) {
    sampler = normalizeBindingLocation(samplerValue, `${path}.sampler`, LOCATION_HINT);
  }

  return sampler === undefined
    ? { kind, glslName, texture }
    : { kind, glslName, texture, sampler };
}

/**
 * 校验并归一化同一 stage 内的绑定映射，同时检测重复。
 *
 * - uniform block / texture 的 (group, binding) 在 stage 内唯一，且两类位置不能互相冲突；
 * - sampler 的 (group, binding) 可被多个 texture 共享（WGSL 允许一个 sampler 变量配多张纹理）；
 * - glslName 在整个 stage 内唯一。
 */
function normalizeStageBindings(
  uniformBlocks: readonly ShaderUniformBlockBinding[],
  textures: readonly ShaderTextureBinding[],
  path: string,
): ShaderBindingMeta {
  type LocationKind = 'uniformBlock' | 'texture' | 'sampler';
  const locations = new Map<string, { readonly path: string; readonly kind: LocationKind }>();
  const glslNames = new Map<string, string>();

  const registerGlslName = (glslName: string, itemPath: string): void => {
    const existing = glslNames.get(glslName);
    if (existing !== undefined) {
      fail(
        `${itemPath}.glslName`,
        `与 ${existing}.glslName 重复（${JSON.stringify(glslName)}）`,
        '同一 stage 内 naga 生成的 GLSL 名字必须唯一；重复通常意味着 meta 混入了多个编译单元',
      );
    }
    glslNames.set(glslName, itemPath);
  };

  const registerLocation = (
    location: ShaderBindingLocation,
    itemPath: string,
    kind: LocationKind,
  ): void => {
    const key = `${location.group}:${location.binding}`;
    const existing = locations.get(key);
    if (existing !== undefined && !(kind === 'sampler' && existing.kind === 'sampler')) {
      fail(
        itemPath,
        `的 (group, binding) = (${location.group}, ${location.binding}) 与 ${existing.path} 重复`,
        '同一 stage 内一个 (group, binding) 只能对应一个 WGSL 资源；共享 sampler 的多张纹理应复用同一个 sampler 位置',
      );
    }
    locations.set(key, { path: itemPath, kind });
  };

  for (const [index, block] of uniformBlocks.entries()) {
    const itemPath = `${path}.uniformBlocks[${index}]`;
    registerLocation(block, itemPath, 'uniformBlock');
    registerGlslName(block.glslName, itemPath);
  }

  for (const [index, texture] of textures.entries()) {
    const itemPath = `${path}.textures[${index}]`;
    registerLocation(texture.texture, `${itemPath}.texture`, 'texture');
    registerGlslName(texture.glslName, itemPath);
    if (texture.sampler !== undefined) {
      registerLocation(texture.sampler, `${itemPath}.sampler`, 'sampler');
    }
  }

  return { uniformBlocks, textures };
}

function normalizeStage(value: unknown, path: string): LoadedNagaShaderStage {
  const record = requireObject(value, path, STAGE_HINT);
  rejectUnknownFields(record, STAGE_FIELDS, path, STAGE_HINT);

  const stageValue = requireField(record, 'stage', path, STAGE_HINT);
  if (
    typeof stageValue !== 'string' ||
    !(SHADER_STAGES as readonly string[]).includes(stageValue)
  ) {
    fail(
      `${path}.stage`,
      `不是支持的 shader stage：${preview(stageValue)}（可用：${SHADER_STAGES.join(' / ')}）`,
      STAGE_HINT,
    );
  }
  const stage = stageValue as ShaderStage;

  const entryPoint = requireNonEmptyString(
    requireField(record, 'entryPoint', path, STAGE_HINT),
    `${path}.entryPoint`,
    'entryPoint 是构建期 naga meta 记录的 WGSL 入口点元数据，不能为空',
  );
  const file = requireNonEmptyString(
    requireField(record, 'file', path, STAGE_HINT),
    `${path}.file`,
    'file 是该 stage 的构建期 GLSL 产物文件名，不能为空',
  );

  const uniformBlocksValue = requireField(record, 'uniformBlocks', path, STAGE_HINT);
  if (!Array.isArray(uniformBlocksValue)) {
    fail(
      `${path}.uniformBlocks`,
      `必须是数组，收到 ${describeType(uniformBlocksValue)}`,
      '没有 uniform block 时传 []，不能省略字段或传 null',
    );
  }
  const texturesValue = requireField(record, 'textures', path, STAGE_HINT);
  if (!Array.isArray(texturesValue)) {
    fail(
      `${path}.textures`,
      `必须是数组，收到 ${describeType(texturesValue)}`,
      '没有纹理绑定时传 []，不能省略字段或传 null',
    );
  }

  const uniformBlocks = uniformBlocksValue.map((block, index) =>
    normalizeUniformBlock(block, `${path}.uniformBlocks[${index}]`),
  );
  const textures = texturesValue.map((texture, index) =>
    normalizeTexture(texture, `${path}.textures[${index}]`),
  );

  return {
    stage,
    entryPoint,
    file,
    bindings: normalizeStageBindings(uniformBlocks, textures, path),
  };
}

/** 校验多个 stage 之间的身份唯一性：stage+entryPoint、entryPoint 与 file 均不可重复。 */
function assertStageIdentityUniqueness(stages: readonly LoadedNagaShaderStage[]): void {
  const stageEntryPoints = new Map<string, string>();
  const entryPoints = new Map<string, string>();
  const files = new Map<string, string>();

  for (const [index, loaded] of stages.entries()) {
    const path = `${ROOT_PATH}.stages[${index}]`;

    const stageEntryPoint = `${loaded.stage}\u0000${loaded.entryPoint}`;
    const existingStageEntryPoint = stageEntryPoints.get(stageEntryPoint);
    if (existingStageEntryPoint !== undefined) {
      fail(
        path,
        `的 stage+entryPoint 组合与 ${existingStageEntryPoint} 重复（${loaded.stage}:${loaded.entryPoint}）`,
        '同一阶段可以有多个入口点，但 stage+entryPoint 必须唯一；请检查构建工具是否重复输出',
      );
    }
    stageEntryPoints.set(stageEntryPoint, path);

    const existingEntryPoint = entryPoints.get(loaded.entryPoint);
    if (existingEntryPoint !== undefined) {
      fail(
        `${path}.entryPoint`,
        `与 ${existingEntryPoint}.entryPoint 重复（${JSON.stringify(loaded.entryPoint)}）`,
        'WGSL 模块内入口点名称必须唯一；重复说明 meta 不是一次编译的结果或被错误拼接',
      );
    }
    entryPoints.set(loaded.entryPoint, path);

    const existingFile = files.get(loaded.file);
    if (existingFile !== undefined) {
      fail(
        `${path}.file`,
        `与 ${existingFile}.file 重复（${JSON.stringify(loaded.file)}）`,
        '同一 meta 内每个 stage 变体必须有独立产物文件名，否则会互相覆盖',
      );
    }
    files.set(loaded.file, path);
  }
}

/**
 * 加载并归一化 naga meta（不读文件）。
 *
 * @param input 已解析的 meta JSON（`unknown` 会做运行时校验；不接受 JSON 字符串）。
 * @returns 按 meta 中 `stages[]` 顺序返回的 stage 列表；每个 stage 的 `bindings` 均满足
 *          `ShaderBindingMeta` 结构，可直接传给 `NullGraphicsDevice.createShader`。
 * @throws EngineError('INVALID_ARGUMENT') 字段非法 / 缺失、未知字段、重复绑定等。
 */
export function loadNagaShaderMeta(input: unknown): readonly LoadedNagaShaderStage[] {
  const root = requireObject(input, ROOT_PATH, ROOT_HINT);
  rejectUnknownFields(root, ROOT_FIELDS, ROOT_PATH, ROOT_HINT);

  const schemaVersion = requireField(root, 'schemaVersion', ROOT_PATH, ROOT_HINT);
  if (schemaVersion !== 1) {
    fail(
      `${ROOT_PATH}.schemaVersion`,
      `必须为 1，收到 ${preview(schemaVersion)}`,
      '当前 loader 只支持 schemaVersion 1；升级构建工具后需要同步更新 loader',
    );
  }

  const language = requireField(root, 'language', ROOT_PATH, ROOT_HINT);
  if (language !== 'glsl-es-300') {
    fail(
      `${ROOT_PATH}.language`,
      `必须为 "glsl-es-300"，收到 ${preview(language)}`,
      'GLSL ES 3.00 是 WebGL2 变体的构建期语言（ADR-0008）；其它语言不在本 loader 范围内',
    );
  }

  const glslVersion = requireField(root, 'glslVersion', ROOT_PATH, ROOT_HINT);
  if (glslVersion !== 300) {
    fail(
      `${ROOT_PATH}.glslVersion`,
      `必须为 300，收到 ${preview(glslVersion)}`,
      'WebGL2 只接受 GLSL ES 3.00（300 es），不能使用 310 es',
    );
  }

  // 溯源字段可选；若存在则必须是构建工具写入的非空字符串。
  for (const key of ['generator', 'nagaVersion', 'source']) {
    const value = root[key];
    if (value !== undefined) {
      requireNonEmptyString(value, `${ROOT_PATH}.${key}`, PROVENANCE_HINT);
    }
  }

  const stagesValue = requireField(root, 'stages', ROOT_PATH, ROOT_HINT);
  if (!Array.isArray(stagesValue)) {
    fail(
      `${ROOT_PATH}.stages`,
      `必须是数组，收到 ${describeType(stagesValue)}`,
      STAGE_HINT,
    );
  }
  if (stagesValue.length === 0) {
    fail(
      `${ROOT_PATH}.stages`,
      '必须是非空数组',
      '一个可用的 GLSL 变体至少包含一个 stage 入口；请检查 WGSL 是否声明了 @vertex / @fragment',
    );
  }

  const stages = stagesValue.map((stageValue, index) =>
    normalizeStage(stageValue, `${ROOT_PATH}.stages[${index}]`),
  );
  assertStageIdentityUniqueness(stages);
  return stages;
}

/**
 * 按 `stage + entryPoint` 查找 stage（不匹配返回 `undefined`；meta 非法仍会抛错）。
 * 同一 stage 多入口时用这个函数精确选择。
 */
export function findNagaShaderStage(
  input: unknown,
  stage: ShaderStage,
  entryPoint: string,
): LoadedNagaShaderStage | undefined {
  return loadNagaShaderMeta(input).find(
    (loaded) => loaded.stage === stage && loaded.entryPoint === entryPoint,
  );
}

/**
 * 按 `stage + entryPoint` 取出某个 stage 的 `ShaderBindingMeta`。
 * 找不到时抛 `EngineError('INVALID_ARGUMENT')`，hint 列出可用的 stage:entryPoint。
 */
export function shaderBindingMetaFromNaga(
  input: unknown,
  stage: ShaderStage,
  entryPoint: string,
): ShaderBindingMeta {
  const stages = loadNagaShaderMeta(input);
  const loaded = stages.find(
    (candidate) => candidate.stage === stage && candidate.entryPoint === entryPoint,
  );
  if (loaded === undefined) {
    const available = stages.map((candidate) => `${candidate.stage}:${candidate.entryPoint}`).join(', ');
    fail(
      `${ROOT_PATH}.stages`,
      `中没有 stage=${JSON.stringify(stage)}、entryPoint=${JSON.stringify(entryPoint)} 的条目`,
      `可用条目：${available}；也可用 loadNagaShaderMeta 枚举后自行匹配`,
    );
  }
  return loaded.bindings;
}
