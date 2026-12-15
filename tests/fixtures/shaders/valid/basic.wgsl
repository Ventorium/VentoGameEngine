// 最小共享着色器 fixture（WebGPU / WebGL2 共用）。
//
// 覆盖：vertex + fragment 入口、一个 uniform block、
// 一个 sampled texture + 一个独立 sampler、一个跨阶段 varying。
// WGSL 是唯一事实来源；GLSL ES 3.00 变体由构建期 naga 生成，禁止手写。

struct Globals {
  transform: mat4x4<f32>,
  tint: vec4<f32>,
};

@group(0) @binding(0) var<uniform> globals: Globals;
@group(0) @binding(1) var albedo: texture_2d<f32>;
@group(0) @binding(2) var albedoSampler: sampler;

struct VertexIn {
  @location(0) position: vec2<f32>,
  @location(1) uv: vec2<f32>,
};

struct VertexOut {
  @builtin(position) clip_position: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vs_main(in: VertexIn) -> VertexOut {
  var out: VertexOut;
  out.clip_position = globals.transform * vec4<f32>(in.position, 0.0, 1.0);
  out.uv = in.uv;
  return out;
}

@fragment
fn fs_main(in: VertexOut) -> @location(0) vec4<f32> {
  let sampled = textureSample(albedo, albedoSampler, in.uv);
  return sampled * globals.tint;
}
