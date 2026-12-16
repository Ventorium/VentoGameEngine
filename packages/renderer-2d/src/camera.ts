/**
 * 2D 正交相机（ADR-0022 §2）。
 *
 * 坐标约定：
 * - 世界坐标 x 向右、y 向下；默认 1 世界单位 = 1 逻辑像素（zoom = 1）。
 * - 屏幕 / 目标坐标左上原点（与 ADR-0019 viewport / ADR-0020 readPixels 一致）。
 * - `position` 是视口中心对应的世界点；`rotation` 单位弧度，公式唯一固定：
 *
 *   ```text
 *   dx = worldX - position.x
 *   dy = worldY - position.y
 *   c = cos(rotation), s = sin(rotation)
 *   viewX = c * dx + s * dy
 *   viewY = -s * dx + c * dy
 *   screenX = viewportWidth / 2 + viewX * zoom
 *   screenY = viewportHeight / 2 + viewY * zoom
 *   ```
 *
 * `getViewProjectionMatrix()` 返回列主序 mat4，直接把世界点映射到 clip 空间
 * （`clip.x = viewX * zoom * 2 / viewportWidth`、`clip.y = -viewY * zoom * 2 / viewportHeight`、
 * `clip.w = 1`、`clip.z = 0`）。
 *
 * 所有非法参数（非有限数字、非正视口、zoom <= 0 等）都由
 * `EngineError('INVALID_ARGUMENT')` 拒绝并带 hint，不静默 clamp。
 */

import { assertFiniteNumber, assertPositiveFinite, invalidArgument, isRecord } from './validation';

export interface Camera2DPosition {
  readonly x: number;
  readonly y: number;
}

export interface Camera2DBounds {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

export interface OrthographicCamera2DOptions {
  /** 视口中心的世界点；缺省 `{ x: 0, y: 0 }`。 */
  readonly position?: Camera2DPosition;
  /** 缩放倍率，必须 > 0；缺省 1。 */
  readonly zoom?: number;
  /** 弧度；缺省 0。 */
  readonly rotation?: number;
  /** 视口宽度（逻辑像素，> 0）；缺省 1280。 */
  readonly viewportWidth?: number;
  /** 视口高度（逻辑像素，> 0）；缺省 720。 */
  readonly viewportHeight?: number;
}

const DEFAULT_VIEWPORT_WIDTH = 1280;
const DEFAULT_VIEWPORT_HEIGHT = 720;

const POSITION_HINT = '传入 { x, y } 且两个分量都是有限数字（世界单位）';
const ZOOM_HINT = 'zoom 必须是 > 0 的有限数字；不要传 0 / 负数 / NaN / Infinity';
const ROTATION_HINT = 'rotation 是弧度制的有限数字（例如 Math.PI / 2）';
const VIEWPORT_HINT = 'viewportWidth / viewportHeight 必须是 > 0 的有限逻辑像素';
const COORD_HINT = '世界 / 屏幕坐标必须是有限数字';

function readPosition(value: unknown, what: string): Camera2DPosition {
  if (!isRecord(value)) {
    invalidArgument(`${what} 必须是 { x, y } 对象`, POSITION_HINT);
  }
  const x = assertFiniteNumber(value.x, `${what}.x`, POSITION_HINT);
  const y = assertFiniteNumber(value.y, `${what}.y`, POSITION_HINT);
  return { x, y };
}

export class OrthographicCamera2D {
  private positionX = 0;
  private positionY = 0;
  private zoomValue = 1;
  private rotationValue = 0;
  private viewportWidthValue: number;
  private viewportHeightValue: number;

  constructor(options: OrthographicCamera2DOptions = {}) {
    if (!isRecord(options)) {
      invalidArgument('OrthographicCamera2D 构造参数必须是对象', '传入 { position?, zoom?, rotation?, viewportWidth?, viewportHeight? }');
    }
    const raw = options as Readonly<Record<string, unknown>>;
    const width = raw['viewportWidth'] ?? DEFAULT_VIEWPORT_WIDTH;
    const height = raw['viewportHeight'] ?? DEFAULT_VIEWPORT_HEIGHT;
    const zoom = raw['zoom'] ?? 1;
    const rotation = raw['rotation'] ?? 0;
    const position = raw['position'] === undefined ? { x: 0, y: 0 } : readPosition(raw['position'], 'camera.position');

    // 全部校验通过后再写入，避免构造失败留下半初始化状态。
    const validatedWidth = assertPositiveFinite(width, 'camera.viewportWidth', VIEWPORT_HINT);
    const validatedHeight = assertPositiveFinite(height, 'camera.viewportHeight', VIEWPORT_HINT);
    const validatedZoom = assertPositiveFinite(zoom, 'camera.zoom', ZOOM_HINT);
    const validatedRotation = assertFiniteNumber(rotation, 'camera.rotation', ROTATION_HINT);

    this.viewportWidthValue = validatedWidth;
    this.viewportHeightValue = validatedHeight;
    this.zoomValue = validatedZoom;
    this.rotationValue = validatedRotation;
    this.positionX = position.x;
    this.positionY = position.y;
  }

  /** 视口中心的世界点。赋值时会校验有限数字。 */
  get position(): Camera2DPosition {
    return { x: this.positionX, y: this.positionY };
  }

  set position(value: Camera2DPosition) {
    const next = readPosition(value, 'camera.position');
    this.positionX = next.x;
    this.positionY = next.y;
  }

  /** 缩放倍率（> 0）。 */
  get zoom(): number {
    return this.zoomValue;
  }

  set zoom(value: number) {
    this.zoomValue = assertPositiveFinite(value, 'camera.zoom', ZOOM_HINT);
  }

  /** 相机旋转弧度。 */
  get rotation(): number {
    return this.rotationValue;
  }

  set rotation(value: number) {
    this.rotationValue = assertFiniteNumber(value, 'camera.rotation', ROTATION_HINT);
  }

  /** 视口宽度（正逻辑像素）。 */
  get viewportWidth(): number {
    return this.viewportWidthValue;
  }

  set viewportWidth(value: number) {
    this.viewportWidthValue = assertPositiveFinite(value, 'camera.viewportWidth', VIEWPORT_HINT);
  }

  /** 视口高度（正逻辑像素）。 */
  get viewportHeight(): number {
    return this.viewportHeightValue;
  }

  set viewportHeight(value: number) {
    this.viewportHeightValue = assertPositiveFinite(value, 'camera.viewportHeight', VIEWPORT_HINT);
  }

  /** 设置视口中心的世界坐标。 */
  setPosition(x: number, y: number): void {
    const validatedX = assertFiniteNumber(x, 'camera.position.x', POSITION_HINT);
    const validatedY = assertFiniteNumber(y, 'camera.position.y', POSITION_HINT);
    this.positionX = validatedX;
    this.positionY = validatedY;
  }

  /** 设置缩放倍率（> 0）。 */
  setZoom(zoom: number): void {
    this.zoomValue = assertPositiveFinite(zoom, 'camera.zoom', ZOOM_HINT);
  }

  /** 设置旋转弧度。 */
  setRotation(rotation: number): void {
    this.rotationValue = assertFiniteNumber(rotation, 'camera.rotation', ROTATION_HINT);
  }

  /** 同时更新视口宽高；任一非法时不修改当前视口。 */
  resize(width: number, height: number): void {
    const validatedWidth = assertPositiveFinite(width, 'camera.resize.width', VIEWPORT_HINT);
    const validatedHeight = assertPositiveFinite(height, 'camera.resize.height', VIEWPORT_HINT);
    this.viewportWidthValue = validatedWidth;
    this.viewportHeightValue = validatedHeight;
  }

  /**
   * 世界点 → 屏幕坐标（左上原点，逻辑像素）。
   */
  worldToScreen(worldX: number, worldY: number): Camera2DPosition {
    const x = assertFiniteNumber(worldX, 'worldToScreen.worldX', COORD_HINT);
    const y = assertFiniteNumber(worldY, 'worldToScreen.worldY', COORD_HINT);
    const dx = x - this.positionX;
    const dy = y - this.positionY;
    const c = Math.cos(this.rotationValue);
    const s = Math.sin(this.rotationValue);
    const viewX = c * dx + s * dy;
    const viewY = -s * dx + c * dy;
    return {
      x: this.viewportWidthValue / 2 + viewX * this.zoomValue,
      y: this.viewportHeightValue / 2 + viewY * this.zoomValue,
    };
  }

  /**
   * 屏幕坐标（左上原点，逻辑像素）→ 世界点。与 `worldToScreen` 严格互逆。
   */
  screenToWorld(screenX: number, screenY: number): Camera2DPosition {
    const x = assertFiniteNumber(screenX, 'screenToWorld.screenX', COORD_HINT);
    const y = assertFiniteNumber(screenY, 'screenToWorld.screenY', COORD_HINT);
    const viewX = (x - this.viewportWidthValue / 2) / this.zoomValue;
    const viewY = (y - this.viewportHeightValue / 2) / this.zoomValue;
    const c = Math.cos(this.rotationValue);
    const s = Math.sin(this.rotationValue);
    const dx = c * viewX - s * viewY;
    const dy = s * viewX + c * viewY;
    return {
      x: this.positionX + dx,
      y: this.positionY + dy,
    };
  }

  /**
   * 当前视口四角反变换后的世界 AABB（考虑旋转）。
   */
  getVisibleBounds(): Camera2DBounds {
    const width = this.viewportWidthValue;
    const height = this.viewportHeightValue;
    const corners: readonly Camera2DPosition[] = [
      this.screenToWorld(0, 0),
      this.screenToWorld(width, 0),
      this.screenToWorld(width, height),
      this.screenToWorld(0, height),
    ];
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const corner of corners) {
      if (corner.x < minX) minX = corner.x;
      if (corner.x > maxX) maxX = corner.x;
      if (corner.y < minY) minY = corner.y;
      if (corner.y > maxY) maxY = corner.y;
    }
    return { minX, minY, maxX, maxY };
  }

  /**
   * 16 个 float 的列主序视投影矩阵（直接作为 WGSL `mat4x4<f32>`）。
   *
   * 列主序索引：`clip.x = m[0]*x + m[4]*y + m[8]*z + m[12]`、
   * `clip.y = m[1]*x + m[5]*y + m[9]*z + m[13]`、`clip.w = m[15] = 1`、`clip.z = 0`。
   * `clip` 是 naga 生成 GLSL 翻转前的约定：屏幕左上 = (-1,-1)，右下 = (+1,+1)。
   */
  getViewProjectionMatrix(): Float32Array {
    const width = this.viewportWidthValue;
    const height = this.viewportHeightValue;
    const zoom = this.zoomValue;
    const c = Math.cos(this.rotationValue);
    const s = Math.sin(this.rotationValue);
    const px = this.positionX;
    const py = this.positionY;

    const sx = (2 * zoom) / width;
    const sy = (2 * zoom) / height;

    // viewX = c*dx + s*dy；viewY = -s*dx + c*dy
    // 投影约定（与 naga 生成 GLSL 的 Y 翻转匹配）：clip.x = 2*screenX/W - 1，
    // clip.y = 2*screenY/H - 1（屏幕左上为 (-1,-1)，右下为 (+1,+1)）。
    // clip.x = sx * viewX = sx*c*x + sx*s*y - sx*(c*px + s*py)
    // clip.y = +sy * viewY = -sy*s*x + sy*c*y + sy*(s*px - c*py)
    const m = new Float32Array(16);
    // column 0
    m[0] = sx * c;
    m[1] = -sy * s;
    m[2] = 0;
    m[3] = 0;
    // column 1
    m[4] = sx * s;
    m[5] = sy * c;
    m[6] = 0;
    m[7] = 0;
    // column 2
    m[8] = 0;
    m[9] = 0;
    m[10] = 0;
    m[11] = 0;
    // column 3 (translation)
    m[12] = -sx * (c * px + s * py);
    m[13] = sy * (s * px - c * py);
    m[14] = 0;
    m[15] = 1;
    return m;
  }
}
