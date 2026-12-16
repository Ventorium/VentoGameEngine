/**
 * WebGL2 结构化上下文边界（G0）。
 *
 * 职责：给 `packages/graphics` 一个 DOM-free 的 WebGL2（OpenGL ES 3.0）调用面。
 * 真实 WebGL2 context 由 Platform Adapter 创建并适配成本接口后注入；适配器负责把
 * 平台对象转型为这里的 opaque 句柄。`packages/graphics` 不直接接触 document / window /
 * canvas / 平台 API，也不使用 DOM lib 的 WebGL 类型。
 *
 * 约束（`docs/architecture/07-graphics-abstraction.md` §13）：
 * - 方法名、参数语义与 WebGL2 保持一致（数值常量见 `./constants.ts`）；
 * - 句柄为本地 opaque 类型，调用方不得解构或假定其运行时结构；
 * - 本文件只声明接口；WebGL2 后端实现不在 G0 范围内。
 *
 * 证据等级：fake GL 单测只能证明调用映射与参数校验；真实 WGSL/GLSL 编译、驱动接受度与
 * 像素结果仍需真实浏览器 / 真机验证（`tools/spikes/webgl2-smoke/README.md`）。
 */

/** GL 对象类别；仅用于编译期区分句柄种类。 */
export type GLObjectKind =
  | 'buffer'
  | 'texture'
  | 'renderbuffer'
  | 'framebuffer'
  | 'shader'
  | 'program'
  | 'uniform-location'
  | 'sampler'
  | 'vertex-array'
  | 'extension';

/**
 * 不透明 GL 对象句柄基类型。
 *
 * `Kind` 让不同对象类型在编译期不可互换；运行时结构由适配器 / 测试夹具决定。
 * 浏览器适配器可以持有真实平台对象并把它作为本类型的句柄返回，调用方不得读取品牌字段。
 */
export interface GLObjectHandle<Kind extends GLObjectKind> {
  readonly __glObjectKind: Kind;
}

export type GLBuffer = GLObjectHandle<'buffer'>;
export type GLTexture = GLObjectHandle<'texture'>;
export type GLRenderbuffer = GLObjectHandle<'renderbuffer'>;
export type GLFramebuffer = GLObjectHandle<'framebuffer'>;
export type GLShader = GLObjectHandle<'shader'>;
export type GLProgram = GLObjectHandle<'program'>;
export type GLUniformLocation = GLObjectHandle<'uniform-location'>;
export type GLSampler = GLObjectHandle<'sampler'>;
export type GLVertexArray = GLObjectHandle<'vertex-array'>;
export type GLExtension = GLObjectHandle<'extension'>;

/**
 * WebGL2 结构化上下文。
 *
 * 覆盖 WebGL2 L0 后端需要的调用面：buffer / texture / sampler / shader / program /
 * framebuffer / renderbuffer / vertex array / 固定功能状态 / draw / 查询与屏幕尺寸。
 * 签名刻意不暴露 DOM 类型：纹理上传只接收 `ArrayBufferView`（由 `writeTexture` 传入），
 * Canvas / Image 等平台纹理源后续由 Platform Adapter 单独适配。
 */
export interface WebGL2Context {
  // ── 屏幕尺寸（不假设 canvas 对象） ─────────────────────
  readonly drawingBufferWidth: number;
  readonly drawingBufferHeight: number;

  // ── Buffer ──────────────────────────────────────────
  createBuffer(): GLBuffer | null;
  deleteBuffer(buffer: GLBuffer | null): void;
  bindBuffer(target: number, buffer: GLBuffer | null): void;
  /**
   * 分配并可选初始化 Buffer。
   *
   * `data` 可以是字节数（仅分配）或 ArrayBuffer / ArrayBufferView（上传）；
   * `srcOffset` / `length` 仅对 ArrayBufferView 有意义（WebGL2 语义）。
   */
  bufferData(
    target: number,
    data: number | ArrayBuffer | ArrayBufferView | null,
    usage: number,
    srcOffset?: number,
    length?: number,
  ): void;
  /** 上传子区；`srcOffset` / `length` 是源视图的元素偏移与长度（WebGL2 语义）。 */
  bufferSubData(
    target: number,
    dstByteOffset: number,
    srcData: ArrayBuffer | ArrayBufferView,
    srcOffset?: number,
    length?: number,
  ): void;
  bindBufferBase(target: number, index: number, buffer: GLBuffer | null): void;
  bindBufferRange(
    target: number,
    index: number,
    buffer: GLBuffer | null,
    offset: number,
    size: number,
  ): void;

  // ── Texture / Sampler ───────────────────────────────
  createTexture(): GLTexture | null;
  deleteTexture(texture: GLTexture | null): void;
  bindTexture(target: number, texture: GLTexture | null): void;
  activeTexture(texture: number): void;
  texImage2D(
    target: number,
    level: number,
    internalFormat: number,
    width: number,
    height: number,
    border: number,
    format: number,
    type: number,
    pixels: ArrayBufferView | null,
  ): void;
  /** 不可变纹理存储；`levels` 含 mip 链层数。 */
  texStorage2D(
    target: number,
    levels: number,
    internalFormat: number,
    width: number,
    height: number,
  ): void;
  texSubImage2D(
    target: number,
    level: number,
    xOffset: number,
    yOffset: number,
    width: number,
    height: number,
    format: number,
    type: number,
    pixels: ArrayBufferView | null,
    srcOffset?: number,
  ): void;
  texParameteri(target: number, pname: number, param: number): void;
  generateMipmap(target: number): void;
  pixelStorei(pname: number, param: number): void;
  createSampler(): GLSampler | null;
  deleteSampler(sampler: GLSampler | null): void;
  bindSampler(unit: number, sampler: GLSampler | null): void;
  samplerParameteri(sampler: GLSampler, pname: number, param: number): void;
  /** 浮点 sampler 参数（G2b 各向异性用 `TEXTURE_MAX_ANISOTROPY_EXT`）。 */
  samplerParameterf(sampler: GLSampler, pname: number, param: number): void;

  // ── Shader / Program ────────────────────────────────
  createShader(type: number): GLShader | null;
  deleteShader(shader: GLShader | null): void;
  shaderSource(shader: GLShader, source: string): void;
  compileShader(shader: GLShader): void;
  /** `pname` 典型为 COMPILE_STATUS / DELETE_STATUS / SHADER_TYPE。 */
  getShaderParameter(shader: GLShader, pname: number): number | boolean;
  getShaderInfoLog(shader: GLShader): string | null;
  createProgram(): GLProgram | null;
  deleteProgram(program: GLProgram | null): void;
  attachShader(program: GLProgram, shader: GLShader): void;
  linkProgram(program: GLProgram): void;
  /** `pname` 典型为 LINK_STATUS / DELETE_STATUS。 */
  getProgramParameter(program: GLProgram, pname: number): number | boolean;
  getProgramInfoLog(program: GLProgram): string | null;
  useProgram(program: GLProgram | null): void;
  getUniformBlockIndex(program: GLProgram, uniformBlockName: string): number;
  uniformBlockBinding(
    program: GLProgram,
    uniformBlockIndex: number,
    uniformBlockBinding: number,
  ): void;
  /**
   * 读取 uniform block 参数（G2b UBO 大小校验用）。
   * `pname` 典型为 `UNIFORM_BLOCK_DATA_SIZE`；真实 WebGL2 返回类型随 pname 而异，故返回 `unknown`。
   */
  getActiveUniformBlockParameter(
    program: GLProgram,
    uniformBlockIndex: number,
    pname: number,
  ): unknown;
  getUniformLocation(program: GLProgram, name: string): GLUniformLocation | null;
  /** 采样器 uniform → 纹理单元（引擎的其它 uniform 走 UBO + binding meta，不走散落 setter）。 */
  uniform1i(location: GLUniformLocation | null, value: number): void;

  // ── Framebuffer / Renderbuffer ──────────────────────
  createFramebuffer(): GLFramebuffer | null;
  deleteFramebuffer(framebuffer: GLFramebuffer | null): void;
  bindFramebuffer(target: number, framebuffer: GLFramebuffer | null): void;
  framebufferTexture2D(
    target: number,
    attachment: number,
    textarget: number,
    texture: GLTexture | null,
    level: number,
  ): void;
  framebufferRenderbuffer(
    target: number,
    attachment: number,
    renderbuffertarget: number,
    renderbuffer: GLRenderbuffer | null,
  ): void;
  checkFramebufferStatus(target: number): number;
  /** 多目标输出（MRT，L1）；顺序对应 COLOR_ATTACHMENT0..N。 */
  drawBuffers(buffers: readonly number[]): void;
  createRenderbuffer(): GLRenderbuffer | null;
  deleteRenderbuffer(renderbuffer: GLRenderbuffer | null): void;
  bindRenderbuffer(target: number, renderbuffer: GLRenderbuffer | null): void;
  renderbufferStorage(
    target: number,
    internalFormat: number,
    width: number,
    height: number,
  ): void;

  // ── Vertex array / attributes ───────────────────────
  createVertexArray(): GLVertexArray | null;
  bindVertexArray(vertexArray: GLVertexArray | null): void;
  deleteVertexArray(vertexArray: GLVertexArray | null): void;
  enableVertexAttribArray(index: number): void;
  disableVertexAttribArray(index: number): void;
  vertexAttribPointer(
    index: number,
    size: number,
    type: number,
    normalized: boolean,
    stride: number,
    offset: number,
  ): void;
  vertexAttribIPointer(
    index: number,
    size: number,
    type: number,
    stride: number,
    offset: number,
  ): void;
  vertexAttribDivisor(index: number, divisor: number): void;

  // ── 固定功能状态 / clear ─────────────────────────────
  viewport(x: number, y: number, width: number, height: number): void;
  scissor(x: number, y: number, width: number, height: number): void;
  enable(cap: number): void;
  disable(cap: number): void;
  depthFunc(func: number): void;
  depthMask(flag: boolean): void;
  blendFuncSeparate(
    srcRGB: number,
    dstRGB: number,
    srcAlpha: number,
    dstAlpha: number,
  ): void;
  blendEquation(mode: number): void;
  cullFace(mode: number): void;
  frontFace(mode: number): void;
  colorMask(red: boolean, green: boolean, blue: boolean, alpha: boolean): void;
  clearColor(red: number, green: number, blue: number, alpha: number): void;
  clearDepth(depth: number): void;
  clearStencil(stencil: number): void;
  clear(mask: number): void;

  // ── Draw ────────────────────────────────────────────
  drawArrays(mode: number, first: number, count: number): void;
  drawElements(mode: number, count: number, type: number, offset: number): void;
  drawArraysInstanced(
    mode: number,
    first: number,
    count: number,
    instanceCount: number,
  ): void;
  drawElementsInstanced(
    mode: number,
    count: number,
    type: number,
    offset: number,
    instanceCount: number,
  ): void;

  // ── 像素回读 ──────────────────────────────────────────
  /**
   * 读取当前绑定 framebuffer 的像素（真实 WebGL2 语义：`(x, y)` 为左下原点，
   * 返回数据第一行是读取区域的最底行）。引擎的 `GraphicsDevice.readPixels` 负责
   * 左上坐标换算与行翻转（ADR-0020）。
   *
   * `format` / `type` 采用 WebGL2 数值常量（例如 `RGBA` / `UNSIGNED_BYTE`）；
   * `pixels` 长度必须足以容纳 `width * height * 4` 字节（RGBA + UNSIGNED_BYTE）。
   */
  readPixels(
    x: number,
    y: number,
    width: number,
    height: number,
    format: number,
    type: number,
    pixels: ArrayBufferView,
  ): void;

  // ── 查询 / 错误 / 扩展 / context 状态 ────────────────
  /**
   * 读取实现参数。真实 WebGL2 对返回类型因 pname 而异，这里刻意返回 `unknown`，
   * 调用方必须自行收窄（`probeWebGL2Capabilities` / `probeWebGL2Limits` 已做健壮处理）。
   */
  getParameter(pname: number): unknown;
  getExtension(name: string): GLExtension | null;
  getSupportedExtensions(): readonly string[] | null;
  getError(): number;
  isContextLost(): boolean;
}
