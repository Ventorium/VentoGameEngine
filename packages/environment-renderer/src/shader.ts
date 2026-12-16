/**
 * 环境着色器描述 helper（后端无关，纯数据，不读文件系统）。
 *
 * 与 `renderer-2d` 的 `SpriteBatchShader` 同构：
 * - GLSL ES 3.00 变体来自构建期 naga 生成物（`*.meta.json` + `*.glsl`），
 *   通过 `environmentShaderFromGenerated(meta, files)` 组装；
 * - WGSL 变体通过 `environmentShaderFromWgsl(code, options?)` 引用调用方传入的
 *   WGSL 源码（同一模块按入口点创建 vertex / fragment 两个 stage 句柄），
 *   不在本包嵌入 WGSL 字面量、不做运行时转译。
 *
 * 本模块只依赖 `@ventogame/core` 与 `@ventogame/graphics` 的纯类型 / loader。
 */

import {
  loadNagaShaderMeta,
  type LoadedNagaShaderStage,
  type ShaderBindingMeta,
  type ShaderLanguage,
} from '@ventogame/graphics';

import { assertBindingsShape, assertNonEmptyString, invalidArgument, isRecord } from './validation';

/** 环境 pass（Sky / Weather）着色器描述：vertex / fragment 代码、入口点、语言与逐阶段 binding meta。 */
export interface EnvironmentShader {
  readonly language: ShaderLanguage;
  readonly vertexCode: string;
  readonly fragmentCode: string;
  /** 构建期 GLSL binding meta；GLSL 变体必填，WGSL 可省略。 */
  readonly vertexBindings?: ShaderBindingMeta;
  readonly fragmentBindings?: ShaderBindingMeta;
  readonly vertexEntryPoint: string;
  readonly fragmentEntryPoint: string;
}

/** `environmentShaderFromWgsl` 的可选入口点覆盖。 */
export interface EnvironmentWgslShaderOptions {
  /** vertex 入口点；缺省 `'vs_main'`（与 `assets/shaders/environment-*.wgsl` 一致）。 */
  readonly vertexEntryPoint?: string;
  /** fragment 入口点；缺省 `'fs_main'`（与 `assets/shaders/environment-*.wgsl` 一致）。 */
  readonly fragmentEntryPoint?: string;
}

const GENERATED_HINT =
  '重新运行 bun run build:engine-shaders，并把 environment-sky / environment-weather 的 *.meta.json 与所有 stage.file GLSL 文本传入';
const FILES_HINT =
  '传入以生成文件名（例如 environment-sky.vertex.变体.glsl，以 meta 的 stage.file 为准）为键的字符串映射，内容来自构建产物';
const WGSL_HINT =
  '传入 assets/shaders/environment-sky.wgsl 或 environment-weather.wgsl 的 WGSL 文本；入口点缺省 vs_main / fs_main';

/**
 * 从构建期 naga 生成物构造 `EnvironmentShader`（不读文件系统）：
 *
 * @param meta `*.meta.json` 的 `JSON.parse` 结果（`unknown`，由 `loadNagaShaderMeta` 严格校验）。
 * @param files 按 meta 的 `stage.file` 提供 GLSL 文本，例如
 *              `{ 'environment-sky.vertex.*.glsl': '...', ... }`。
 * @returns `language: 'glsl-es-300'`，带逐阶段 bindings 与入口点。
 * @throws EngineError('INVALID_ARGUMENT') meta / files 非法、阶段数不为 1+1 或 stage 文件缺失。
 */
export function environmentShaderFromGenerated(
  meta: unknown,
  files: Readonly<Record<string, string>>,
): EnvironmentShader {
  if (!isRecord(files)) {
    invalidArgument('files 必须是以生成文件名为键的字符串映射', FILES_HINT);
  }

  const stages = loadNagaShaderMeta(meta);
  const vertexStages = stages.filter((stage) => stage.stage === 'vertex');
  const fragmentStages = stages.filter((stage) => stage.stage === 'fragment');

  if (vertexStages.length !== 1) {
    invalidArgument(
      `Naga meta 必须恰好包含 1 个 vertex 阶段入口，实际 ${vertexStages.length} 个`,
      GENERATED_HINT,
    );
  }
  if (fragmentStages.length !== 1) {
    invalidArgument(
      `Naga meta 必须恰好包含 1 个 fragment 阶段入口，实际 ${fragmentStages.length} 个`,
      GENERATED_HINT,
    );
  }
  const vertexStage = vertexStages[0]!;
  const fragmentStage = fragmentStages[0]!;

  const readCode = (stage: LoadedNagaShaderStage, stageName: string): string => {
    const code = files[stage.file];
    if (typeof code !== 'string' || code.trim().length === 0) {
      invalidArgument(
        `生成物文件 ${JSON.stringify(stage.file)} 缺失或为空（${stageName} 阶段）`,
        FILES_HINT,
      );
    }
    return code;
  };

  return {
    language: 'glsl-es-300',
    vertexCode: readCode(vertexStage, 'vertex'),
    fragmentCode: readCode(fragmentStage, 'fragment'),
    vertexBindings: vertexStage.bindings,
    fragmentBindings: fragmentStage.bindings,
    vertexEntryPoint: vertexStage.entryPoint,
    fragmentEntryPoint: fragmentStage.entryPoint,
  };
}

/**
 * 从 WGSL 源码构造 `EnvironmentShader`（不读文件系统、不嵌入 WGSL 字面量、不做运行时转译）：
 *
 * - `language: 'wgsl'`；`vertexCode` / `fragmentCode` 直接引用同一份传入的 `code`；
 * - 入口点缺省 `'vs_main'` / `'fs_main'`，可分别覆盖（必须是非空字符串，否则
 *   `INVALID_ARGUMENT`）；
 * - 不携带 binding meta（WGSL 路径由 WGSL 源码的 `@group` / `@binding` 决定，绑定布局由
 *   `EnvironmentPassRenderer` 声明）。
 *
 * `code` 为空 / 非字符串，或 `options` 不是对象 / 入口点不是非空字符串时抛
 * `EngineError('INVALID_ARGUMENT')` 并带 hint。
 */
export function environmentShaderFromWgsl(
  code: string,
  options?: EnvironmentWgslShaderOptions,
): EnvironmentShader {
  if (typeof code !== 'string' || code.trim().length === 0) {
    invalidArgument('code 必须是非空 WGSL 字符串', WGSL_HINT);
  }
  let optionsRecord: Readonly<Record<string, unknown>> | undefined;
  if (options !== undefined) {
    if (!isRecord(options)) {
      invalidArgument(
        'environmentShaderFromWgsl 的 options 必须是对象',
        '传入 { vertexEntryPoint?, fragmentEntryPoint? } 或省略 options',
      );
    }
    optionsRecord = options as unknown as Readonly<Record<string, unknown>>;
  }

  const rawVertexEntry = optionsRecord?.['vertexEntryPoint'];
  const rawFragmentEntry = optionsRecord?.['fragmentEntryPoint'];
  const vertexEntryPoint =
    rawVertexEntry === undefined
      ? 'vs_main'
      : assertNonEmptyString(rawVertexEntry, 'options.vertexEntryPoint', WGSL_HINT);
  const fragmentEntryPoint =
    rawFragmentEntry === undefined
      ? 'fs_main'
      : assertNonEmptyString(rawFragmentEntry, 'options.fragmentEntryPoint', WGSL_HINT);

  return {
    language: 'wgsl',
    vertexCode: code,
    fragmentCode: code,
    vertexEntryPoint,
    fragmentEntryPoint,
  };
}

/**
 * 校验并规范化调用方传入的 `EnvironmentShader`（供 Pass 渲染器构造使用）。
 *
 * 不限制 `language` 的具体取值（只要求非空字符串），未知语言由设备按 `caps.shaderLanguage`
 * 报错；GLSL 缺失 bindings 也由设备 `createShader` 校验并报 `INVALID_ARGUMENT`。
 */
export function normalizeEnvironmentShader(shader: unknown): EnvironmentShader {
  const hint =
    '传入 environmentShaderFromGenerated(meta, files) 或 environmentShaderFromWgsl(code, options) 的结果';
  if (!isRecord(shader)) {
    invalidArgument('options.shader 必须是 EnvironmentShader 对象', hint);
  }
  const language = assertNonEmptyString(shader['language'], 'shader.language', hint);
  const vertexCode = assertNonEmptyString(shader['vertexCode'], 'shader.vertexCode', hint);
  const fragmentCode = assertNonEmptyString(shader['fragmentCode'], 'shader.fragmentCode', hint);
  const vertexEntryPoint = assertNonEmptyString(
    shader['vertexEntryPoint'],
    'shader.vertexEntryPoint',
    hint,
  );
  const fragmentEntryPoint = assertNonEmptyString(
    shader['fragmentEntryPoint'],
    'shader.fragmentEntryPoint',
    hint,
  );
  const rawVertexBindings = shader['vertexBindings'];
  const rawFragmentBindings = shader['fragmentBindings'];
  const vertexBindings =
    rawVertexBindings === undefined
      ? undefined
      : assertBindingsShape(rawVertexBindings, 'shader.vertexBindings', hint);
  const fragmentBindings =
    rawFragmentBindings === undefined
      ? undefined
      : assertBindingsShape(rawFragmentBindings, 'shader.fragmentBindings', hint);

  return {
    language: language as ShaderLanguage,
    vertexCode,
    fragmentCode,
    vertexEntryPoint,
    fragmentEntryPoint,
    ...(vertexBindings === undefined ? {} : { vertexBindings }),
    ...(fragmentBindings === undefined ? {} : { fragmentBindings }),
  };
}
