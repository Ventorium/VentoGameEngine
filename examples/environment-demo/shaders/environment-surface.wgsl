// Environment surface / map pass（P3 验收切片 Demo 资产）。
//
// WGSL 是唯一事实来源；GLSL ES 3.00 变体由构建期 `tools/build-shaders.ts`
// 经 naga 生成到临时目录 / dist/shaders，禁止手写 GLSL、禁止运行时转译（ADR-0008）。
//
// 全屏三角形地图表面 pass：与 sky / weather 消费同一份 `EnvironmentUniforms`
// （@group(0) @binding(0)，96 字节 / 24 floats）与同一套 uv 约定
// （uv.x 0..1 左→右；uv.y 0 顶部→1 底部；顶点遵循 ADR-0026 的 WGSL 规范
// clip.y = -1 顶部 + `0.5 + ndc.y * 0.5`，构建期 GLSL 由 naga 翻转 顶点 Y 轴 后顶部为 0，
// 原生 WebGPU 变体由构建期仅取反顶点 clip_position.y）。同一张确定性程序化地图：
// - 顶部 29% 为透明（alpha = 0，保留 sky pass 输出）；
// - 下方为 80×45 瓦片网格（4px 网格）的地图：草地、道路 / 路缘 / 车道线、
//   水塘、三座带屋顶 / 门窗的房屋、树木（随风轻摆）与投影；
// - 所有颜色由 EnvironmentUniforms 调制：ambientColor / sunColor / sunDirection
//   驱动昼夜与方向光、wetness 压暗湿润并产生高光、fogDensity 按距离混入 fogColor、
//   snowAmount 去饱和并提亮积雪、wind 轻推树冠。
// 无随机、无 wall clock、无外部纹理。

struct EnvironmentUniforms {
  sunDirection: vec3<f32>,
  sunColor: vec4<f32>,
  ambientColor: vec4<f32>,
  fogColor: vec4<f32>,
  fogDensity: f32,
  timeOfDay: f32,
  wetness: f32,
  snowAmount: f32,
  wind: vec4<f32>,
};

@group(0) @binding(0) var<uniform> environment: EnvironmentUniforms;

struct VertexOut {
  @builtin(position) clip_position: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

// 全屏三角形：(-1,-1) (3,-1) (-1,3)，覆盖 NDC 全屏且不依赖顶点缓冲。
@vertex
fn vs_main(@builtin(vertex_index) vertex_index: u32) -> VertexOut {
  var out: VertexOut;
  let x = select(-1.0, 3.0, vertex_index == 1u);
  let y = select(-1.0, 3.0, vertex_index == 2u);
  let ndc = vec2<f32>(x, y);
  out.clip_position = vec4<f32>(ndc, 0.0, 1.0);
  out.uv = vec2<f32>(ndc.x * 0.5 + 0.5, 0.5 + ndc.y * 0.5);
  return out;
}

fn tileParity(ix: f32, iy: f32) -> f32 {
  return (ix + iy) - 2.0 * floor((ix + iy) * 0.5);
}

fn treeCanopy(cell: vec2<f32>, center: vec2<f32>, sway: f32) -> f32 {
  let lean = sway * (center.y + 2.0 - cell.y) * 0.18;
  let d = abs(cell.x + lean - center.x) + abs(cell.y - center.y);
  return select(0.0, 1.0, d <= 2.0);
}

fn treeTrunk(cell: vec2<f32>, center: vec2<f32>) -> f32 {
  let dx = abs(cell.x - center.x);
  let dy = cell.y - center.y;
  return select(0.0, 1.0, dx <= 0.5 && dy >= 2.0 && dy <= 3.0);
}

@fragment
fn fs_main(in: VertexOut) -> @location(0) vec4<f32> {
  let uv = clamp(in.uv, vec2<f32>(0.0, 0.0), vec2<f32>(1.0, 1.0));
  let horizon = 0.29;
  if (uv.y < horizon) {
    return vec4<f32>(0.0, 0.0, 0.0, 0.0);
  }

  // 80×45 瓦片网格；320×180 下每格恰好 4×4 像素，像素中心落在格内 0.125 偏移处。
  let grid = uv * vec2<f32>(80.0, 45.0);
  let cell = floor(grid);
  let local = grid - cell;
  let cx = cell.x;
  let cy = cell.y;

  let sunDir = environment.sunDirection;
  let sun = environment.sunColor.rgb;
  let sunStrength = clamp(environment.sunColor.a, 0.0, 1.0);
  let ambient = environment.ambientColor.rgb * environment.ambientColor.a;
  let sunDaylight = clamp((sunDir.y + 0.12) * 2.7027027, 0.0, 1.0);
  let clockDaylight = 0.5 + 0.5 * cos((environment.timeOfDay - 0.5) * 6.2831853);
  let daylight = clamp(sunDaylight * 0.7 + clockDaylight * 0.3, 0.0, 1.0);
  let wetness = clamp(environment.wetness, 0.0, 1.0);
  let snow = clamp(environment.snowAmount, 0.0, 1.0);
  let fogDensity = clamp(environment.fogDensity, 0.0, 1.0);
  let gust = environment.wind.w;
  let sway = environment.wind.x * 0.35 + environment.wind.z * 0.08 + environment.wind.x * 0.12 * step(2.0, gust);

  // ── 草地底色 + 棋盘变化 ──────────────────────────────────────────
  var base = mix(vec3<f32>(0.23, 0.43, 0.19), vec3<f32>(0.27, 0.48, 0.22), tileParity(cx, cy));
  var snowFactor = 0.85;
  var wetScale = 0.55;
  var specular = 0.25;
  var shade = 0.9;
  var emissive = vec3<f32>(0.0);

  // 大块草地色块（2×2 瓦片），确定性纯整数奇偶。
  let grassPatch = tileParity(floor(cx * 0.5), floor(cy * 0.5));
  base = base * (0.94 + 0.08 * grassPatch);

  // 房屋投影：阴影落在太阳方向的反侧（由 sunDirection.x 决定）。
  let shadowGoLeft = sunDir.x >= 0.0;
  if (cy >= 20.0 && cy <= 27.0) {
    let a0 = select(20.0, 5.0, shadowGoLeft);
    let a1 = select(22.0, 7.0, shadowGoLeft);
    if (cx >= a0 && cx <= a1) {
      base = base * 0.55;
    }
    let b0 = select(36.0, 22.0, shadowGoLeft);
    let b1 = select(37.0, 24.0, shadowGoLeft);
    if (cx >= b0 && cx <= b1) {
      base = base * 0.55;
    }
    let c0 = select(59.0, 46.0, shadowGoLeft);
    let c1 = select(61.0, 48.0, shadowGoLeft);
    if (cx >= c0 && cx <= c1) {
      base = base * 0.55;
    }
  }

  // ── 道路 / 路缘 / 水塘 ───────────────────────────────────────────
  let onHorizontalRoad = cy >= 28.0 && cy <= 30.0;
  let onVerticalRoad = cx >= 38.0 && cx <= 41.0;
  let onCurb = cy == 27.0 || cy == 31.0 || ((cx == 37.0 || cx == 42.0) && cy >= 13.0);
  let pondCorner = (cx == 64.0 || cx == 72.0) && (cy == 33.0 || cy == 40.0);
  let onPond = cx >= 64.0 && cx <= 72.0 && cy >= 33.0 && cy <= 40.0 && !pondCorner;

  if (onHorizontalRoad || onVerticalRoad) {
    base = mix(vec3<f32>(0.31, 0.30, 0.29), vec3<f32>(0.37, 0.36, 0.34), tileParity(cx, cy));
    snowFactor = 0.5;
    wetScale = 1.0;
    specular = 0.8;
    shade = 0.95;

    let dashH = step(0.25, fract(cx * 0.5));
    let dashV = step(0.25, fract(cy * 0.5));
    if (cy == 29.0 && local.y > 0.32 && local.y < 0.68 && dashH > 0.5 && !onVerticalRoad) {
      base = vec3<f32>(0.84, 0.77, 0.40);
      snowFactor = 0.35;
    }
    if (cx == 40.0 && local.x > 0.32 && local.x < 0.68 && dashV > 0.5 && !onHorizontalRoad) {
      base = vec3<f32>(0.84, 0.77, 0.40);
      snowFactor = 0.35;
    }
  } else if (onCurb) {
    base = vec3<f32>(0.55, 0.53, 0.49);
    snowFactor = 0.7;
    wetScale = 0.7;
    specular = 0.35;
    shade = 0.95;
  } else if (onPond) {
    let reflection = ambient * 0.75 + sun * sunStrength * (0.28 + 0.25 * daylight);
    base = mix(vec3<f32>(0.09, 0.25, 0.37), reflection, 0.55 + 0.25 * daylight);
    snowFactor = 0.18;
    wetScale = 1.35;
    specular = 1.2;
    shade = 1.0;
    let ripple = step(0.5, local.x) * step(0.5, local.y);
    base = base + vec3<f32>(0.04, 0.05, 0.06) * ripple * (0.4 + 0.6 * wetness);
  }

  // ── 房屋 A（草屋，8..19 列 / 15..27 行）─────────────────────────
  if (cx == 16.0 && cy >= 13.0 && cy <= 14.0) {
    base = vec3<f32>(0.42, 0.27, 0.22);
    snowFactor = 0.8;
  }
  if (cy >= 15.0 && cy <= 18.0 && cx >= 8.0 + (18.0 - cy) && cx <= 19.0 - (18.0 - cy)) {
    base = mix(vec3<f32>(0.50, 0.18, 0.15), vec3<f32>(0.62, 0.24, 0.18), tileParity(cx, cy));
    if (local.y > 0.82) {
      base = base * 0.8;
    }
    snowFactor = 1.0;
    wetScale = 0.45;
    specular = 0.45;
    shade = 1.05;
  }
  if (cx >= 8.0 && cx <= 19.0 && cy >= 19.0 && cy <= 27.0) {
    let sideSign = select(1.0, -1.0, cx < 14.0);
    shade = 0.8 + 0.18 * clamp(sunDir.x * sideSign + 0.35, -0.6, 1.0);
    base = mix(vec3<f32>(0.66, 0.58, 0.45), vec3<f32>(0.76, 0.68, 0.54), tileParity(cx, cy));
    snowFactor = 0.3;
    wetScale = 0.5;
    specular = 0.3;
    if (cx >= 13.0 && cx <= 14.0 && cy >= 24.0) {
      base = vec3<f32>(0.28, 0.17, 0.09);
      snowFactor = 0.1;
    }
    if ((cx == 10.0 || cx == 17.0) && (cy == 21.0 || cy == 22.0)) {
      base = mix(vec3<f32>(0.16, 0.24, 0.34), vec3<f32>(1.0, 0.82, 0.42), 1.0 - daylight);
      emissive = vec3<f32>(1.0, 0.72, 0.30) * (1.0 - daylight) * 0.9;
      snowFactor = 0.0;
    }
  }

  // ── 房屋 B（25..35 列 / 16..27 行）──────────────────────────────
  if (cx == 31.0 && cy >= 14.0 && cy <= 15.0) {
    base = vec3<f32>(0.42, 0.27, 0.22);
    snowFactor = 0.8;
  }
  if (cy >= 16.0 && cy <= 19.0 && cx >= 25.0 + (19.0 - cy) && cx <= 35.0 - (19.0 - cy)) {
    base = mix(vec3<f32>(0.48, 0.20, 0.16), vec3<f32>(0.60, 0.26, 0.20), tileParity(cx, cy));
    if (local.y > 0.82) {
      base = base * 0.8;
    }
    snowFactor = 1.0;
    wetScale = 0.45;
    specular = 0.45;
    shade = 1.05;
  }
  if (cx >= 25.0 && cx <= 35.0 && cy >= 20.0 && cy <= 27.0) {
    let sideSign = select(1.0, -1.0, cx < 30.0);
    shade = 0.8 + 0.18 * clamp(sunDir.x * sideSign + 0.35, -0.6, 1.0);
    base = mix(vec3<f32>(0.68, 0.62, 0.50), vec3<f32>(0.78, 0.72, 0.58), tileParity(cx, cy));
    snowFactor = 0.3;
    wetScale = 0.5;
    specular = 0.3;
    if (cx >= 29.0 && cx <= 30.0 && cy >= 25.0) {
      base = vec3<f32>(0.28, 0.17, 0.09);
      snowFactor = 0.1;
    }
    if ((cx == 27.0 || cx == 33.0) && (cy == 22.0 || cy == 23.0)) {
      base = mix(vec3<f32>(0.16, 0.24, 0.34), vec3<f32>(1.0, 0.82, 0.42), 1.0 - daylight);
      emissive = vec3<f32>(1.0, 0.72, 0.30) * (1.0 - daylight) * 0.9;
      snowFactor = 0.0;
    }
  }

  // ── 房屋 C（49..58 列 / 15..27 行）──────────────────────────────
  if (cx == 55.0 && cy >= 13.0 && cy <= 14.0) {
    base = vec3<f32>(0.42, 0.27, 0.22);
    snowFactor = 0.8;
  }
  if (cy >= 15.0 && cy <= 18.0 && cx >= 49.0 + (18.0 - cy) && cx <= 58.0 - (18.0 - cy)) {
    base = mix(vec3<f32>(0.52, 0.20, 0.14), vec3<f32>(0.64, 0.27, 0.19), tileParity(cx, cy));
    if (local.y > 0.82) {
      base = base * 0.8;
    }
    snowFactor = 1.0;
    wetScale = 0.45;
    specular = 0.45;
    shade = 1.05;
  }
  if (cx >= 49.0 && cx <= 58.0 && cy >= 19.0 && cy <= 27.0) {
    let sideSign = select(1.0, -1.0, cx < 54.0);
    shade = 0.8 + 0.18 * clamp(sunDir.x * sideSign + 0.35, -0.6, 1.0);
    base = mix(vec3<f32>(0.64, 0.58, 0.46), vec3<f32>(0.74, 0.68, 0.55), tileParity(cx, cy));
    snowFactor = 0.3;
    wetScale = 0.5;
    specular = 0.3;
    if (cx >= 53.0 && cx <= 54.0 && cy >= 24.0) {
      base = vec3<f32>(0.28, 0.17, 0.09);
      snowFactor = 0.1;
    }
    if ((cx == 51.0 || cx == 56.0) && (cy == 21.0 || cy == 22.0)) {
      base = mix(vec3<f32>(0.16, 0.24, 0.34), vec3<f32>(1.0, 0.82, 0.42), 1.0 - daylight);
      emissive = vec3<f32>(1.0, 0.72, 0.30) * (1.0 - daylight) * 0.9;
      snowFactor = 0.0;
    }
  }

  // ── 树木：树冠随风偏移，树干保持在原位 ───────────────────────────
  var treeMask = 0.0;
  treeMask = max(treeMask, treeCanopy(cell, vec2<f32>(4.0, 33.0), sway));
  treeMask = max(treeMask, treeCanopy(cell, vec2<f32>(14.0, 37.0), sway));
  treeMask = max(treeMask, treeCanopy(cell, vec2<f32>(22.0, 36.0), sway));
  treeMask = max(treeMask, treeCanopy(cell, vec2<f32>(44.0, 20.0), sway));
  treeMask = max(treeMask, treeCanopy(cell, vec2<f32>(60.0, 36.0), sway));
  treeMask = max(treeMask, treeCanopy(cell, vec2<f32>(75.0, 35.0), sway));

  var trunkMask = 0.0;
  trunkMask = max(trunkMask, treeTrunk(cell, vec2<f32>(4.0, 33.0)));
  trunkMask = max(trunkMask, treeTrunk(cell, vec2<f32>(14.0, 37.0)));
  trunkMask = max(trunkMask, treeTrunk(cell, vec2<f32>(22.0, 36.0)));
  trunkMask = max(trunkMask, treeTrunk(cell, vec2<f32>(44.0, 20.0)));
  trunkMask = max(trunkMask, treeTrunk(cell, vec2<f32>(60.0, 36.0)));
  trunkMask = max(trunkMask, treeTrunk(cell, vec2<f32>(75.0, 35.0)));

  if (trunkMask > 0.5 && treeMask < 0.5) {
    base = vec3<f32>(0.30, 0.22, 0.13);
    snowFactor = 0.25;
    wetScale = 0.35;
    specular = 0.15;
    shade = 0.85;
    emissive = vec3<f32>(0.0);
  }
  if (treeMask > 0.5) {
    base = mix(vec3<f32>(0.16, 0.34, 0.14), vec3<f32>(0.24, 0.46, 0.20), tileParity(cx, cy));
    snowFactor = 0.75;
    wetScale = 0.35;
    specular = 0.15;
    shade = 0.95;
    emissive = vec3<f32>(0.0);
  }

  // ── 光照：环境光 + 太阳方向光 + 夜窗自发光 ──────────────────────
  let sunFactor = clamp(sunDir.y * 0.9 + 0.25, 0.0, 1.0);
  let direct = sun * sunStrength * sunFactor * shade;
  var lit = base * (ambient + direct) + emissive;

  // ── 雨天：湿润压暗 / 偏冷 + 地表与水面高光 ───────────────────────
  lit = lit * (1.0 - 0.30 * wetness * wetScale);
  lit = mix(
    lit,
    lit * vec3<f32>(0.80, 0.88, 1.0) + vec3<f32>(0.015, 0.022, 0.03),
    wetness * 0.55,
  );
  let glint = select(0.0, 1.0, local.x > 0.55 && local.x < 0.75 && local.y > 0.15 && local.y < 0.35);
  lit = lit + vec3<f32>(0.42, 0.48, 0.56) * wetness * wetScale * specular * glint * (0.25 + 0.55 * sunStrength);

  // ── 雪天：去饱和 + 积雪提亮（按 feature 的 snowFactor 区分屋顶/地面/水面）──
  let luma = dot(lit, vec3<f32>(0.299, 0.587, 0.114));
  let snowLit = vec3<f32>(0.88, 0.92, 0.98) * (ambient * 0.85 + sun * sunStrength * 0.6 + vec3<f32>(0.10, 0.11, 0.14));
  let snowMix = clamp(snow * snowFactor, 0.0, 0.92);
  lit = mix(mix(lit, vec3<f32>(luma), snow * snowFactor * 0.6), snowLit, snowMix);

  // ── 雾：越靠近地平线（视距越远）越浓，向 fogColor 混合 ───────────
  let depth = clamp((uv.y - horizon) / (1.0 - horizon), 0.0, 1.0);
  let fogAmount = clamp(fogDensity * (0.92 - 0.38 * depth), 0.0, 0.94);
  lit = mix(lit, environment.fogColor.rgb, fogAmount);

  let finalColor = clamp(lit, vec3<f32>(0.0, 0.0, 0.0), vec3<f32>(1.0, 1.0, 1.0));
  return vec4<f32>(finalColor, 1.0);
}
