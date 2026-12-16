/**
 * WebGL2 fake context 测试夹具（仅测试，不进入生产构建）。
 *
 * 用途：给 `WebGL2Context` 边界、Capability / Limits 探测与后续 WebGL2 L0 后端单测提供
 * 一个不依赖 DOM / 浏览器 / 第三方库、可配置、可观察的 context。
 *
 * 设计要点：
 * - 完整实现 `WebGL2Context` 接口（TypeScript 会检查）；
 * - `calls` 记录所有接口方法调用（方法名 + 参数），可用 `clearCalls()` 清空；
 * - `create*` 返回唯一的不透明句柄；`delete*` 记录到 `deletedHandles`，可用
 *   `isHandleDeleted(handle)` 查询；`getHandleId(handle)` 返回夹具内部 id；
 * - 可配置 extension 集合、getParameter 返回值、shader 编译 / program 链接结果与 info log、
 *   framebuffer 完整性、getError 队列、屏幕尺寸、context lost 状态；
 * - 除少量查询外，绝大多数方法只是记录调用（no-op）：不编译 GLSL、不校验 GL 状态、
 *   不模拟绑定 / 纹理 / VAO 状态机。需要状态语义的测试应基于真实浏览器（证据等级 2）。
 *
 * 稳定性：`FakeWebGL2Context` 的接口方法来自 `WebGL2Context`；附加配置 / 观察 API
 * （options、`calls`、`createdHandles`、`deletedHandles`、`set*` / `queueError` 等）
 * 供后续切片复用，请尽量保持兼容。
 */

import {
  COMPILE_STATUS,
  DELETE_STATUS,
  FRAMEBUFFER_COMPLETE,
  INVALID_INDEX,
  LINK_STATUS,
  MAX_COLOR_ATTACHMENTS,
  MAX_COMBINED_TEXTURE_IMAGE_UNITS,
  MAX_DRAW_BUFFERS,
  MAX_FRAGMENT_UNIFORM_BLOCKS,
  MAX_SAMPLES,
  MAX_TEXTURE_IMAGE_UNITS,
  MAX_TEXTURE_SIZE,
  MAX_UNIFORM_BLOCK_SIZE,
  MAX_UNIFORM_BUFFER_BINDINGS,
  MAX_VERTEX_ATTRIBS,
  MAX_VERTEX_TEXTURE_IMAGE_UNITS,
  MAX_VERTEX_UNIFORM_BLOCKS,
  NO_ERROR,
  SHADER_TYPE,
  UNIFORM_BLOCK_DATA_SIZE,
  UNIFORM_BUFFER_OFFSET_ALIGNMENT,
  type GLBuffer,
  type GLExtension,
  type GLFramebuffer,
  type GLObjectHandle,
  type GLObjectKind,
  type GLProgram,
  type GLRenderbuffer,
  type GLSampler,
  type GLShader,
  type GLTexture,
  type GLUniformLocation,
  type GLVertexArray,
  type WebGL2Context,
} from '../../packages/graphics/src/index';

/**
 * 默认 getParameter 返回值（WebGL2 规范最小值，不是某个真实平台的数据）。
 * 可通过 `options.parameters` 覆盖任意 pname，或覆盖全部默认值。
 */
export const FAKE_WEBGL2_DEFAULT_PARAMETERS: Readonly<Record<number, unknown>> =
  Object.freeze({
    [MAX_TEXTURE_SIZE]: 2048,
    [MAX_VERTEX_ATTRIBS]: 16,
    [MAX_DRAW_BUFFERS]: 4,
    [MAX_COLOR_ATTACHMENTS]: 4,
    [MAX_SAMPLES]: 4,
    // G2a 新增的 limits：WebGL2 / GLES 3.0 规范最小值。
    [MAX_TEXTURE_IMAGE_UNITS]: 16,
    [MAX_VERTEX_TEXTURE_IMAGE_UNITS]: 16,
    [MAX_COMBINED_TEXTURE_IMAGE_UNITS]: 32,
    [MAX_UNIFORM_BUFFER_BINDINGS]: 24,
    [MAX_UNIFORM_BLOCK_SIZE]: 16384,
    [MAX_VERTEX_UNIFORM_BLOCKS]: 12,
    [MAX_FRAGMENT_UNIFORM_BLOCKS]: 12,
    [UNIFORM_BUFFER_OFFSET_ALIGNMENT]: 256,
  });

/** fake handle 的创建记录。`handle` 是传给 context 方法的不透明对象本身。 */
export interface FakeGLObjectRecord {
  readonly id: number;
  readonly kind: GLObjectKind;
  readonly handle: GLObjectHandle<GLObjectKind>;
}

/** 一次 context 方法调用的记录。args 是传给方法的参数（尾部 undefined 会裁掉）。 */
export interface FakeGLCall {
  readonly method: string;
  readonly args: readonly unknown[];
}

/**
 * `readPixels` 的可配置实现（G2d）。参数与 WebGL2 `readPixels` 一致；
 * 处理函数负责把像素写入 `pixels` 视图（fake 的 `calls` 记录保留同一个视图引用，
 * 测试可据此断言写入内容）。
 */
export type FakeReadPixelsHandler = (
  x: number,
  y: number,
  width: number,
  height: number,
  format: number,
  type: number,
  pixels: ArrayBufferView,
) => void;

/** `FakeWebGL2Context` 构造选项。 */
export interface FakeWebGL2ContextOptions {
  /** 支持的扩展名集合（`getExtension` 只对它们返回句柄）；缺省为空。 */
  readonly extensions?: readonly string[];
  /** getParameter 覆盖值；与 `FAKE_WEBGL2_DEFAULT_PARAMETERS` 合并。 */
  readonly parameters?: Readonly<Record<number, unknown>>;
  /** shader COMPILE_STATUS 的默认结果；缺省 true。 */
  readonly shaderCompileResult?: boolean;
  /** getShaderInfoLog 的默认返回值；缺省 ''。 */
  readonly shaderInfoLog?: string | null;
  /** program LINK_STATUS 的默认结果；缺省 true。 */
  readonly programLinkResult?: boolean;
  /** getProgramInfoLog 的默认返回值；缺省 ''。 */
  readonly programInfoLog?: string | null;
  /** checkFramebufferStatus 的返回值；缺省 FRAMEBUFFER_COMPLETE。 */
  readonly framebufferStatus?: number;
  /** 初始 getError 队列（按顺序返回，FIFO）；缺省为空。 */
  readonly errors?: readonly number[];
  /** drawingBuffer 尺寸；缺省 300×150（HTML canvas 默认尺寸）。 */
  readonly drawingBufferWidth?: number;
  readonly drawingBufferHeight?: number;
  /** isContextLost() 的返回值；缺省 false。只影响 isContextLost()，不模拟 GL 上下文丢失语义。 */
  readonly contextLost?: boolean;
  /** 返回 null 的 uniform 名（模拟优化掉 / 不存在的 uniform location）；缺省无。 */
  readonly missingUniformNames?: readonly string[];
  /** 返回 INVALID_INDEX 的 uniform block 名；缺省无。 */
  readonly missingUniformBlockNames?: readonly string[];
  /** `getActiveUniformBlockParameter(..., UNIFORM_BLOCK_DATA_SIZE)` 的返回值；缺省 0。 */
  readonly uniformBlockDataSize?: number;
  /**
   * 按 GLSL block 名覆盖 `UNIFORM_BLOCK_DATA_SIZE`（未命中时用 `uniformBlockDataSize`）。
   * 用于模拟真实 naga meta 中同一 WGSL uniform block 在各阶段有不同 GLSL 名。
   */
  readonly uniformBlockDataSizes?: Readonly<Record<string, number>>;
  /** `readPixels` 的像素提供函数；缺省把 `pixels` 清零。 */
  readonly readPixelsHandler?: FakeReadPixelsHandler | null;
}

interface FakeShaderResult {
  readonly compiled: boolean;
  readonly infoLog: string | null;
}

interface FakeProgramResult {
  readonly linked: boolean;
  readonly infoLog: string | null;
}

/**
 * 可配置 / 可观察的 WebGL2 fake context。
 *
 * 用法示例：
 * ```ts
 * const gl = new FakeWebGL2Context({
 *   extensions: ['EXT_color_buffer_float'],
 *   parameters: { [MAX_SAMPLES]: 4, [MAX_DRAW_BUFFERS]: 2 },
 * });
 * const caps = probeWebGL2Capabilities(gl);
 * expect(gl.calls).toContainEqual({ method: 'getParameter', args: [MAX_SAMPLES] });
 * ```
 */
export class FakeWebGL2Context implements WebGL2Context {
  /** 按发生顺序记录的所有接口方法调用。 */
  readonly calls: FakeGLCall[] = [];
  /** 按创建顺序记录的句柄。 */
  readonly createdHandles: FakeGLObjectRecord[] = [];
  /** 按首次删除顺序记录的句柄。 */
  readonly deletedHandles: FakeGLObjectRecord[] = [];

  private readonly extensionNames: readonly string[];
  private readonly parameters: Record<number, unknown>;
  private readonly missingUniformNames: ReadonlySet<string>;
  private readonly missingUniformBlockNames: ReadonlySet<string>;
  private readonly errorQueue: number[];

  private readonly handleRecords = new WeakMap<object, FakeGLObjectRecord>();
  private readonly deleted = new WeakSet<object>();
  private readonly extensionHandles = new Map<string, GLExtension>();
  private readonly shaderTypes = new WeakMap<object, number>();
  private readonly shaderResults = new WeakMap<object, FakeShaderResult>();
  private readonly programResults = new WeakMap<object, FakeProgramResult>();
  private readonly uniformLocations = new WeakMap<object, Map<string, GLUniformLocation>>();
  private readonly uniformBlockIndices = new WeakMap<object, Map<string, number>>();
  private readonly uniformBlockNamesByIndex = new WeakMap<object, Map<number, string>>();
  private readonly nextUniformBlockIndex = new WeakMap<object, number>();
  private readonly uniformBlockDataSizes: Map<string, number>;

  private nextObjectId = 1;
  private shaderCompileResultDefault: boolean;
  private shaderInfoLogDefault: string | null;
  private programLinkResultDefault: boolean;
  private programInfoLogDefault: string | null;
  private framebufferStatusValue: number;
  private drawingBufferWidthValue: number;
  private drawingBufferHeightValue: number;
  private contextLostValue: boolean;
  private uniformBlockDataSizeValue: number;
  private readPixelsHandler: FakeReadPixelsHandler | null;

  constructor(options: FakeWebGL2ContextOptions = {}) {
    this.extensionNames = [...new Set(options.extensions ?? [])];
    this.parameters = {
      ...FAKE_WEBGL2_DEFAULT_PARAMETERS,
      ...(options.parameters ?? {}),
    };
    this.missingUniformNames = new Set(options.missingUniformNames ?? []);
    this.missingUniformBlockNames = new Set(options.missingUniformBlockNames ?? []);
    this.errorQueue = [...(options.errors ?? [])];
    this.shaderCompileResultDefault = options.shaderCompileResult ?? true;
    this.shaderInfoLogDefault =
      options.shaderInfoLog === undefined ? '' : options.shaderInfoLog;
    this.programLinkResultDefault = options.programLinkResult ?? true;
    this.programInfoLogDefault =
      options.programInfoLog === undefined ? '' : options.programInfoLog;
    this.framebufferStatusValue = options.framebufferStatus ?? FRAMEBUFFER_COMPLETE;
    this.drawingBufferWidthValue = options.drawingBufferWidth ?? 300;
    this.drawingBufferHeightValue = options.drawingBufferHeight ?? 150;
    this.contextLostValue = options.contextLost ?? false;
    this.uniformBlockDataSizeValue = options.uniformBlockDataSize ?? 0;
    this.uniformBlockDataSizes = new Map(Object.entries(options.uniformBlockDataSizes ?? {}));
    this.readPixelsHandler = options.readPixelsHandler ?? null;
  }

  // ── 测试配置 / 观察 API（不是 WebGL2Context 的一部分） ─────────────

  /** 清空调用记录（不重置句柄 / 参数 / 错误队列）。 */
  clearCalls(): void {
    this.calls.length = 0;
  }

  /** 向 getError 队列追加一个错误码（FIFO）。 */
  queueError(error: number): void {
    this.errorQueue.push(error);
  }

  /** 为单个 shader 覆盖编译结果与 info log；优先于构造选项默认值。 */
  setShaderCompileResult(
    shader: GLShader,
    compiled: boolean,
    infoLog: string | null = '',
  ): void {
    this.shaderResults.set(shader, { compiled, infoLog });
  }

  /** 为单个 program 覆盖链接结果与 info log；优先于构造选项默认值。 */
  setProgramLinkResult(
    program: GLProgram,
    linked: boolean,
    infoLog: string | null = '',
  ): void {
    this.programResults.set(program, { linked, infoLog });
  }

  /** 覆盖 checkFramebufferStatus 的返回值。 */
  setFramebufferStatus(status: number): void {
    this.framebufferStatusValue = status;
  }

  /** 修改 drawingBufferWidth / drawingBufferHeight（模拟 resize）。 */
  setDrawingBufferSize(width: number, height: number): void {
    this.drawingBufferWidthValue = width;
    this.drawingBufferHeightValue = height;
  }

  /** 修改 isContextLost() 的返回值（不模拟其它 context loss 语义）。 */
  setContextLost(lost: boolean): void {
    this.contextLostValue = lost;
  }

  /** 修改 getActiveUniformBlockParameter 对 UNIFORM_BLOCK_DATA_SIZE 的返回值。 */
  setUniformBlockDataSize(size: number): void {
    this.uniformBlockDataSizeValue = size;
  }

  /**
   * 配置 `readPixels` 的像素提供函数；传 `null` 恢复默认行为（清零 `pixels`）。
   */
  setReadPixelsHandler(handler: FakeReadPixelsHandler | null): void {
    this.readPixelsHandler = handler;
  }

  /** 夹具内部 id（唯一、递增）；未知句柄返回 null。 */
  getHandleId(handle: GLObjectHandle<GLObjectKind>): number | null {
    return this.handleRecords.get(handle)?.id ?? null;
  }

  /** 句柄是否已被某个 delete* 删除。 */
  isHandleDeleted(handle: GLObjectHandle<GLObjectKind>): boolean {
    return this.deleted.has(handle);
  }

  // ── WebGL2Context：屏幕尺寸 ─────────────────────────────────────

  get drawingBufferWidth(): number {
    return this.drawingBufferWidthValue;
  }

  get drawingBufferHeight(): number {
    return this.drawingBufferHeightValue;
  }

  // ── WebGL2Context：Buffer ───────────────────────────────────────

  createBuffer(): GLBuffer | null {
    this.record('createBuffer');
    return this.createHandle('buffer') as GLBuffer;
  }

  deleteBuffer(buffer: GLBuffer | null): void {
    this.record('deleteBuffer', buffer);
    this.markDeleted(buffer);
  }

  bindBuffer(target: number, buffer: GLBuffer | null): void {
    this.record('bindBuffer', target, buffer);
  }

  bufferData(
    target: number,
    data: number | ArrayBuffer | ArrayBufferView | null,
    usage: number,
    srcOffset?: number,
    length?: number,
  ): void {
    this.record('bufferData', target, data, usage, srcOffset, length);
  }

  bufferSubData(
    target: number,
    dstByteOffset: number,
    srcData: ArrayBuffer | ArrayBufferView,
    srcOffset?: number,
    length?: number,
  ): void {
    this.record('bufferSubData', target, dstByteOffset, srcData, srcOffset, length);
  }

  bindBufferBase(target: number, index: number, buffer: GLBuffer | null): void {
    this.record('bindBufferBase', target, index, buffer);
  }

  bindBufferRange(
    target: number,
    index: number,
    buffer: GLBuffer | null,
    offset: number,
    size: number,
  ): void {
    this.record('bindBufferRange', target, index, buffer, offset, size);
  }

  // ── WebGL2Context：Texture / Sampler ───────────────────────────

  createTexture(): GLTexture | null {
    this.record('createTexture');
    return this.createHandle('texture') as GLTexture;
  }

  deleteTexture(texture: GLTexture | null): void {
    this.record('deleteTexture', texture);
    this.markDeleted(texture);
  }

  bindTexture(target: number, texture: GLTexture | null): void {
    this.record('bindTexture', target, texture);
  }

  activeTexture(texture: number): void {
    this.record('activeTexture', texture);
  }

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
  ): void {
    this.record(
      'texImage2D',
      target,
      level,
      internalFormat,
      width,
      height,
      border,
      format,
      type,
      pixels,
    );
  }

  texStorage2D(
    target: number,
    levels: number,
    internalFormat: number,
    width: number,
    height: number,
  ): void {
    this.record('texStorage2D', target, levels, internalFormat, width, height);
  }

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
  ): void {
    this.record(
      'texSubImage2D',
      target,
      level,
      xOffset,
      yOffset,
      width,
      height,
      format,
      type,
      pixels,
      srcOffset,
    );
  }

  texParameteri(target: number, pname: number, param: number): void {
    this.record('texParameteri', target, pname, param);
  }

  generateMipmap(target: number): void {
    this.record('generateMipmap', target);
  }

  pixelStorei(pname: number, param: number): void {
    this.record('pixelStorei', pname, param);
  }

  createSampler(): GLSampler | null {
    this.record('createSampler');
    return this.createHandle('sampler') as GLSampler;
  }

  deleteSampler(sampler: GLSampler | null): void {
    this.record('deleteSampler', sampler);
    this.markDeleted(sampler);
  }

  bindSampler(unit: number, sampler: GLSampler | null): void {
    this.record('bindSampler', unit, sampler);
  }

  samplerParameteri(sampler: GLSampler, pname: number, param: number): void {
    this.record('samplerParameteri', sampler, pname, param);
  }

  samplerParameterf(sampler: GLSampler, pname: number, param: number): void {
    this.record('samplerParameterf', sampler, pname, param);
  }

  // ── WebGL2Context：Shader / Program ────────────────────────────

  createShader(type: number): GLShader | null {
    this.record('createShader', type);
    const shader = this.createHandle('shader') as GLShader;
    this.shaderTypes.set(shader, type);
    return shader;
  }

  deleteShader(shader: GLShader | null): void {
    this.record('deleteShader', shader);
    this.markDeleted(shader);
  }

  shaderSource(shader: GLShader, source: string): void {
    this.record('shaderSource', shader, source);
  }

  compileShader(shader: GLShader): void {
    this.record('compileShader', shader);
  }

  getShaderParameter(shader: GLShader, pname: number): number | boolean {
    this.record('getShaderParameter', shader, pname);
    if (pname === COMPILE_STATUS) {
      return this.shaderResults.get(shader)?.compiled ?? this.shaderCompileResultDefault;
    }
    if (pname === DELETE_STATUS) {
      return !this.deleted.has(shader);
    }
    if (pname === SHADER_TYPE) {
      return this.shaderTypes.get(shader) ?? 0;
    }
    return 0;
  }

  getShaderInfoLog(shader: GLShader): string | null {
    this.record('getShaderInfoLog', shader);
    const override = this.shaderResults.get(shader);
    return override === undefined ? this.shaderInfoLogDefault : override.infoLog;
  }

  createProgram(): GLProgram | null {
    this.record('createProgram');
    return this.createHandle('program') as GLProgram;
  }

  deleteProgram(program: GLProgram | null): void {
    this.record('deleteProgram', program);
    this.markDeleted(program);
  }

  attachShader(program: GLProgram, shader: GLShader): void {
    this.record('attachShader', program, shader);
  }

  linkProgram(program: GLProgram): void {
    this.record('linkProgram', program);
  }

  getProgramParameter(program: GLProgram, pname: number): number | boolean {
    this.record('getProgramParameter', program, pname);
    if (pname === LINK_STATUS) {
      return this.programResults.get(program)?.linked ?? this.programLinkResultDefault;
    }
    if (pname === DELETE_STATUS) {
      return !this.deleted.has(program);
    }
    return 0;
  }

  getProgramInfoLog(program: GLProgram): string | null {
    this.record('getProgramInfoLog', program);
    const override = this.programResults.get(program);
    return override === undefined ? this.programInfoLogDefault : override.infoLog;
  }

  useProgram(program: GLProgram | null): void {
    this.record('useProgram', program);
  }

  getUniformBlockIndex(program: GLProgram, uniformBlockName: string): number {
    this.record('getUniformBlockIndex', program, uniformBlockName);
    if (this.missingUniformBlockNames.has(uniformBlockName)) return INVALID_INDEX;

    let indices = this.uniformBlockIndices.get(program);
    if (indices === undefined) {
      indices = new Map<string, number>();
      this.uniformBlockIndices.set(program, indices);
    }
    const existing = indices.get(uniformBlockName);
    if (existing !== undefined) return existing;

    const next = this.nextUniformBlockIndex.get(program) ?? 0;
    indices.set(uniformBlockName, next);
    let names = this.uniformBlockNamesByIndex.get(program);
    if (names === undefined) {
      names = new Map<number, string>();
      this.uniformBlockNamesByIndex.set(program, names);
    }
    names.set(next, uniformBlockName);
    this.nextUniformBlockIndex.set(program, next + 1);
    return next;
  }

  uniformBlockBinding(program: GLProgram, blockIndex: number, binding: number): void {
    this.record('uniformBlockBinding', program, blockIndex, binding);
  }

  getActiveUniformBlockParameter(
    program: GLProgram,
    uniformBlockIndex: number,
    pname: number,
  ): unknown {
    this.record('getActiveUniformBlockParameter', program, uniformBlockIndex, pname);
    if (pname === UNIFORM_BLOCK_DATA_SIZE) {
      const name = this.uniformBlockNamesByIndex.get(program)?.get(uniformBlockIndex);
      if (name !== undefined) {
        const perName = this.uniformBlockDataSizes.get(name);
        if (perName !== undefined) return perName;
      }
      return this.uniformBlockDataSizeValue;
    }
    return null;
  }

  getUniformLocation(program: GLProgram, name: string): GLUniformLocation | null {
    this.record('getUniformLocation', program, name);
    if (this.missingUniformNames.has(name)) return null;

    let locations = this.uniformLocations.get(program);
    if (locations === undefined) {
      locations = new Map<string, GLUniformLocation>();
      this.uniformLocations.set(program, locations);
    }
    const existing = locations.get(name);
    if (existing !== undefined) return existing;

    const location = this.createHandle('uniform-location') as GLUniformLocation;
    locations.set(name, location);
    return location;
  }

  uniform1i(location: GLUniformLocation | null, value: number): void {
    this.record('uniform1i', location, value);
  }

  // ── WebGL2Context：Framebuffer / Renderbuffer ──────────────────

  createFramebuffer(): GLFramebuffer | null {
    this.record('createFramebuffer');
    return this.createHandle('framebuffer') as GLFramebuffer;
  }

  deleteFramebuffer(framebuffer: GLFramebuffer | null): void {
    this.record('deleteFramebuffer', framebuffer);
    this.markDeleted(framebuffer);
  }

  bindFramebuffer(target: number, framebuffer: GLFramebuffer | null): void {
    this.record('bindFramebuffer', target, framebuffer);
  }

  framebufferTexture2D(
    target: number,
    attachment: number,
    textarget: number,
    texture: GLTexture | null,
    level: number,
  ): void {
    this.record('framebufferTexture2D', target, attachment, textarget, texture, level);
  }

  framebufferRenderbuffer(
    target: number,
    attachment: number,
    renderbuffertarget: number,
    renderbuffer: GLRenderbuffer | null,
  ): void {
    this.record(
      'framebufferRenderbuffer',
      target,
      attachment,
      renderbuffertarget,
      renderbuffer,
    );
  }

  checkFramebufferStatus(target: number): number {
    this.record('checkFramebufferStatus', target);
    return this.framebufferStatusValue;
  }

  drawBuffers(buffers: readonly number[]): void {
    this.record('drawBuffers', [...buffers]);
  }

  createRenderbuffer(): GLRenderbuffer | null {
    this.record('createRenderbuffer');
    return this.createHandle('renderbuffer') as GLRenderbuffer;
  }

  deleteRenderbuffer(renderbuffer: GLRenderbuffer | null): void {
    this.record('deleteRenderbuffer', renderbuffer);
    this.markDeleted(renderbuffer);
  }

  bindRenderbuffer(target: number, renderbuffer: GLRenderbuffer | null): void {
    this.record('bindRenderbuffer', target, renderbuffer);
  }

  renderbufferStorage(
    target: number,
    internalFormat: number,
    width: number,
    height: number,
  ): void {
    this.record('renderbufferStorage', target, internalFormat, width, height);
  }

  // ── WebGL2Context：Vertex array / attributes ────────────────────

  createVertexArray(): GLVertexArray | null {
    this.record('createVertexArray');
    return this.createHandle('vertex-array') as GLVertexArray;
  }

  bindVertexArray(vertexArray: GLVertexArray | null): void {
    this.record('bindVertexArray', vertexArray);
  }

  deleteVertexArray(vertexArray: GLVertexArray | null): void {
    this.record('deleteVertexArray', vertexArray);
    this.markDeleted(vertexArray);
  }

  enableVertexAttribArray(index: number): void {
    this.record('enableVertexAttribArray', index);
  }

  disableVertexAttribArray(index: number): void {
    this.record('disableVertexAttribArray', index);
  }

  vertexAttribPointer(
    index: number,
    size: number,
    type: number,
    normalized: boolean,
    stride: number,
    offset: number,
  ): void {
    this.record('vertexAttribPointer', index, size, type, normalized, stride, offset);
  }

  vertexAttribIPointer(
    index: number,
    size: number,
    type: number,
    stride: number,
    offset: number,
  ): void {
    this.record('vertexAttribIPointer', index, size, type, stride, offset);
  }

  vertexAttribDivisor(index: number, divisor: number): void {
    this.record('vertexAttribDivisor', index, divisor);
  }

  // ── WebGL2Context：固定功能状态 / clear ─────────────────────────

  viewport(x: number, y: number, width: number, height: number): void {
    this.record('viewport', x, y, width, height);
  }

  scissor(x: number, y: number, width: number, height: number): void {
    this.record('scissor', x, y, width, height);
  }

  enable(cap: number): void {
    this.record('enable', cap);
  }

  disable(cap: number): void {
    this.record('disable', cap);
  }

  depthFunc(func: number): void {
    this.record('depthFunc', func);
  }

  depthMask(flag: boolean): void {
    this.record('depthMask', flag);
  }

  blendFuncSeparate(
    srcRGB: number,
    dstRGB: number,
    srcAlpha: number,
    dstAlpha: number,
  ): void {
    this.record('blendFuncSeparate', srcRGB, dstRGB, srcAlpha, dstAlpha);
  }

  blendEquation(mode: number): void {
    this.record('blendEquation', mode);
  }

  cullFace(mode: number): void {
    this.record('cullFace', mode);
  }

  frontFace(mode: number): void {
    this.record('frontFace', mode);
  }

  colorMask(red: boolean, green: boolean, blue: boolean, alpha: boolean): void {
    this.record('colorMask', red, green, blue, alpha);
  }

  clearColor(red: number, green: number, blue: number, alpha: number): void {
    this.record('clearColor', red, green, blue, alpha);
  }

  clearDepth(depth: number): void {
    this.record('clearDepth', depth);
  }

  clearStencil(stencil: number): void {
    this.record('clearStencil', stencil);
  }

  clear(mask: number): void {
    this.record('clear', mask);
  }

  // ── WebGL2Context：Draw ────────────────────────────────────────

  drawArrays(mode: number, first: number, count: number): void {
    this.record('drawArrays', mode, first, count);
  }

  drawElements(mode: number, count: number, type: number, offset: number): void {
    this.record('drawElements', mode, count, type, offset);
  }

  drawArraysInstanced(
    mode: number,
    first: number,
    count: number,
    instanceCount: number,
  ): void {
    this.record('drawArraysInstanced', mode, first, count, instanceCount);
  }

  drawElementsInstanced(
    mode: number,
    count: number,
    type: number,
    offset: number,
    instanceCount: number,
  ): void {
    this.record('drawElementsInstanced', mode, count, type, offset, instanceCount);
  }

  // ── WebGL2Context：像素回读 ─────────────────────────────────────

  /**
   * 记录 readPixels 调用并把像素写入 `pixels` 视图。
   * 默认清零；可用构造选项 `readPixelsHandler` 或 `setReadPixelsHandler` 自定义。
   */
  readPixels(
    x: number,
    y: number,
    width: number,
    height: number,
    format: number,
    type: number,
    pixels: ArrayBufferView,
  ): void {
    this.record('readPixels', x, y, width, height, format, type, pixels);
    if (this.readPixelsHandler !== null) {
      this.readPixelsHandler(x, y, width, height, format, type, pixels);
      return;
    }
    const bytes = new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength);
    bytes.fill(0);
  }

  // ── WebGL2Context：查询 / 错误 / 扩展 / context 状态 ─────────────

  getParameter(pname: number): unknown {
    this.record('getParameter', pname);
    // 未配置的 pname 返回 null，但不会自动向 getError 队列压入 INVALID_ENUM；
    // 错误队列只由构造选项 / queueError 显式驱动，保证测试确定性。
    const value = this.parameters[pname];
    return value === undefined ? null : value;
  }

  getExtension(name: string): GLExtension | null {
    this.record('getExtension', name);
    if (!this.extensionNames.includes(name)) return null;
    const cached = this.extensionHandles.get(name);
    if (cached !== undefined) return cached;
    const handle = this.createHandle('extension') as GLExtension;
    this.extensionHandles.set(name, handle);
    return handle;
  }

  getSupportedExtensions(): readonly string[] | null {
    this.record('getSupportedExtensions');
    return [...this.extensionNames];
  }

  getError(): number {
    this.record('getError');
    return this.errorQueue.shift() ?? NO_ERROR;
  }

  isContextLost(): boolean {
    this.record('isContextLost');
    return this.contextLostValue;
  }

  // ── 内部 ───────────────────────────────────────────────────────

  private record(method: string, ...args: unknown[]): void {
    while (args.length > 0 && args[args.length - 1] === undefined) {
      args.pop();
    }
    this.calls.push({ method, args });
  }

  private createHandle(kind: GLObjectKind): GLObjectHandle<GLObjectKind> {
    const handle: GLObjectHandle<GLObjectKind> = { __glObjectKind: kind };
    const record: FakeGLObjectRecord = { id: this.nextObjectId, kind, handle };
    this.nextObjectId += 1;
    this.createdHandles.push(record);
    this.handleRecords.set(handle, record);
    return handle;
  }

  private markDeleted(handle: GLObjectHandle<GLObjectKind> | null): void {
    if (handle === null) return;
    if (this.handleRecords.get(handle) === undefined) return;
    if (this.deleted.has(handle)) return;
    this.deleted.add(handle);
    this.deletedHandles.push(this.handleRecords.get(handle) as FakeGLObjectRecord);
  }
}
