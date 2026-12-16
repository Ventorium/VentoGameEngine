// Environment sky pass（P3 渲染切片）。
//
// WGSL 是唯一事实来源；GLSL ES 3.00 变体由构建期 `tools/build-engine-shaders.ts`
// 经 naga 生成到 dist/shaders/，禁止手写 GLSL、禁止运行时转译（ADR-0008）。
//
// 全屏三角形 sky pass：顶点仅用 `@builtin(vertex_index)` 生成覆盖屏幕的三角形，
// 片元消费 `EnvironmentUniforms`（@group(0) @binding(0)，96 字节 / 24 floats：
// sunDirection@0, sunColor@4, ambientColor@8, fogColor@12, fogDensity@16,
// timeOfDay@17, wetness@18, snowAmount@19, wind@20）。
//
// uv 约定：uv.x 0..1 从左到右；uv.y 0 为屏幕顶部、1 为底部。
// 顶点遵循 ADR-0026 的 WGSL 规范（clip.y = -1 为顶部；构建期 naga 生成的 GLSL ES 3.00
// 会翻转 顶点 Y 轴，因此 `0.5 + ndc.y * 0.5` 在 WebGL2 上 uv.y=0 落在屏幕顶部）。
// 原生 WebGPU 变体由构建期派生（仅将顶点 clip_position.y 取反），保证两后端屏幕方向一致。
// 全部输出由 uniform 与 uv 确定性推导，不读 wall clock、不使用噪声纹理。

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

@fragment
fn fs_main(in: VertexOut) -> @location(0) vec4<f32> {
  let uv = clamp(in.uv, vec2<f32>(0.0, 0.0), vec2<f32>(1.0, 1.0));
  let horizon = 0.54;

  // 昼夜：sunDirection.y 驱动太阳高度；timeOfDay 以余弦直接参与，保证二者一致。
  let elevation = clamp(environment.sunDirection.y, -1.0, 1.0);
  let sunDaylight = smoothstep(-0.12, 0.25, elevation);
  let clockDaylight = 0.5 + 0.5 * cos((environment.timeOfDay - 0.5) * 6.2831853);
  let daylight = clamp(sunDaylight * 0.7 + clockDaylight * 0.3, 0.0, 1.0);
  let dusk = clamp(4.0 * sunDaylight * (1.0 - sunDaylight), 0.0, 1.0);

  let ambient = environment.ambientColor.rgb * environment.ambientColor.a;
  let sun = environment.sunColor.rgb;
  let sunStrength = clamp(environment.sunColor.a, 0.0, 1.0);

  // 天顶 → 地平线渐变：夜晚深蓝，白天取 ambient 天光，黄昏向 sun 暖色偏移。
  let zenith = mix(vec3<f32>(0.012, 0.02, 0.055), ambient * vec3<f32>(0.55, 0.72, 1.0), daylight);
  let horizonBase = mix(
    vec3<f32>(0.035, 0.05, 0.11),
    ambient * 0.95 + sun * sunStrength * 0.22,
    daylight,
  );
  let horizonColor = mix(
    horizonBase,
    sun * (0.55 + 0.45 * sunStrength) + vec3<f32>(0.22, 0.08, 0.02),
    dusk * 0.55,
  );
  let skyT = pow(clamp(uv.y / horizon, 0.0, 1.0), 0.72);
  var color = mix(zenith, horizonColor, skyT);

  // 风驱动的高空薄霾（确定性：wind.z 速度 / wind.w 阵风相位；无额外时间源）。
  let breeze = clamp(environment.wind.z * 0.03, 0.0, 0.06);
  let hazeBand = 0.5 + 0.5 * sin((uv.x * 3.0 + uv.y * 2.0) * 6.2831853 + environment.wind.w);
  color = mix(color, color * 1.08 + vec3<f32>(0.015, 0.02, 0.025), breeze * hazeBand);

  // 太阳圆盘 + 光晕：把 sunDirection.xy 投影到屏幕 uv 空间。
  let sunPos = vec2<f32>(
    0.5 + environment.sunDirection.x * 0.45,
    horizon - environment.sunDirection.y * 0.42,
  );
  let sunDistance = length(uv - sunPos);
  let disk = 1.0 - smoothstep(0.022, 0.052, sunDistance);
  let halo = pow(clamp(1.0 - sunDistance / 0.38, 0.0, 1.0), 2.4);
  let aboveHorizon = smoothstep(-0.08, 0.06, environment.sunDirection.y);
  let sunGlow = (disk * 1.4 + halo * 0.32) * aboveHorizon * sunStrength;
  color = color + sun * sunGlow;

  // 地平线以下：地表 / 近地雾色。
  let ground = mix(
    ambient * 0.22,
    environment.fogColor.rgb,
    clamp(0.35 + environment.fogDensity * 0.65, 0.0, 1.0),
  );
  let belowHorizon = smoothstep(horizon, horizon + 0.04, uv.y);
  color = mix(color, ground, belowHorizon);

  // 雾：越靠近地平线越浓，整体随 fogDensity 向 fogColor 混合。
  let fogBand = 0.35 + 0.65 * smoothstep(0.0, horizon, uv.y);
  let fogAmount = clamp(environment.fogDensity * fogBand, 0.0, 1.0);
  color = mix(color, environment.fogColor.rgb, fogAmount);

  // 雨：整体变暗、去饱和并向雾色靠拢。
  let luma = dot(color, vec3<f32>(0.299, 0.587, 0.114));
  let rainColor = mix(vec3<f32>(luma), environment.fogColor.rgb, 0.35) * 0.52;
  color = mix(color, rainColor, clamp(environment.wetness, 0.0, 1.0) * 0.55);

  // 雪：偏冷、偏亮（按 daylight 缩放，夜晚仍保持暗）。
  let snowTarget = vec3<f32>(0.86, 0.91, 1.0) * mix(0.16, 0.88, daylight);
  color = mix(color, snowTarget, clamp(environment.snowAmount, 0.0, 1.0) * 0.38);

  let finalColor = clamp(color, vec3<f32>(0.0, 0.0, 0.0), vec3<f32>(1.0, 1.0, 1.0));
  return vec4<f32>(finalColor, 1.0);
}
