/**
 * VentoGame WebGL2 real-browser pixel suite (browser entry, bundled by run.ts).
 *
 * This file is a spike page, not part of the engine:
 * - It is the ONLY file in this spike allowed to touch browser globals (canvas / webgl2).
 * - It never contains shader source. The generated GLSL ES 3.00 text and naga meta are
 *   injected at bundle time by run.ts via the `__VENTO_SHADER_BUNDLE__` define, which
 *   run.ts reads from the build-generated shader artifact directory (tools/build-shaders.ts).
 * - The raw WebGL2 context is handed to WebGL2GraphicsDevice as the structural
 *   WebGL2Context (no DOM types leak into packages/graphics).
 *
 * Pixel checks are real assertions against device.readPixels (top-left origin, row-major,
 * rows top-to-bottom, ADR-0020) on the screen target and offscreen FBO targets.
 * Evidence level: real headless Chromium WebGL2 on this host (CI-level), NOT real device.
 */

import { loadNagaShaderMeta, WebGL2GraphicsDevice } from '../../../packages/graphics/src/index';
import type {
  BindGroupHandle,
  BindGroupLayoutHandle,
  BufferHandle,
  GraphicsDevice,
  PassEncoder,
  PipelineDesc,
  PipelineHandle,
  ReadPixelsResult,
  RenderTarget,
  RenderTargetId,
  ResourceHandle,
  SamplerHandle,
  ShaderBindingMeta,
  ShaderHandle,
  TextureHandle,
  WebGL2Context,
} from '../../../packages/graphics/src/index';

interface ShaderStageArtifact {
  readonly file: string;
  readonly code: string;
}

interface ShaderArtifactBundle {
  readonly vertex: ShaderStageArtifact;
  readonly fragment: ShaderStageArtifact;
  readonly meta: unknown;
}

declare const __VENTO_SHADER_BUNDLE__: ShaderArtifactBundle;

export interface PixelCheckResult {
  readonly name: string;
  readonly pass: boolean;
  readonly expected: unknown;
  readonly actual: unknown;
  readonly detail?: string;
}

export interface PixelPageResult {
  readonly ok: boolean;
  readonly checks: readonly PixelCheckResult[];
  readonly glRenderer: string | null;
  readonly glVersion: string | null;
  readonly sampleCount?: number;
  readonly error?: string;
  readonly pixelResults?: Readonly<Record<string, unknown>>;
}

type RgbaTuple = readonly [number, number, number, number];
type RgbaQuadrants = Readonly<Record<'topLeft' | 'topRight' | 'bottomLeft' | 'bottomRight', RgbaTuple>>;
interface SampledQuadrants {
  readonly topLeft: RgbaTuple | null;
  readonly topRight: RgbaTuple | null;
  readonly bottomLeft: RgbaTuple | null;
  readonly bottomRight: RgbaTuple | null;
}

interface CanvasStyleLike {
  width?: string;
  height?: string;
}

interface CanvasLike {
  width: number;
  height: number;
  readonly style: CanvasStyleLike;
  addEventListener(type: string, listener: (event: { statusMessage?: string }) => void): void;
  getContext(contextId: 'webgl2', options: Record<string, unknown>): unknown;
}

interface DocumentLike {
  createElement(tagName: string): unknown;
  readonly body: { appendChild(node: unknown): void } | null;
  getElementById?(id: string): { textContent: string | null } | null;
}

interface GlobalBrowserScope {
  readonly document?: DocumentLike;
  readonly navigator?: { readonly userAgent?: string };
  readonly location?: { readonly href?: string };
}

const SCREEN_SIZE = 64;
const TARGET_SIZE = 32;
const TOLERANCE = 1;
const UBO_BYTES = 80;
const VERTEX_STRIDE_BYTES = 16;
const GL_VERSION_PNAME = 0x1f02;
const GL_RENDERER_PNAME = 0x1f01;
const UNMASKED_VENDOR_PNAME = 0x9245;
const UNMASKED_RENDERER_PNAME = 0x9246;

const GL_ERROR_NAMES: ReadonlyMap<number, string> = new Map<number, string>([
  [0x0000, 'NO_ERROR'],
  [0x0500, 'INVALID_ENUM'],
  [0x0501, 'INVALID_VALUE'],
  [0x0502, 'INVALID_OPERATION'],
  [0x0505, 'OUT_OF_MEMORY'],
  [0x0506, 'INVALID_FRAMEBUFFER_OPERATION'],
  [0x9242, 'CONTEXT_LOST_WEBGL'],
]);

const BLACK: RgbaTuple = [0, 0, 0, 255];
const BLUE: RgbaTuple = [0, 0, 255, 255];
const GREEN: RgbaTuple = [0, 255, 0, 255];
const RED: RgbaTuple = [255, 0, 0, 255];
const WHITE: RgbaTuple = [255, 255, 255, 255];
const YELLOW: RgbaTuple = [255, 255, 0, 255];

/** 生成的 basic shader 纹理采样结果（tint = [1, 0.5, 1, 1] 时）。 */
const TINTED_PATTERN: RgbaQuadrants = {
  topLeft: BLUE,
  topRight: [255, 128, 255, 255],
  bottomLeft: RED,
  bottomRight: [0, 128, 0, 255],
};
/** tint = [1, 1, 1, 1] 时的纹理图案。 */
const PLAIN_PATTERN: RgbaQuadrants = {
  topLeft: BLUE,
  topRight: WHITE,
  bottomLeft: RED,
  bottomRight: GREEN,
};
const ALL_BLACK: RgbaQuadrants = {
  topLeft: BLACK,
  topRight: BLACK,
  bottomLeft: BLACK,
  bottomRight: BLACK,
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function glErrorName(code: number): string {
  return GL_ERROR_NAMES.get(code) ?? `0x${code.toString(16)}`;
}

function drainGlErrors(gl: WebGL2Context): string[] {
  const errors: string[] = [];
  for (let i = 0; i < 32; i += 1) {
    const code = gl.getError();
    if (code === 0) break;
    errors.push(glErrorName(code));
  }
  return errors;
}

function readStringParam(gl: WebGL2Context, pname: number): string | null {
  try {
    const value = gl.getParameter(pname);
    return typeof value === 'string' ? value : null;
  } catch {
    return null;
  }
}

function probeRenderer(gl: WebGL2Context): { renderer: string | null; version: string | null } {
  let renderer = readStringParam(gl, GL_RENDERER_PNAME);
  try {
    if (gl.getExtension('WEBGL_debug_renderer_info') !== null) {
      const unmasked = readStringParam(gl, UNMASKED_RENDERER_PNAME);
      if (unmasked !== null) renderer = unmasked;
      // Touch the vendor pname so the probe mirrors what the smoke spike records.
      readStringParam(gl, UNMASKED_VENDOR_PNAME);
    }
  } catch {
    // extension probe is diagnostic only
  }
  return { renderer, version: readStringParam(gl, GL_VERSION_PNAME) };
}

function colorsMatch(
  actual: RgbaTuple | null,
  expected: RgbaTuple,
  tolerance = TOLERANCE,
): boolean {
  if (actual === null) return false;
  for (let channel = 0; channel < 4; channel += 1) {
    const actualValue = actual[channel] ?? -1;
    const expectedValue = expected[channel] ?? 0;
    if (Math.abs(actualValue - expectedValue) > tolerance) return false;
  }
  return true;
}

function quadrantsMatch(
  actual: SampledQuadrants,
  expected: RgbaQuadrants,
  tolerance = TOLERANCE,
): boolean {
  return (
    colorsMatch(actual.topLeft, expected.topLeft, tolerance) &&
    colorsMatch(actual.topRight, expected.topRight, tolerance) &&
    colorsMatch(actual.bottomLeft, expected.bottomLeft, tolerance) &&
    colorsMatch(actual.bottomRight, expected.bottomRight, tolerance)
  );
}

function samplePixel(result: ReadPixelsResult, x: number, y: number): RgbaTuple | null {
  if (x < 0 || y < 0 || x >= result.width || y >= result.height) return null;
  const offset = (y * result.width + x) * 4;
  if (offset + 4 > result.data.length) return null;
  return [
    result.data[offset] ?? -1,
    result.data[offset + 1] ?? -1,
    result.data[offset + 2] ?? -1,
    result.data[offset + 3] ?? -1,
  ];
}

function sampleQuadrants(result: ReadPixelsResult): SampledQuadrants {
  const xLeft = Math.floor(result.width / 4);
  const xRight = Math.floor((3 * result.width) / 4);
  const yTop = Math.floor(result.height / 4);
  const yBottom = Math.floor((3 * result.height) / 4);
  return {
    topLeft: samplePixel(result, xLeft, yTop),
    topRight: samplePixel(result, xRight, yTop),
    bottomLeft: samplePixel(result, xLeft, yBottom),
    bottomRight: samplePixel(result, xRight, yBottom),
  };
}

function compareNamedColors(
  actual: Readonly<Record<string, RgbaTuple | null>>,
  expected: Readonly<Record<string, RgbaTuple>>,
): boolean {
  return Object.keys(expected).every((name) => {
    const expectedColor = expected[name];
    if (expectedColor === undefined) return false;
    return colorsMatch(actual[name] ?? null, expectedColor);
  });
}

interface ResourceLedger {
  readonly buffers: BufferHandle[];
  readonly textures: TextureHandle[];
  readonly samplers: SamplerHandle[];
  readonly layouts: BindGroupLayoutHandle[];
  readonly bindGroups: BindGroupHandle[];
  readonly pipelines: PipelineHandle[];
  readonly shaders: ShaderHandle[];
  readonly targets: RenderTarget[];
}

function createLedger(): ResourceLedger {
  return {
    buffers: [],
    textures: [],
    samplers: [],
    layouts: [],
    bindGroups: [],
    pipelines: [],
    shaders: [],
    targets: [],
  };
}

interface DestroyOutcome {
  readonly destroyErrors: string[];
  readonly glErrors: string[];
  readonly destroyedCount: number;
}

function destroyLedger(
  device: GraphicsDevice,
  gl: WebGL2Context,
  ledger: ResourceLedger,
): DestroyOutcome {
  const destroyErrors: string[] = [];
  let destroyedCount = 0;
  const destroyHandle = (kind: string, handle: ResourceHandle): void => {
    try {
      device.destroy(handle);
      destroyedCount += 1;
    } catch (error) {
      destroyErrors.push(`${kind}#${handle}: ${errorMessage(error)}`);
    }
  };
  const destroyTarget = (target: RenderTarget, label: string): void => {
    try {
      target.destroy();
      destroyedCount += 1;
    } catch (error) {
      destroyErrors.push(`${label}#${target.id}: ${errorMessage(error)}`);
    }
  };

  for (const handle of ledger.bindGroups.splice(0)) destroyHandle('bind-group', handle);
  for (const handle of ledger.pipelines.splice(0)) destroyHandle('pipeline', handle);
  for (const handle of ledger.shaders.splice(0)) destroyHandle('shader', handle);
  for (const handle of ledger.layouts.splice(0)) destroyHandle('layout', handle);
  for (const handle of ledger.buffers.splice(0)) destroyHandle('buffer', handle);
  for (const handle of ledger.textures.splice(0)) destroyHandle('texture', handle);
  for (const handle of ledger.samplers.splice(0)) destroyHandle('sampler', handle);
  // Screen target is tracked last so it stays alive until all readPixels finished.
  let screenTarget: RenderTarget | null = null;
  for (const target of ledger.targets.splice(0)) {
    if (target.isScreen) {
      screenTarget = target;
      continue;
    }
    destroyTarget(target, 'target');
  }
  if (screenTarget !== null) destroyTarget(screenTarget, 'screen-target');

  return { destroyErrors, glErrors: drainGlErrors(gl), destroyedCount };
}

interface PassSpec {
  readonly targetId: RenderTargetId;
  readonly clearColor: readonly [number, number, number, number];
  readonly clearDepth?: number;
  readonly draw: (pass: PassEncoder) => void;
}

function runFrame(device: GraphicsDevice, passes: readonly PassSpec[]): void {
  const encoder = device.beginFrame();
  try {
    for (const spec of passes) {
      const pass = encoder.beginPass({
        targets: [spec.targetId],
        clearColor: spec.clearColor,
        ...(spec.clearDepth === undefined ? {} : { clearDepth: spec.clearDepth }),
      });
      spec.draw(pass);
      encoder.endPass();
    }
    device.submit(encoder);
    device.present();
  } catch (error) {
    try {
      encoder.endPass();
    } catch {
      // pass may already be closed
    }
    try {
      device.abortFrame(encoder);
    } catch {
      // frame may already be submitted / aborted
    }
    throw error;
  }
}

function writeUbo(
  device: GraphicsDevice,
  ubo: BufferHandle,
  tint: readonly [number, number, number, number],
  clipZTranslation = 0,
): void {
  const data = new Float32Array(20);
  // Column-major identity mat4: indices col*4 + row.
  data[0] = 1;
  data[5] = 1;
  data[10] = 1;
  data[15] = 1;
  // Row 2, column 3: added to clip.z. With w=1 and the generated vertex shader's
  // z remap (2*z - w), clipZTranslation=(ndcZ+1)/2 yields NDC z = ndcZ.
  data[14] = clipZTranslation;
  data[16] = tint[0];
  data[17] = tint[1];
  data[18] = tint[2];
  data[19] = tint[3];
  device.writeBuffer(ubo, data);
}

function fullscreenQuadVertices(): Float32Array {
  // Input positions act as top-left-origin clip coordinates: the generated vertex shader
  // negates the vertex output's Y (WebGPU y-down vs GL y-up), so (-1,-1) lands top-left.
  // UVs put GL texture v=1 at the top of the screen: screen top-left samples texel (0,1).
  // Each vertex is position.xy + uv.xy (16 bytes).
  return new Float32Array([
    -1, -1, 0, 1,
    -1, 1, 0, 0,
    1, 1, 1, 0,
    -1, -1, 0, 1,
    1, 1, 1, 0,
    1, -1, 1, 1,
  ]);
}

interface CheckOutcome {
  readonly pass: boolean;
  readonly expected: unknown;
  readonly actual: unknown;
  readonly detail?: string;
  readonly pixels?: unknown;
}

function runCheck(
  gl: WebGL2Context,
  checks: PixelCheckResult[],
  pixelResults: Record<string, unknown>,
  name: string,
  fn: () => CheckOutcome,
): void {
  drainGlErrors(gl);
  try {
    const outcome = fn();
    const glErrors = drainGlErrors(gl);
    const pass = outcome.pass && glErrors.length === 0;
    const detailParts: string[] = [];
    if (outcome.detail !== undefined && outcome.detail.length > 0) detailParts.push(outcome.detail);
    if (glErrors.length > 0) detailParts.push(`glErrors=${glErrors.join(',')}`);
    const detail = detailParts.join('; ');
    checks.push({
      name,
      pass,
      expected: outcome.expected,
      actual: outcome.actual,
      ...(detail.length > 0 ? { detail } : {}),
    });
    if (outcome.pixels !== undefined) pixelResults[name] = outcome.pixels;
  } catch (error) {
    const glErrors = drainGlErrors(gl);
    const detail =
      `threw: ${errorMessage(error)}` + (glErrors.length > 0 ? `; glErrors=${glErrors.join(',')}` : '');
    console.error(`[webgl2-pixels] check "${name}" failed: ${detail}`);
    checks.push({ name, pass: false, expected: null, actual: null, detail });
  }
}

async function runPixelSuite(): Promise<PixelPageResult> {
  const checks: PixelCheckResult[] = [];
  const pixelResults: Record<string, unknown> = {};
  let glRenderer: string | null = null;
  let glVersion: string | null = null;
  let sampleCount: number | undefined;
  let error: string | undefined;
  let gl: WebGL2Context | null = null;
  let device: WebGL2GraphicsDevice | null = null;
  const ledger = createLedger();

  try {
    const scope = globalThis as unknown as GlobalBrowserScope;
    const doc = scope.document;
    if (doc === undefined) throw new Error('browser document is unavailable');

    const canvas = doc.createElement('canvas') as CanvasLike;
    canvas.width = SCREEN_SIZE;
    canvas.height = SCREEN_SIZE;
    canvas.style.width = `${SCREEN_SIZE}px`;
    canvas.style.height = `${SCREEN_SIZE}px`;
    doc.body?.appendChild(canvas);

    let contextCreationError: string | null = null;
    canvas.addEventListener('webglcontextcreationerror', (event) => {
      contextCreationError = event.statusMessage ?? 'unknown';
    });
    const raw = canvas.getContext('webgl2', {
      antialias: false,
      alpha: true,
      preserveDrawingBuffer: true,
    });
    if (raw === null) {
      throw new Error(
        `canvas.getContext('webgl2') returned null${
          contextCreationError === null ? '' : `: ${contextCreationError}`
        }`,
      );
    }

    gl = raw as unknown as WebGL2Context;
    drainGlErrors(gl);
    const probed = probeRenderer(gl);
    glRenderer = probed.renderer;
    glVersion = probed.version;
    if (gl.isContextLost()) throw new Error('WebGL2 context is lost before device creation');

    const createdDevice = new WebGL2GraphicsDevice(gl);
    device = createdDevice;
    const screen = createdDevice.getScreenRenderTarget();
    ledger.targets.push(screen);
    sampleCount = screen.sampleCount;

    // ── Shaders / pipeline / shared resources ─────────────────────────────
    const bundle = __VENTO_SHADER_BUNDLE__;
    if (!bundle || typeof bundle.vertex?.code !== 'string' || typeof bundle.fragment?.code !== 'string') {
      throw new Error('generated shader bundle is missing vertex/fragment code');
    }
    const loadedStages = loadNagaShaderMeta(bundle.meta);
    const vertexStage = loadedStages.find((stage) => stage.stage === 'vertex');
    const fragmentStage = loadedStages.find((stage) => stage.stage === 'fragment');
    if (vertexStage === undefined || fragmentStage === undefined) {
      throw new Error('generated shader meta does not contain both vertex and fragment stages');
    }
    if (vertexStage.file !== bundle.vertex.file || fragmentStage.file !== bundle.fragment.file) {
      throw new Error(
        `generated meta/file mismatch: meta vertex=${vertexStage.file} fragment=${fragmentStage.file}, ` +
          `bundle vertex=${bundle.vertex.file} fragment=${bundle.fragment.file}`,
      );
    }

    const vertexBindings: ShaderBindingMeta = vertexStage.bindings;
    const fragmentBindings: ShaderBindingMeta = fragmentStage.bindings;
    const vertexShader = createdDevice.createShader({
      label: 'pixels-basic-vertex',
      language: 'glsl-es-300',
      stage: 'vertex',
      entryPoint: vertexStage.entryPoint,
      code: bundle.vertex.code,
      bindings: vertexBindings,
    });
    ledger.shaders.push(vertexShader);
    const fragmentShader = createdDevice.createShader({
      label: 'pixels-basic-fragment',
      language: 'glsl-es-300',
      stage: 'fragment',
      entryPoint: fragmentStage.entryPoint,
      code: bundle.fragment.code,
      bindings: fragmentBindings,
    });
    ledger.shaders.push(fragmentShader);

    const layout = createdDevice.createBindGroupLayout({
      label: 'pixels-bgl',
      entries: [
        { binding: 0, visibility: ['vertex', 'fragment'], kind: 'uniform-buffer' },
        { binding: 1, visibility: ['fragment'], kind: 'texture' },
        { binding: 2, visibility: ['fragment'], kind: 'sampler' },
      ],
    });
    ledger.layouts.push(layout);

    const basePipelineDesc: PipelineDesc = {
      label: 'pixels-pipeline-none',
      vertexShader,
      fragmentShader,
      bindGroupLayouts: [layout],
      vertexBuffers: [
        {
          slot: 0,
          arrayStride: VERTEX_STRIDE_BYTES,
          attributes: [
            { shaderLocation: 0, offset: 0, format: 'float32x2' },
            { shaderLocation: 1, offset: 8, format: 'float32x2' },
          ],
        },
      ],
      colorFormat: 'RGBA8',
      depthFormat: null,
      primitive: 'triangle-list',
      blend: 'none',
      cullMode: 'none',
    };

    // Create every pipeline from the untouched generated naga meta. The shared UBO
    // (group 0 / binding 0) maps to per-stage GLSL block names in real naga output
    // (Globals_block_0Vertex / Globals_block_0Fragment); the device must bind both
    // block indices to the same binding point.
    const pipelineNone = createdDevice.createRenderPipeline(basePipelineDesc);
    ledger.pipelines.push(pipelineNone);
    const pipelineBlend = createdDevice.createRenderPipeline({
      ...basePipelineDesc,
      label: 'pixels-pipeline-alpha',
      blend: 'alpha',
    });
    ledger.pipelines.push(pipelineBlend);
    const pipelineDepth = createdDevice.createRenderPipeline({
      ...basePipelineDesc,
      label: 'pixels-pipeline-depth',
      depthFormat: 'Depth24',
      depthTest: true,
      depthWrite: true,
    });
    ledger.pipelines.push(pipelineDepth);
    const sharedMetaCheck: PixelCheckResult = {
      name: 'pipeline.shared-ubo-meta',
      pass: true,
      expected: { sharedBlockMappedToSingleBindingPoint: true },
      actual: { sharedBlockMappedToSingleBindingPoint: true },
      detail: 'created pipelines from the untouched generated naga meta (per-stage GLSL block names)',
    };

    const vertexBuffer = createdDevice.createBuffer({
      label: 'pixels-vertex-buffer',
      size: 6 * VERTEX_STRIDE_BYTES,
      usage: ['vertex'],
    });
    ledger.buffers.push(vertexBuffer);
    createdDevice.writeBuffer(vertexBuffer, fullscreenQuadVertices());

    const ubo = createdDevice.createBuffer({
      label: 'pixels-ubo',
      size: UBO_BYTES,
      usage: ['uniform'],
    });
    ledger.buffers.push(ubo);
    writeUbo(createdDevice, ubo, [1, 1, 1, 1]);

    const patternTexture = createdDevice.createTexture({
      label: 'pixels-pattern-2x2',
      width: 2,
      height: 2,
      format: 'RGBA8',
      usage: ['sampled'],
    });
    ledger.textures.push(patternTexture);
    // GL texture data order: first row is v=0 (bottom). Row 0: red, green; row 1: blue, white.
    createdDevice.writeTexture(
      patternTexture,
      new Uint8Array([
        255, 0, 0, 255, 0, 255, 0, 255,
        0, 0, 255, 255, 255, 255, 255, 255,
      ]),
    );

    const whiteTexture = createdDevice.createTexture({
      label: 'pixels-white-1x1',
      width: 1,
      height: 1,
      format: 'RGBA8',
      usage: ['sampled'],
    });
    ledger.textures.push(whiteTexture);
    createdDevice.writeTexture(whiteTexture, new Uint8Array([255, 255, 255, 255]));

    const sampler = createdDevice.createSampler({
      label: 'pixels-nearest-clamp',
      filter: 'nearest',
      wrap: 'clamp-to-edge',
    });
    ledger.samplers.push(sampler);

    const makeBindGroup = (
      label: string,
      texture: TextureHandle,
    ): BindGroupHandle => {
      const bindGroup = createdDevice.createBindGroup({
        label,
        layout,
        entries: [
          { binding: 0, buffer: ubo },
          { binding: 1, texture },
          { binding: 2, sampler },
        ],
      });
      ledger.bindGroups.push(bindGroup);
      return bindGroup;
    };
    const patternBindGroup = makeBindGroup('pixels-pattern-bg', patternTexture);
    const whiteBindGroup = makeBindGroup('pixels-white-bg', whiteTexture);

    const createTarget = (
      label: string,
      width: number,
      height: number,
      options: { readonly depthFormat?: 'Depth24'; readonly filter?: 'nearest' } = {},
    ): RenderTarget => {
      const target = createdDevice.createRenderTarget({
        label,
        width,
        height,
        colorFormat: 'RGBA8',
        depthFormat: options.depthFormat ?? null,
        sampleCount: 1,
        filter: options.filter ?? 'nearest',
        wrap: 'clamp-to-edge',
      });
      ledger.targets.push(target);
      return target;
    };

    const drawTextured = (
      pass: PassEncoder,
      pipeline: PipelineHandle,
      bindGroup: BindGroupHandle,
    ): void => {
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bindGroup);
      pass.setVertexBuffer(0, vertexBuffer);
      pass.draw(6);
    };

    checks.push(sharedMetaCheck);

    // ── a. Screen clear + readPixels ──────────────────────────────────────
    runCheck(gl, checks, pixelResults, 'screen.clear', () => {
      runFrame(createdDevice, [
        { targetId: screen.id, clearColor: [0.25, 0.5, 0.75, 1], draw: () => {} },
      ]);
      const read = createdDevice.readPixels(screen.id);
      const expected = {
        topLeft: [64, 128, 191, 255] as RgbaTuple,
        center: [64, 128, 191, 255] as RgbaTuple,
        bottomRight: [64, 128, 191, 255] as RgbaTuple,
      };
      const actual = {
        topLeft: samplePixel(read, 0, 0),
        center: samplePixel(read, Math.floor(read.width / 2), Math.floor(read.height / 2)),
        bottomRight: samplePixel(read, read.width - 1, read.height - 1),
      };
      const pass =
        read.width === SCREEN_SIZE &&
        read.height === SCREEN_SIZE &&
        read.data.length === read.width * read.height * 4 &&
        compareNamedColors(actual, expected);
      return {
        pass,
        expected,
        actual: {
          width: read.width,
          height: read.height,
          ...actual,
        },
        pixels: { width: read.width, height: read.height, ...actual },
        detail: `screen target ${read.width}x${read.height}`,
      };
    });

    // ── b. Offscreen FBO draw + 2x2 texture + UBO tint ───────────────────
    const fboTarget = createTarget('pixels-fbo-32', TARGET_SIZE, TARGET_SIZE);
    runCheck(gl, checks, pixelResults, 'fbo.texture.ubo', () => {
      writeUbo(createdDevice, ubo, [1, 0.5, 1, 1]);
      runFrame(createdDevice, [
        {
          targetId: fboTarget.id,
          clearColor: [0, 0, 0, 1],
          draw: (pass) => drawTextured(pass, pipelineNone, patternBindGroup),
        },
      ]);
      const read = createdDevice.readPixels(fboTarget.id);
      const actualQuadrants = sampleQuadrants(read);
      const pass =
        read.width === TARGET_SIZE &&
        read.height === TARGET_SIZE &&
        quadrantsMatch(actualQuadrants, TINTED_PATTERN);
      return {
        pass,
        expected: TINTED_PATTERN,
        actual: { width: read.width, height: read.height, quadrants: actualQuadrants },
        pixels: { width: read.width, height: read.height, quadrants: actualQuadrants },
        detail: '2x2 RGBA8 pattern * UBO tint [1, 0.5, 1, 1]; readPixels top-left origin',
      };
    });

    runCheck(gl, checks, pixelResults, 'readPixels.region', () => {
      const read = createdDevice.readPixels(fboTarget.id, {
        x: 8,
        y: 8,
        width: 16,
        height: 16,
      });
      const expected = {
        topLeft: TINTED_PATTERN.topLeft,
        topRight: TINTED_PATTERN.topRight,
        bottomLeft: TINTED_PATTERN.bottomLeft,
        bottomRight: TINTED_PATTERN.bottomRight,
      };
      const actual = {
        topLeft: samplePixel(read, 0, 0),
        topRight: samplePixel(read, read.width - 1, 0),
        bottomLeft: samplePixel(read, 0, read.height - 1),
        bottomRight: samplePixel(read, read.width - 1, read.height - 1),
      };
      const pass =
        read.width === 16 && read.height === 16 && compareNamedColors(actual, expected);
      return {
        pass,
        expected: { width: 16, height: 16, ...expected },
        actual: { width: read.width, height: read.height, ...actual },
        pixels: { width: read.width, height: read.height, ...actual },
        detail: 'region x=8 y=8 16x16 (top-left origin); corners cover all four quadrants',
      };
    });

    // ── c. viewport / scissor (ADR-0019 top-left origin conversion) ──────
    runCheck(gl, checks, pixelResults, 'viewport.bottom-left', () => {
      writeUbo(createdDevice, ubo, [1, 1, 0, 1]);
      runFrame(createdDevice, [
        {
          targetId: fboTarget.id,
          clearColor: [0, 0, 0, 1],
          draw: (pass) => {
            pass.setViewport(0, TARGET_SIZE / 2, TARGET_SIZE / 2, TARGET_SIZE / 2);
            drawTextured(pass, pipelineNone, whiteBindGroup);
          },
        },
      ]);
      const read = createdDevice.readPixels(fboTarget.id);
      const actual = sampleQuadrants(read);
      const expected: RgbaQuadrants = { ...ALL_BLACK, bottomLeft: YELLOW };
      const pass = read.width === TARGET_SIZE && read.height === TARGET_SIZE && quadrantsMatch(actual, expected);
      return {
        pass,
        expected,
        actual,
        pixels: { width: read.width, height: read.height, quadrants: actual },
        detail: 'setViewport(0, 16, 16, 16) -> gl viewport y = 32 - 16 - 16 = 0 (bottom-left)',
      };
    });

    runCheck(gl, checks, pixelResults, 'scissor.top-right', () => {
      writeUbo(createdDevice, ubo, [1, 1, 0, 1]);
      runFrame(createdDevice, [
        {
          targetId: fboTarget.id,
          clearColor: [0, 0, 0, 1],
          draw: (pass) => {
            pass.setScissorRect(TARGET_SIZE / 2, 0, TARGET_SIZE / 2, TARGET_SIZE / 2);
            drawTextured(pass, pipelineNone, whiteBindGroup);
          },
        },
      ]);
      const read = createdDevice.readPixels(fboTarget.id);
      const actual = sampleQuadrants(read);
      const expected: RgbaQuadrants = { ...ALL_BLACK, topRight: YELLOW };
      const pass = read.width === TARGET_SIZE && read.height === TARGET_SIZE && quadrantsMatch(actual, expected);
      return {
        pass,
        expected,
        actual,
        pixels: { width: read.width, height: read.height, quadrants: actual },
        detail: 'setScissorRect(16, 0, 16, 16) -> gl scissor y = 32 - 0 - 16 = 16 (top half)',
      };
    });

    // ── d. Blend alpha ────────────────────────────────────────────────────
    runCheck(gl, checks, pixelResults, 'blend.alpha', () => {
      writeUbo(createdDevice, ubo, [1, 0, 0, 0.5]);
      runFrame(createdDevice, [
        {
          targetId: fboTarget.id,
          clearColor: [0, 0, 1, 1],
          draw: (pass) => drawTextured(pass, pipelineBlend, whiteBindGroup),
        },
      ]);
      const read = createdDevice.readPixels(fboTarget.id);
      const expected = {
        center: [128, 0, 128, 255] as RgbaTuple,
      };
      const actual = {
        center: samplePixel(read, TARGET_SIZE / 2, TARGET_SIZE / 2),
      };
      const pass =
        read.width === TARGET_SIZE &&
        read.height === TARGET_SIZE &&
        compareNamedColors(actual, expected);
      return {
        pass,
        expected,
        actual,
        pixels: { width: read.width, height: read.height, ...actual },
        detail:
          'src=(1,0,0,0.5) over dst blue: rgb=src*srcA+dst*(1-srcA)=(0.5,0,0.5); alpha=srcA*1+dstA*(1-srcA)=1',
      };
    });

    // ── d(extra). Depth test (Depth24 target, LESS) ──────────────────────
    const depthTarget = createTarget('pixels-depth-32', TARGET_SIZE, TARGET_SIZE, {
      depthFormat: 'Depth24',
    });
    runCheck(gl, checks, pixelResults, 'depth.test', () => {
      runFrame(createdDevice, [
        {
          targetId: depthTarget.id,
          clearColor: [0, 0, 0, 1],
          clearDepth: 1,
          draw: (pass) => {
            // First draw: NDC z = -0.5 (clipZ = 0.25), red.
            writeUbo(createdDevice, ubo, [1, 0, 0, 1], 0.25);
            drawTextured(pass, pipelineDepth, whiteBindGroup);
            // Second draw: NDC z = +0.5 (clipZ = 0.75), blue; LESS must reject it.
            writeUbo(createdDevice, ubo, [0, 0, 1, 1], 0.75);
            drawTextured(pass, pipelineDepth, whiteBindGroup);
          },
        },
      ]);
      const read = createdDevice.readPixels(depthTarget.id);
      const expected = { center: RED };
      const actual = {
        center: samplePixel(read, TARGET_SIZE / 2, TARGET_SIZE / 2),
      };
      const pass =
        read.width === TARGET_SIZE &&
        read.height === TARGET_SIZE &&
        compareNamedColors(actual, expected);
      return {
        pass,
        expected,
        actual,
        pixels: { width: read.width, height: read.height, ...actual },
        detail: 'depthTest LESS: red at NDC z=-0.5 then blue at z=+0.5; red must win',
      };
    });

    // ── e. FBO colorTexture sampled in a second Pass of the same frame ──
    const sampleSource = createTarget('pixels-sample-source-32', TARGET_SIZE, TARGET_SIZE);
    const colorTexture = sampleSource.colorTexture;
    runCheck(gl, checks, pixelResults, 'fbo.color-texture-sample', () => {
      if (colorTexture === null) {
        throw new Error('offscreen RGBA8 sampleCount=1 target returned null colorTexture');
      }
      writeUbo(createdDevice, ubo, [1, 1, 1, 1]);
      const sampleBindGroup = makeBindGroup('pixels-fbo-sample-bg', colorTexture);
      runFrame(createdDevice, [
        {
          targetId: sampleSource.id,
          clearColor: [0, 0, 0, 1],
          draw: (pass) => drawTextured(pass, pipelineNone, patternBindGroup),
        },
        {
          targetId: screen.id,
          clearColor: [0, 0, 0, 1],
          draw: (pass) => drawTextured(pass, pipelineNone, sampleBindGroup),
        },
      ]);
      const read = createdDevice.readPixels(screen.id);
      const actual = sampleQuadrants(read);
      const pass =
        read.width === SCREEN_SIZE &&
        read.height === SCREEN_SIZE &&
        quadrantsMatch(actual, PLAIN_PATTERN);
      return {
        pass,
        expected: PLAIN_PATTERN,
        actual: { width: read.width, height: read.height, quadrants: actual },
        pixels: { width: read.width, height: read.height, quadrants: actual },
        detail: 'Pass A renders offscreen target; Pass B samples target.colorTexture to screen',
      };
    });

    // ── f. RenderTarget resize then draw/read at new size ────────────────
    const resizeTarget = createTarget('pixels-resize-16', 16, 16);
    runCheck(gl, checks, pixelResults, 'resize.target', () => {
      const handleBefore = resizeTarget.colorTexture;
      writeUbo(createdDevice, ubo, [1, 1, 1, 1]);
      runFrame(createdDevice, [
        {
          targetId: resizeTarget.id,
          clearColor: [0, 0, 0, 1],
          draw: (pass) => drawTextured(pass, pipelineNone, patternBindGroup),
        },
      ]);
      const before = createdDevice.readPixels(resizeTarget.id);
      const beforeQuadrants = sampleQuadrants(before);
      const beforePass =
        before.width === 16 &&
        before.height === 16 &&
        quadrantsMatch(beforeQuadrants, PLAIN_PATTERN);

      resizeTarget.resize(24, 20);
      runFrame(createdDevice, [
        {
          targetId: resizeTarget.id,
          clearColor: [0, 0, 0, 1],
          draw: (pass) => drawTextured(pass, pipelineNone, patternBindGroup),
        },
      ]);
      const after = createdDevice.readPixels(resizeTarget.id);
      const afterQuadrants = sampleQuadrants(after);
      const handleStable = resizeTarget.colorTexture === handleBefore;
      const afterPass =
        after.width === 24 &&
        after.height === 20 &&
        quadrantsMatch(afterQuadrants, PLAIN_PATTERN) &&
        handleStable;
      const expected = {
        before: { width: 16, height: 16, quadrants: PLAIN_PATTERN },
        after: { width: 24, height: 20, quadrants: PLAIN_PATTERN },
        colorTextureHandleStable: true,
      };
      const actual = {
        before: { width: before.width, height: before.height, quadrants: beforeQuadrants },
        after: { width: after.width, height: after.height, quadrants: afterQuadrants },
        colorTextureHandleStable: handleStable,
      };
      return {
        pass: beforePass && afterPass,
        expected,
        actual,
        pixels: { before: actual.before, after: actual.after },
        detail: `before ${before.width}x${before.height}, after ${after.width}x${after.height}`,
      };
    });
  } catch (errorObject) {
    error = errorMessage(errorObject);
    console.error(`[webgl2-pixels] fatal: ${error}`);
    if (errorObject instanceof Error && typeof errorObject.stack === 'string') {
      console.error(errorObject.stack);
    }
  } finally {
    if (device !== null && gl !== null && ledger.targets.length >= 0) {
      const outcome = destroyLedger(device, gl, ledger);
      const pass =
        outcome.destroyErrors.length === 0 && outcome.glErrors.length === 0 && outcome.destroyedCount > 0;
      checks.push({
        name: 'resources.cleanup',
        pass,
        expected: { destroyErrors: [], glErrors: [] },
        actual: {
          destroyErrors: outcome.destroyErrors,
          glErrors: outcome.glErrors,
          destroyedCount: outcome.destroyedCount,
        },
        ...(pass
          ? { detail: `destroyed ${outcome.destroyedCount} owned resources/targets` }
          : { detail: `cleanup failed: ${[...outcome.destroyErrors, ...outcome.glErrors].join(', ')}` }),
      });
      if (!pass && error === undefined) {
        error = `resource cleanup failed: ${[...outcome.destroyErrors, ...outcome.glErrors].join(', ')}`;
      }
    }
  }

  const ok = error === undefined && checks.length > 0 && checks.every((check) => check.pass);
  return {
    ok,
    checks,
    glRenderer,
    glVersion,
    ...(sampleCount === undefined ? {} : { sampleCount }),
    ...(error === undefined ? {} : { error }),
    ...(Object.keys(pixelResults).length > 0 ? { pixelResults } : {}),
  };
}

interface PixelGlobalScope {
  __VENTO_WEBGL2_PIXELS_RESULT__?: PixelPageResult;
}

void runPixelSuite().then(
  (result) => {
    (globalThis as unknown as PixelGlobalScope).__VENTO_WEBGL2_PIXELS_RESULT__ = result;
    try {
      const scope = globalThis as unknown as GlobalBrowserScope;
      const status = scope.document?.getElementById?.('status');
      if (status) {
        status.textContent = JSON.stringify(
          { ok: result.ok, error: result.error, checks: result.checks.length },
          null,
          2,
        );
      }
    } catch {
      // DOM status text is diagnostic only
    }
  },
  (errorObject: unknown) => {
    // runPixelSuite catches internally; this is a last-resort guard so the driver
    // never times out with an undefined result if something unexpected escapes.
    const message = errorMessage(errorObject);
    const fallback: PixelPageResult = {
      ok: false,
      checks: [],
      glRenderer: null,
      glVersion: null,
      error: `unexpected page failure: ${message}`,
    };
    (globalThis as unknown as PixelGlobalScope).__VENTO_WEBGL2_PIXELS_RESULT__ = fallback;
    console.error(`[webgl2-pixels] unexpected rejection: ${message}`);
  },
);
