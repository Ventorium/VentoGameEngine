# @ventogame/renderer-tilemap

通用 2D 瓦片地图渲染器：把正交 / 等距瓦片层转换为 `@ventogame/renderer-2d` 的 `Sprite` 列表，
提供瓦片图集 UV、确定性图层 / 深度排序、可选世界 AABB 视锥裁剪、确定性动画帧选择与
`SpriteBatch` 兼容提交。**纯 TypeScript、数据驱动、确定性**，不依赖业务层 RPG、平台 / 宿主 API 或第三方库。

## 依赖方向与边界

```text
@ventogame/core  ─┐
@ventogame/graphics（仅 TextureHandle 类型）─┼─→  @ventogame/renderer-tilemap
@ventogame/renderer-2d（Sprite / SpriteUvRect 类型 + 结构兼容提交）─┘
```

- 只依赖 `@ventogame/core`、`@ventogame/graphics`、`@ventogame/renderer-2d`。
- **不依赖** `@ventogame/rpg`、Runtime Core、平台适配器、渠道、DOM / Node API、第三方库、后端名分支。
- 不手写 GLSL / WGSL、不创建 shader / pipeline / buffer / texture、不按后端名分支。
- 无 wall clock / random / timers / `Date` / `performance`；动画帧由调用方显式传入。
- **不拥有**调用方传入的 `TextureHandle`、`SpriteBatch`、`GraphicsDevice`；本包没有任何 GPU 资源需要释放。
  唯一状态型门面 `TileMapRenderer.dispose()` 幂等清理自身标记，不销毁纹理 / batch / 设备资源。

## 目录结构

```text
packages/renderer-tilemap/
  package.json
  tsconfig.json
  README.md
  src/
    index.ts             入口 barrel
    validation.ts        INVALID_ARGUMENT（details.path + hint）与数值 / 字符串校验
    projection.ts        正交 / 等距投影、gridToWorld、worldToGrid
    atlas.ts             图集定义校验、uvRect 校验、atlasPixelsToUvRect（v 向上）
    tilemap-renderer.ts  buildTileMapSprites、submitTileMapSprites、drawTileMap、TileMapRenderer
```

## 对外 API

入口：`packages/renderer-tilemap/src/index.ts`。所有非法输入抛
`EngineError('INVALID_ARGUMENT')`，带 `details.path` 与非空 `hint`；`TileMapRenderer.dispose()` 后调用抛
`EngineError('INVALID_STATE')`。

### 组装与提交

- `buildTileMapSprites(options: TileMapRenderOptions): TileMapRenderResult`
  - 纯函数：先完整校验所有输入（选项、投影、图集全部区域、各层形状 / 瓦片 / 仰角），通过后才生成；
    错误时不返回半成品，不修改输入对象。
  - 返回 `{ sprites: Sprite[], stats, projection }`。
- `submitTileMapSprites(batch: TileMapSpriteSink, sprites: readonly Sprite[]): number`
  - 仅按序调用 `batch.add(sprite)`；真实 `SpriteBatch` 与其他实现 `add(sprite)` 的对象均满足
    `TileMapSpriteSink`。`batch.add` 错误（incl. dispose 后 `INVALID_STATE`、自定义异常）原样传播。
  - 若 `batch.add` 在序列中途抛错，已提交的前缀无法回滚（`SpriteBatch` 无回滚 API）。
- `drawTileMap(batch, options): TileMapRenderResult`
  - 先校验并构建全部精灵（任何输入错误都不会调用 `batch.add`），再提交；返回构建结果。
- `TileMapRenderer`（可选有状态门面）
  - `buildSprites(options)` / `draw(batch, options)` / `dispose()` / `isDisposed`；
  - 不缓存 GPU 资源、不拥有纹理或 batch；`dispose()` 幂等且不触碰调用方资源。

### 投影

- `resolveTileProjection(config, path?)`：校验投影配置并填入默认值。
- `gridToWorld(column, row, config, elevation = 0): { x, y }`：网格坐标 + 仰角 → 格子中心世界坐标。
- `worldToGrid(worldX, worldY, config, elevation = 0): { column, row }`：世界坐标 → 所在格（不做边界检查）。
- 配置字段：`projection: 'orthographic' | 'isometric'`、`tileWidth`、`tileHeight`、`elevationStep?`（缺省 0）、
  `originX?` / `originY?`（缺省 0）、`scale?`（缺省 1，必须 > 0）。

### 图集与 UV

- `atlasPixelsToUvRect(rect, atlasWidth, atlasHeight): SpriteUvRect`：像素矩形（原点左上、y 向下）→ 引擎 UV（v 向上）。
- `TileAtlas`：`{ texture: TextureHandle, tiles: { [tileId]: { uvRect } | { frames } } }`。
  - `uvRect` 与 `frames` 至少提供一个；两者都给时 `frames` 优先。
  - 所有 `uvRect` 必须四个分量有限且 `0 <= u0 < u1 <= 1`、`0 <= v0 < v1 <= 1`。
  - 图集所有条目都会在构建前校验（即使未被网格引用）。

### 数据模型

- `TileMapRenderOptions`：`projection`、`tileWidth`、`tileHeight`、`rows`、`columns`、`tiles`、`atlas`，
  可选 `elevationStep`、`originX`、`originY`、`scale`、`elevation`、`layers`、`layer`、`tint`、`opacity`、
  `sort`、`culling`、`animationFrame`。
- `tiles` 是行主序扁平数组，长度必须等于 `rows * columns`；单元取值：
  - `null` / `undefined` / `''` / 数字 `0`：空瓦片，跳过并计入 `stats.emptyTiles`；
  - 非空字符串：tile id，必须存在于 `atlas.tiles`；
  - 正整数安全整数：gid，查 `String(gid)` 对应的图集条目；
  - 其他（负数 / 非整数 / 非有限数字 / 布尔 / 对象等）或未知 tile id：`INVALID_ARGUMENT`（带单元 path 与已知 id 提示）。
- `elevation`：可选与 `tiles` 同长度数组，每项为 >= 0 的有限数字（按行主序）。
- `layers`：可选叠加层数组；每层可覆盖 `rows` / `columns`（缺省继承基础层）、`layer`、`sort`、`tint`、`opacity`、
  `elevation`，必须提供自己的 `tiles`。与基础层共享投影、瓦片尺寸、原点与 `scale`。
- `tint` / `opacity`：`tint = [r,g,b,a]`（4 个有限数字，缺省 `[1,1,1,1]`），`opacity ∈ [0,1]`（缺省 1），
  最终 Sprite alpha = `tint[3] * opacity`。基础层使用顶层 `tint` / `opacity`，叠加层使用各自字段。

## 投影公式与 Sprite 锚点

与 `@ventogame/rpg` 的 `TileMap.gridToWorld` / `worldToGrid` 公式一致（`scale = 1` 且 `originX/originY`
对应 rpg 的 `offsetX/offsetY` 时逐点相等；本包不 import RPG，独立实现并在测试中与 rpg 对照）。

令 `tw = tileWidth * scale`、`th = tileHeight * scale`、`es = elevationStep * scale`：

- **正交**（格子中心）：
  - `x = originX + (column + 0.5) * tw`
  - `y = originY + (row + 0.5) * th - elevation * es`
- **等距**（菱形中心）：
  - `x = originX + ((column - row) * tw) / 2`
  - `y = originY + ((column + row) * th) / 2 - elevation * es`

`scale` 缩放瓦片尺寸、仰角步长与网格相对原点，**不缩放** `originX/originY`。
`worldToGrid` 与 rpg 一致：正交按 `floor((wx - originX) / tw)`；等距用菱形半格坐标
`u = (wx - originX) / (tw / 2)`、`v = (wy + elevation * es - originY) / (th / 2)`、
`column = floor((u + v) / 2 + 0.5)`、`row = floor((v - u) / 2 + 0.5)`，不做边界检查。

**Sprite 约定**：`gridToWorld` 返回**格子中心 / 菱形中心**。每个生成的 Sprite 使用左上角锚点
`originX = 0`、`originY = 0`、`rotation = 0`，`width = tw`、`height = th`，且：

```text
x = gridToWorld(...).x - width / 2
y = gridToWorld(...).y - height / 2
```

因此 Sprite 中心 `(x + width/2, y + height/2)` 严格等于 `gridToWorld` 返回值。正交下 Sprite 左上角即
`(originX + column * tileWidth * scale, originY + row * tileHeight * scale - elevation * es)`；
等距下菱形纹理中心对齐 `gridToWorld` 返回的菱形中心（图集贴图需自带透明菱形，Sprite 为轴对齐矩形）。

## 排序语义

1. **图层顺序**：按 `layer` 数值升序先画；同值时稳定按「基础层先、`layers` 数组顺序」。
2. **层内排序**：`sort` 缺省 `'depth'`（可按层覆盖）：
   - `'depth'`：正交等价于 `row` 升序 → `column` 升序（俯视画家算法：row 小先画、row 大后画）；
     等距按 `row + column` 深度升序（从后往前）→ `column` 升序 → `row` 升序作为确定性 tie-break；
   - `'row-major'`：恒按 `row` 升序 → `column` 升序。
3. 输出顺序即提交给 `SpriteBatch` 的顺序；`SpriteBatch` 按提交顺序绘制、不重排。同纹理相邻精灵会被
   `SpriteBatch` 合并为纹理 run，因此同层同图集天然连续提交。
4. `elevation` 只影响位置，不参与排序键（高台之间的复杂遮挡不在本切片范围内，见限制）。

## 裁剪语义

- `culling?: { bounds: { minX, minY, maxX, maxY } } | null`，世界坐标 AABB；调用方可直接传
  `camera.getVisibleBounds()`（`OrthographicCamera2D`）。
- 对每个非空瓦片按 Sprite 轴对齐矩形 `[x, x + width] × [y, y + height]` 做**闭区间**相交测试：
  完全在外侧（`x > maxX`、`x + width < minX`、`y > maxY`、`y + height < minY`）才剔除；
  相交、包含或仅相切边缘都保留。等距用 Sprite AABB 是保守裁剪（透明菱形角可能保留额外瓦片，绝不漏画）。
- 统计：`stats.totalTiles` = 所有层非空瓦片总数 = `emittedTiles + culledTiles`；
  `stats.emittedTiles` = 实际生成的 Sprite 数；`stats.culledTiles` = 被剔除数；
  `stats.emptyTiles` = 跳过的空格子数；`stats.layers` = 图层数（基础层 + 叠加层）。
- 未提供 `culling` 或为 `null` 时 `culledTiles = 0`。

## 动画帧

- 图集瓦片可声明 `frames: [uvRect, ...]`（非空）；调用方通过 `animationFrame`（>= 0 安全整数，缺省 0）
  传入确定性帧索引，选择 `frames[animationFrame % frames.length]`；无 `frames` 用静态 `uvRect`。
- 本包不提供计时器 / 自动推进；动画节奏由上层主循环或逻辑 tick 决定并显式传入帧号。

## UV 方向与图集像素换算

- 引擎 UV 约定（ADR-0026）：**v 向上**，`v0` 为底边、`v1` 为顶边；`Sprite` 四边形
  `TL = (u0, v1)`、`TR = (u1, v1)`、`BR = (u1, v0)`、`BL = (u0, v0)`。
- `writeTexture` 数据第 0 行对应 `v = 0`；上传自上而下图像时由调用方按需反转行序。
- `atlasPixelsToUvRect({ x, y, width, height }, W, H)` 接收图像像素坐标（原点左上、y 向下），公式：
  - `u0 = x / W`、`u1 = (x + width) / W`
  - `v0 = 1 - (y + height) / H`（区域底边）、`v1 = 1 - y / H`（区域顶边）
- 例：64×32 图集左上角 16×16 区域 `(0,0,16,16)` → `{ u0: 0, v0: 0.5, u1: 0.25, v1: 1 }`；
  其左上角采样 UV `(u0, v1) = (0, 1)` 对应像素 `(0, 0)`。

## 错误与原子性

- 所有非法输入抛 `EngineError('INVALID_ARGUMENT')`：`details.path` 指向出错字段（如 `options.tiles[5]`、
  `options.atlas.tiles["grass"].uvRect.v1`、`options.culling.bounds.minX`），`hint` 给出可操作修复建议。
- `buildTileMapSprites` 先校验再生成：图集全部条目、所有图层形状 / 瓦片引用 / 仰角 / tint / culling 全部通过后才产出；
  不修改输入。
- `drawTileMap` 在调用任何 `batch.add` 前完成完整构建，输入错误不会部分提交。

## 证据等级与测试

- **证据等级：等级 1（纯数据 / 逻辑 + fake batch + Null 设备真实 `SpriteBatch` 提交验证）**。
- 测试：
  - `tests/renderer-tilemap-projection.test.ts`：正交 / 等距位置、原点、scale、elevation、负坐标、worldToGrid
    往返、与 `@ventogame/rpg` `TileMap` 公式逐点对照、UV 像素方向、非法参数错误；
  - `tests/renderer-tilemap-render.test.ts`：Sprite 位置 / 锚点 / 尺寸 / UV / tint / opacity、多层与排序 /
    tie-break、空瓦片跳过、gid 映射、动画帧、裁剪边界与相机移动 / 统计、大图确定性、fake batch 提交顺序与
    错误传播、真实 `SpriteBatch`（Null 设备）提交与 dispose 错误、`TileMapRenderer` 生命周期、非法输入路径与原子性；
  - `tests/renderer-tilemap-static.test.ts`：包依赖 / tsconfig / 导入方向 / 禁止项 / README 交付信息静态边界。
- **未验证**：真实浏览器 / WebGL2 / WebGPU 像素渲染、微信 / Android 真机、与真实 RPG Demo 的像素级集成。
  本切片只证明数据、投影、排序、裁剪与 `SpriteBatch.add` 契约正确。

## 已知限制

- 未接入真实浏览器 / 真机渲染与像素 golden；后续需接入 RPG Demo 与真实渲染管线验证。
- 无 GPU 实例化 / 批处理优化（逐瓦片生成 `Sprite`，由 `SpriteBatch` 做相邻同纹理合并与拆块）。
- 无自动瓦片动画时钟 / 状态机（只按调用方传入的 `animationFrame` 确定性选帧）。
- 无多层混合模式（仅 alpha tint / opacity）、无视差背景、无光照 / 法线 / 碰撞。
- 无 Tiled JSON / TMX 导入（数据模型为适配本引擎的通用选项对象）。
- 等距菱形依赖图集自带透明菱形贴图；`SpriteBatch` 的 rotation 不用于非均匀菱形缩放 / 任意四边形变形。
- 等距 `elevation` 仅做垂直位置偏移，不参与深度排序；高台 / 悬崖之间的复杂遮挡需上层拆层或扩展。
- 裁剪使用轴对齐 Sprite 矩形（等距菱形保守保留），不做逐像素 / 精确菱形裁剪。
- 所有瓦片 Sprite 尺寸统一为 `tileWidth × tileHeight`；更高装饰物（树、建筑）需拆为独立层 / 精灵。
