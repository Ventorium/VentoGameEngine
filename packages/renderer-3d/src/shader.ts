/**
 * `mesh-lit` 着色器描述 helper（后端无关，纯数据，不读文件系统、不嵌入 GLSL/WGSL 字面量）。
 *
 * 与 `renderer-2d` / `environment-renderer` 同构：
 * - GLSL ES 3.00 变体来自构建期 naga 生成物（`*.meta.json` + `*.glsl`），通过
 *   `meshLitShaderFromGenerated(meta, files)` 组装；
 * - WGSL 变体通过 `meshLitShaderFromWgsl(code, options?)` 引用调用方传入的 WGSL 源码
 *   （同一模块按入口点创建 vertex / fragment 两个 stage 句柄），不在本包嵌入 WGSL。
 *
 * 固定绑定约定（`assets/shaders/mesh-lit.wgsl`）：
 * - group 0 binding 0：`SceneGlobals` uniform buffer（128 字节）；
 * - group 1 binding 0：`ObjectUniforms` uniform buffer（160 字节）；
 * - 顶点输入 location 0/1/2：position / normal / uv；无纹理 / 采样器。
 */

import {
  loadNagaShaderMeta,
  type LoadedNagaShaderStage,
  type ShaderBindingMeta,
  type ShaderLanguage,
} from '@ventogame/graphics';

import { assertNonEmptyString, invalidArgument, isRecord } from './validation';

export const MESH_LIT_SHADER_NAME = 'mesh-lit';

export interface MeshLitShader {
  readonly language: ShaderLanguage;
  readonly vertexCode: string;
  readonly fragmentCode: string;
  /** 构建期 GLSL binding meta；GLSL 变体必填，WGSL 可省略。 */
  readonly vertexBindings?: ShaderBindingMeta;
  readonly fragmentBindings?: ShaderBindingMeta;
  readonly vertexEntryPoint: string;
  readonly fragmentEntryPoint: string;
}

export interface MeshLitWgslShaderOptions {
  /** vertex 入口点；缺省 `'vs_main'`（与 `assets/shaders/mesh-lit.wgsl` 一致）。 */
  readonly vertexEntryPoint?: string;
  /** fragment 入口点；缺省 `'fs_main'`（与 `assets/shaders/mesh-lit.wgsl` 一致）。 */
  readonly fragmentEntryPoint?: string;
}

const GENERATED_HINT =
  '重新运行 bun run build:engine-shaders，并把 mesh-lit 的 *.meta.json 与所有 stage.file GLSL 文本传入';
const FILES_HINT =
  '传入以 meta 的 stage.file（生成文件名）为键的字符串映射，内容来自构建产物';
const WGSL_HINT =
  '传入 assets/shaders/mesh-lit.wgsl 的 WGSL 文本；入口点缺省 vs_main / fs_main';
const SHADER_HINT =
  '传入 meshLitShaderFromGenerated(meta, files) 或 meshLitShaderFromWgsl(code, options) 的结果';
const BINDINGS_HINT =
  'mesh-lit 着色器必须含 group(0) binding(0) SceneGlobals 与 group(1) binding(0) ObjectUniforms 两个 uniform block，无纹理绑定';

function assertBindingsShape(value: unknown, what: string): ShaderBindingMeta {
  if (
    !isRecord(value) ||
    !Array.isArray(value['uniformBlocks']) ||
    !Array.isArray(value['textures'])
  ) {
    invalidArgument(`${what} 必须是 ShaderBindingMeta（{ uniformBlocks: [], textures: [] }）`, SHADER_HINT);
  }
  return value as unknown as ShaderBindingMeta;
}

function assertMeshLitBindings(bindings: ShaderBindingMeta, stageName: string): void {
  if (bindings.textures.length !== 0) {
    invalidArgument(
      `mesh-lit ${stageName} binding meta 不应包含纹理绑定（发现 ${bindings.textures.length} 条）`,
      BINDINGS_HINT,
    );
  }
  let hasScene = false;
  let hasObject = false;
  for (const block of bindings.uniformBlocks) {
    if (block.group === 0 && block.binding === 0) {
      hasScene = true;
    } else if (block.group === 1 && block.binding === 0) {
      hasObject = true;
    } else {
      invalidArgument(
        `mesh-lit ${stageName} binding meta 出现不支持的 uniform block 位置：group=${block.group}, binding=${block.binding}`,
        BINDINGS_HINT,
      );
    }
  }
  if (!hasScene || !hasObject) {
    invalidArgument(
      `mesh-lit ${stageName} binding meta 必须同时包含 group(0) binding(0) 与 group(1) binding(0)（当前 scene=${String(hasScene)}, object=${String(hasObject)}）`,
      BINDINGS_HINT,
    );
  }
}

/**
 * 从构建期 naga 生成物构造 `MeshLitShader`（不读文件系统）。
 *
 * 要求 meta 恰好包含 1 个 vertex 与 1 个 fragment 入口；对应 stage.file 的 GLSL 文本
 * 必须存在于 `files` 中且非空。
 */
export function meshLitShaderFromGenerated(
  meta: unknown,
  files: Readonly<Record<string, string>>,
): MeshLitShader {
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
 * 从 WGSL 源码构造 `MeshLitShader`（不读文件系统、不嵌入 WGSL 字面量、不做运行时转译）。
 * `language: 'wgsl'`，vertex / fragment 共用同一份 `code`，入口点缺省 `vs_main` / `fs_main`。
 */
export function meshLitShaderFromWgsl(
  code: string,
  options?: MeshLitWgslShaderOptions,
): MeshLitShader {
  if (typeof code !== 'string' || code.trim().length === 0) {
    invalidArgument('code 必须是非空 WGSL 字符串', WGSL_HINT);
  }
  let optionsRecord: Readonly<Record<string, unknown>> | undefined;
  if (options !== undefined) {
    if (!isRecord(options)) {
      invalidArgument(
        'meshLitShaderFromWgsl 的 options 必须是对象',
        '传入 { vertexEntryPoint?, fragmentEntryPoint? } 或省略 options',
      );
    }
    optionsRecord = options as unknown as Readonly<Record<string, unknown>>;
  }
  const rawVertex = optionsRecord?.['vertexEntryPoint'];
  const rawFragment = optionsRecord?.['fragmentEntryPoint'];
  const vertexEntryPoint =
    rawVertex === undefined
      ? 'vs_main'
      : assertNonEmptyString(rawVertex, 'options.vertexEntryPoint', WGSL_HINT);
  const fragmentEntryPoint =
    rawFragment === undefined
      ? 'fs_main'
      : assertNonEmptyString(rawFragment, 'options.fragmentEntryPoint', WGSL_HINT);
  return {
    language: 'wgsl',
    vertexCode: code,
    fragmentCode: code,
    vertexEntryPoint,
    fragmentEntryPoint,
  };
}

/**
 * 校验并规范化调用方传入的 `MeshLitShader`（供 `MeshLitRenderer` 构造使用）。
 * 不限制 language 的具体取值（未知语言由设备按 `caps.shaderLanguage` 报错），但若提供
 * binding meta，则必须满足 mesh-lit 的固定绑定布局（scene/object 两个 uniform block）。
 */
export function normalizeMeshLitShader(shader: unknown): MeshLitShader {
  if (!isRecord(shader)) {
    invalidArgument('options.shader 必须是 MeshLitShader 对象', SHADER_HINT);
  }
  const language = assertNonEmptyString(shader['language'], 'shader.language', SHADER_HINT);
  const vertexCode = assertNonEmptyString(shader['vertexCode'], 'shader.vertexCode', SHADER_HINT);
  const fragmentCode = assertNonEmptyString(shader['fragmentCode'], 'shader.fragmentCode', SHADER_HINT);
  const vertexEntryPoint = assertNonEmptyString(
    shader['vertexEntryPoint'],
    'shader.vertexEntryPoint',
    SHADER_HINT,
  );
  const fragmentEntryPoint = assertNonEmptyString(
    shader['fragmentEntryPoint'],
    'shader.fragmentEntryPoint',
    SHADER_HINT,
  );
  const rawVertexBindings = shader['vertexBindings'];
  const rawFragmentBindings = shader['fragmentBindings'];
  const hasAnyBindings = rawVertexBindings !== undefined || rawFragmentBindings !== undefined;
  if (language === 'glsl-es-300' && !hasAnyBindings) {
    invalidArgument(
      'glsl-es-300 MeshLitShader 必须提供 vertexBindings 与 fragmentBindings（构建期 naga meta）',
      BINDINGS_HINT,
    );
  }
  if (hasAnyBindings && (rawVertexBindings === undefined || rawFragmentBindings === undefined)) {
    invalidArgument(
      'MeshLitShader 的 vertexBindings 与 fragmentBindings 必须同时提供或同时省略',
      BINDINGS_HINT,
    );
  }
  let vertexBindings: ShaderBindingMeta | undefined;
  let fragmentBindings: ShaderBindingMeta | undefined;
  if (hasAnyBindings) {
    vertexBindings = assertBindingsShape(rawVertexBindings, 'shader.vertexBindings');
    fragmentBindings = assertBindingsShape(rawFragmentBindings, 'shader.fragmentBindings');
    assertMeshLitBindings(vertexBindings, 'vertex');
    assertMeshLitBindings(fragmentBindings, 'fragment');
  }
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
