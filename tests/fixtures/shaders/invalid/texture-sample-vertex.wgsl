// 反例：textureSample 使用隐式导数，GLSL ES 3.00 的 vertex 阶段无法表达
// （ADR-0008 §3）。用于构建期 linter 测试。

@group(0) @binding(0) var albedo: texture_2d<f32>;
@group(0) @binding(1) var albedoSampler: sampler;

@vertex
fn vs_main(@location(0) uv: vec2<f32>) -> @builtin(position) vec4<f32> {
  let sampled = textureSample(albedo, albedoSampler, uv);
  return vec4<f32>(sampled.xy, 0.0, 1.0);
}
