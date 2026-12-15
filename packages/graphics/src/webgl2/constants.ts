/**
 * WebGL2 / OpenGL ES 3.0 数值常量。
 *
 * 只收录 WebGL2 L0 后端（以及能力探测）确实会用到的常量；数值与 Khronos WebGL 2.0 /
 * OpenGL ES 3.0 规范一致。WebGL2 不暴露的 GLES 3.1 / GL 4.4 常量单独标注，不得传给
 * WebGL2 context。
 *
 * 风格：具名 export；`webgl2/index.ts` 同时提供 `GL` 模块命名空间（`GL.TRIANGLES`）。
 */

// ── 图元 ────────────────────────────────────────────────
export const POINTS = 0x0000;
export const LINES = 0x0001;
export const TRIANGLES = 0x0004;
export const TRIANGLE_STRIP = 0x0005;

// ── Buffer ──────────────────────────────────────────────
export const ARRAY_BUFFER = 0x8892;
export const ELEMENT_ARRAY_BUFFER = 0x8893;
export const UNIFORM_BUFFER = 0x8a11;
export const STREAM_DRAW = 0x88e0;
export const STATIC_DRAW = 0x88e4;
export const DYNAMIC_DRAW = 0x88e8;

// ── Texture / Sampler ──────────────────────────────────
export const TEXTURE_2D = 0x0de1;
/** activeTexture 的纹理单元 0；第 n 个单元是 TEXTURE0 + n。 */
export const TEXTURE0 = 0x84c0;

/** 非 sized format（texImage2D / texSubImage2D 的 format 参数）。 */
export const RED = 0x1903;
export const RG = 0x8227;
export const RGBA = 0x1908;
export const DEPTH_COMPONENT = 0x1902;

/** sized internal format。 */
export const R8 = 0x8229;
export const RG8 = 0x822b;
export const RGBA8 = 0x8058;
export const RGBA16F = 0x881a;
export const DEPTH_COMPONENT16 = 0x81a5;
export const DEPTH_COMPONENT24 = 0x81a6;
export const DEPTH24_STENCIL8 = 0x88f0;

export const UNSIGNED_BYTE = 0x1401;
export const UNSIGNED_SHORT = 0x1403;
export const UNSIGNED_INT = 0x1405;
export const FLOAT = 0x1406;
export const HALF_FLOAT = 0x140b;

export const TEXTURE_MAG_FILTER = 0x2800;
export const TEXTURE_MIN_FILTER = 0x2801;
export const TEXTURE_WRAP_S = 0x2802;
export const TEXTURE_WRAP_T = 0x2803;

export const NEAREST = 0x2600;
export const LINEAR = 0x2601;
export const NEAREST_MIPMAP_NEAREST = 0x2700;
export const LINEAR_MIPMAP_NEAREST = 0x2701;
export const NEAREST_MIPMAP_LINEAR = 0x2702;
export const LINEAR_MIPMAP_LINEAR = 0x2703;

export const CLAMP_TO_EDGE = 0x812f;
export const REPEAT = 0x2901;
export const MIRRORED_REPEAT = 0x8370;

/** 解包对齐；引擎的 writeTexture 需要显式按行字节配置（通常为 1）。 */
export const UNPACK_ALIGNMENT = 0x0cf5;
/** WebGL2 / GLES 3.0 的 `UNPACK_ROW_LENGTH`（writeTexture 行步进上传，G2b 可能使用）。 */
export const UNPACK_ROW_LENGTH = 0x0cf2;

// ── Framebuffer / Renderbuffer ─────────────────────────
export const FRAMEBUFFER = 0x8d40;
export const READ_FRAMEBUFFER = 0x8ca8;
export const DRAW_FRAMEBUFFER = 0x8ca9;
export const RENDERBUFFER = 0x8d41;
export const COLOR_ATTACHMENT0 = 0x8ce0;
export const COLOR_ATTACHMENT1 = 0x8ce1;
export const COLOR_ATTACHMENT2 = 0x8ce2;
export const COLOR_ATTACHMENT3 = 0x8ce3;
export const DEPTH_ATTACHMENT = 0x8d00;
export const DEPTH_STENCIL_ATTACHMENT = 0x821a;
export const FRAMEBUFFER_COMPLETE = 0x8cd5;
/** drawBuffers 的“不输出到该附件”占位。 */
export const NONE = 0x0000;

// ── Shader / Program ───────────────────────────────────
export const FRAGMENT_SHADER = 0x8b30;
export const VERTEX_SHADER = 0x8b31;
export const COMPILE_STATUS = 0x8b81;
export const LINK_STATUS = 0x8b82;
export const DELETE_STATUS = 0x8b80;
export const SHADER_TYPE = 0x8b4f;
/** getUniformBlockIndex 找不到 uniform block 时的返回值。 */
export const INVALID_INDEX = 0xffffffff;

// ── 固定功能状态 ───────────────────────────────────────
export const DEPTH_TEST = 0x0b71;
export const BLEND = 0x0be2;
export const CULL_FACE = 0x0b44;
export const SCISSOR_TEST = 0x0c11;

export const LESS = 0x0201;
export const LEQUAL = 0x0203;

export const ONE = 0x0001;
export const SRC_ALPHA = 0x0302;
export const ONE_MINUS_SRC_ALPHA = 0x0303;
export const FUNC_ADD = 0x8006;

export const FRONT = 0x0404;
export const BACK = 0x0405;
export const CW = 0x0900;
export const CCW = 0x0901;

export const DEPTH_BUFFER_BIT = 0x0100;
export const STENCIL_BUFFER_BIT = 0x0400;
export const COLOR_BUFFER_BIT = 0x4000;

// ── 能力 / 限制查询 ────────────────────────────────────
export const MAX_TEXTURE_SIZE = 0x0d33;
export const MAX_SAMPLES = 0x8d57;
export const MAX_DRAW_BUFFERS = 0x8824;
export const MAX_COLOR_ATTACHMENTS = 0x8cdf;
export const MAX_VERTEX_ATTRIBS = 0x8869;
/**
 * 单个 shader 阶段可用的纹理单元上限（GLES 3.0 多个阶段共享同一组纹理单元；
 * WebGL2 规范最小值 16）。
 */
export const MAX_TEXTURE_IMAGE_UNITS = 0x8872;
/** vertex 阶段可用的纹理单元上限（WebGL2 规范最小值 16）。 */
export const MAX_VERTEX_TEXTURE_IMAGE_UNITS = 0x8b4c;
/** 所有阶段合计的纹理单元上限（WebGL2 规范最小值 32）。 */
export const MAX_COMBINED_TEXTURE_IMAGE_UNITS = 0x8b4d;
/** 可绑定的 Uniform Buffer 绑定点上限（WebGL2 规范最小值 24）。 */
export const MAX_UNIFORM_BUFFER_BINDINGS = 0x8a2f;
/** 单个 uniform block 的字节上限（WebGL2 规范最小值 16384）。 */
export const MAX_UNIFORM_BLOCK_SIZE = 0x8a30;
/** vertex 阶段可激活的 uniform block 上限（WebGL2 规范最小值 12）。 */
export const MAX_VERTEX_UNIFORM_BLOCKS = 0x8a2b;
/** fragment 阶段可激活的 uniform block 上限（WebGL2 规范最小值 12）。 */
export const MAX_FRAGMENT_UNIFORM_BLOCKS = 0x8a2d;
/** Uniform Buffer range offset 的对齐字节数（WebGL2 规范最小值 256）。 */
export const UNIFORM_BUFFER_OFFSET_ALIGNMENT = 0x8a34;
/**
 * `getActiveUniformBlockParameter(program, blockIndex, UNIFORM_BLOCK_DATA_SIZE)`
 * 的 pname（G2b 校验 UBO 数据大小时使用）。
 */
export const UNIFORM_BLOCK_DATA_SIZE = 0x8a40;
/**
 * GLES 3.1+ / OpenGL 4.4+ 的 `GL_MAX_VERTEX_ATTRIB_STRIDE`。
 *
 * ⚠️ **WebGL2（OpenGL ES 3.0）不暴露该常量，也不支持 `getParameter(0x82E5)`**
 * （会返回 null 并产生 INVALID_ENUM）。保留此数值只用于与 GLES 3.1 / GL 4.4 对照，
 * **不要传给 WebGL2 的 getParameter**。WebGL 2.0 规范对 `vertexAttribPointer` /
 * `vertexAttribIPointer` 的 stride 硬上限是 255 字节，见 `WEBGL2_MAX_VERTEX_ATTRIB_STRIDE`。
 */
export const MAX_VERTEX_ATTRIB_STRIDE = 0x82e5;
/**
 * WebGL 2.0 的 vertex attribute stride 硬上限：255 字节。
 *
 * 来源：WebGL 2.0 规范 `vertexAttribPointer` / `vertexAttribIPointer` 条目
 * （“In WebGL, the maximum supported stride is 255”，引用 WebGL 1.0 §Vertex Attribute
 * Data Stride；WebGL2 getParameter 表没有 MAX_VERTEX_ATTRIB_STRIDE）。
 * 核验：2026-12-16 本机 headless Chrome 159（ANGLE Metal 与 SwiftShader）实测
 * `gl.MAX_VERTEX_ATTRIB_STRIDE` 为 undefined；对 FLOAT 属性 stride=252 正常、
 * stride=255 触发 INVALID_OPERATION（不是 4 字节类型的倍数）、stride=256 触发 INVALID_VALUE；
 * getParameter(0x82E5) 返回 null 并产生 INVALID_ENUM。
 *
 * 引擎还要求 arrayStride 4 字节对齐（`docs/architecture/07-graphics-abstraction.md` §2.2），
 * 因此 WebGL2 下**有效最大 arrayStride 为 252**；`probeWebGL2Limits` 如实上报平台原始上限 255。
 */
export const WEBGL2_MAX_VERTEX_ATTRIB_STRIDE = 255;

// ── 错误码 ──────────────────────────────────────────────
export const NO_ERROR = 0x0000;
export const INVALID_ENUM = 0x0500;
export const INVALID_VALUE = 0x0501;
export const INVALID_OPERATION = 0x0502;
export const OUT_OF_MEMORY = 0x0505;
export const INVALID_FRAMEBUFFER_OPERATION = 0x0506;
export const CONTEXT_LOST_WEBGL = 0x9242;

// ── 扩展名 ──────────────────────────────────────────────
/**
 * 使 RGBA16F 等浮点格式成为 color-renderable 的扩展（WebGL2）。
 *
 * 核验：Khronos WebGL `EXT_color_buffer_float` 规范（WebGL2 专用）明确把 RGBA16F / RGBA32F 等
 * 列为 color-renderable；本机 headless Chrome 159（SwiftShader）`getExtension` 返回非 null。
 */
export const EXT_COLOR_BUFFER_FLOAT = 'EXT_color_buffer_float';

// ── 各向异性过滤（扩展） ────────────────────────────────
/** `EXT_texture_filter_anisotropic` 扩展名（标准别名）。 */
export const EXT_TEXTURE_FILTER_ANISOTROPIC = 'EXT_texture_filter_anisotropic';
/** 旧版 WebKit 别名；某些实现只暴露该名字（仍属扩展探测，不是后端名分支）。 */
export const WEBKIT_EXT_TEXTURE_FILTER_ANISOTROPIC = 'WEBKIT_EXT_texture_filter_anisotropic';
/** 扩展 getParameter / samplerParameterf 的 pname：`MAX_TEXTURE_MAX_ANISOTROPY_EXT`。 */
export const MAX_TEXTURE_MAX_ANISOTROPY_EXT = 0x84ff;
/** samplerParameterf / texParameterf 的 pname：`TEXTURE_MAX_ANISOTROPY_EXT`。 */
export const TEXTURE_MAX_ANISOTROPY_EXT = 0x84fe;
