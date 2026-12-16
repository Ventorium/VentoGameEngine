// Environment weather overlay pass（P3 渲染切片）。
//
// WGSL 是唯一事实来源；GLSL ES 3.00 变体由构建期 `tools/build-engine-shaders.ts`
// 经 naga 生成到 dist/shaders/，禁止手写 GLSL、禁止运行时转译（ADR-0008）。
//
// 全屏三角形天气覆盖层（alpha blend）：片元消费与 sky pass 相同的
// `EnvironmentUniforms`（@group(0) @binding(0)，96 字节 / 24 floats）。
// - 雨：wetness 驱动斜向雨丝，wind.xy 决定倾角，wind.w 作为相位；
// - 雪：snowAmount 驱动两层确定性雪点，wind.xy / wind.w 控制漂移偏移；
// - 雾：fogDensity 驱动灰白薄雾（alpha 适中，不硬遮下层地图），颜色取 fogColor.rgb。
// 无雨 / 雪 / 雾时 alpha 精确为 0，不改变画面；不读 wall clock、不使用纹理。
// uv 约定：uv.x 0..1 左→右，uv.y 0 屏幕顶部→1 底部（与 sky 相同的 ADR-0026 规范；
// 构建期 GLSL ES 3.00 的 顶点 Y 轴 翻转使 `0.5 + ndc.y * 0.5` 在 WebGL2 顶部为 0，
// 原生 WebGPU 变体仅将顶点 clip_position.y 取反）。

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

// 纯浮点确定性 hash（不依赖 sin / 纹理 / 外部状态）。
fn hash21(p: vec2<f32>) -> f32 {
  var q = fract(p * vec2<f32>(127.1, 311.7));
  q = q + vec2<f32>(dot(q, q + vec2<f32>(34.5, 34.5)));
  return fract(q.x * q.y * 43758.5453);
}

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

@fragment
fn fs_main(in: VertexOut) -> @location(0) vec4<f32> {
  let uv = clamp(in.uv, vec2<f32>(0.0, 0.0), vec2<f32>(1.0, 1.0));
  let gust = environment.wind.w;

  // ── 雨：wetness 驱动斜向雨丝 ──────────────────────────────
  let rainAmount = clamp(environment.wetness, 0.0, 1.0);
  let windDir = environment.wind.xy;
  let windLength = length(windDir);
  let windX = windDir.x / max(windLength, 0.0001);
  let rainSlant = windX * 0.45;
  let rainUv = vec2<f32>(
    (uv.x + uv.y * rainSlant) * 92.0 + gust * 5.0,
    uv.y * 5.5 - gust * 1.3,
  );
  let rainCell = floor(rainUv);
  let rainFrac = fract(rainUv);
  let rainHash = hash21(rainCell);
  let rainDrop = select(0.0, 1.0, rainHash > 0.84);
  let rainColumn = 1.0 - smoothstep(0.02, 0.14, abs(rainFrac.x - 0.5));
  let rainTail = smoothstep(0.04, 0.3, rainFrac.y) * (1.0 - smoothstep(0.62, 0.96, rainFrac.y));
  let rainStreak = rainDrop * rainColumn * rainTail;
  let rainAlpha = clamp(rainStreak * rainAmount * 0.7, 0.0, 1.0);
  let rainColor = mix(vec3<f32>(0.62, 0.72, 0.86), environment.fogColor.rgb, 0.35);
  let rainCoverage = clamp(rainAmount * 0.06, 0.0, 0.06);

  // ── 雪：snowAmount 驱动两层雪点 ───────────────────────────
  let snowAmount = clamp(environment.snowAmount, 0.0, 1.0);
  let snowFlow = environment.wind.xy * 0.35;

  let snowUvA = vec2<f32>(uv.x * 46.0 + gust * 1.9, uv.y * 28.0 + gust * 0.8) + snowFlow * 2.0;
  let snowCellA = floor(snowUvA);
  let snowLocalA = fract(snowUvA) - vec2<f32>(0.5, 0.5);
  let snowHashA = hash21(snowCellA + vec2<f32>(3.1, 7.7));
  let snowRadiusA = 0.10 + 0.10 * fract(snowHashA * 17.0);
  let snowFlakeA = select(0.0, 1.0, snowHashA > 0.70)
    * (1.0 - smoothstep(snowRadiusA * 0.35, snowRadiusA, length(snowLocalA)));

  let snowUvB = vec2<f32>(uv.x * 27.0 - gust * 1.3, uv.y * 18.0 - gust * 0.6) - snowFlow * 1.4;
  let snowCellB = floor(snowUvB);
  let snowLocalB = fract(snowUvB) - vec2<f32>(0.5, 0.5);
  let snowHashB = hash21(snowCellB + vec2<f32>(9.4, 2.3));
  let snowRadiusB = 0.08 + 0.09 * fract(snowHashB * 23.0);
  let snowFlakeB = select(0.0, 1.0, snowHashB > 0.66)
    * (1.0 - smoothstep(snowRadiusB * 0.35, snowRadiusB, length(snowLocalB)));

  let snowMask = max(snowFlakeA, snowFlakeB * 0.85);
  let snowAlpha = clamp(snowMask * snowAmount * 0.9, 0.0, 1.0);
  let snowColor = mix(vec3<f32>(0.93, 0.96, 1.0), environment.ambientColor.rgb, 0.12);

  // ── 雾：fogDensity 驱动灰白薄雾，alpha 适中（不硬遮下层画面）──
  let fogDensity = clamp(environment.fogDensity, 0.0, 1.0);
  let fogBand = 0.85 + 0.15 * (0.5 + 0.5 * sin((uv.y * 3.0 + uv.x * 1.2) * 6.2831853 + gust));
  let fogAlpha = clamp(fogDensity * (0.30 + 0.25 * fogDensity) * fogBand, 0.0, 0.62);
  let fogTint = environment.fogColor.rgb * vec3<f32>(fogBand, fogBand, fogBand);

  // ── 合成：雾 → 雨 → 雪（over 近似），无任何天气时 alpha=0 ──
  var outColor = fogTint;
  var outAlpha = fogAlpha;

  // 雨的整体薄纱（随 wetness 增强但保持低 alpha，使雨丝在高湿时仍可读）。
  let rainOver = clamp(rainAlpha / max(outAlpha + rainAlpha, 0.0001), 0.0, 1.0);
  outColor = mix(outColor, rainColor, rainOver);
  outAlpha = outAlpha + rainAlpha * (1.0 - outAlpha);
  outAlpha = clamp(outAlpha + rainCoverage * (1.0 - outAlpha), 0.0, 1.0);

  let snowOver = clamp(snowAlpha / max(outAlpha + snowAlpha, 0.0001), 0.0, 1.0);
  outColor = mix(outColor, snowColor, snowOver);
  outAlpha = outAlpha + snowAlpha * (1.0 - outAlpha);

  if (outAlpha <= 0.0005) {
    return vec4<f32>(0.0, 0.0, 0.0, 0.0);
  }
  let finalColor = clamp(outColor, vec3<f32>(0.0, 0.0, 0.0), vec3<f32>(1.0, 1.0, 1.0));
  return vec4<f32>(finalColor, clamp(outAlpha, 0.0, 1.0));
}
