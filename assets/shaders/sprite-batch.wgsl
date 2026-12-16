// 2D Sprite Batch 共享着色器（ADR-0022 §3）。
//
// WGSL 是唯一事实来源；GLSL ES 3.00 变体由构建期 `tools/build-engine-shaders.ts`
// 经 naga 生成到 dist/shaders/，禁止手写 GLSL、禁止运行时转译（ADR-0008）。
//
// 坐标约定（ADR-0022 §2）：
// - 世界坐标 x 向右、y 向下；相机矩阵把世界点映射到 clip 空间（clip.y = -1 屏幕顶部）。
// - 纹理坐标 v 向上（WebGL2 约定）：Sprite 左上角 UV = (u0, v1)、右下角 = (u1, v0)。

struct Globals {
  viewProjection: mat4x4<f32>,
};

@group(0) @binding(0) var<uniform> globals: Globals;
@group(0) @binding(1) var albedo: texture_2d<f32>;
@group(0) @binding(2) var albedoSampler: sampler;

struct VertexIn {
  @location(0) position: vec2<f32>,
  @location(1) uv: vec2<f32>,
  @location(2) color: vec4<f32>,
};

struct VertexOut {
  @builtin(position) clip_position: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) color: vec4<f32>,
};

@vertex
fn vs_main(in: VertexIn) -> VertexOut {
  var out: VertexOut;
  out.clip_position = globals.viewProjection * vec4<f32>(in.position, 0.0, 1.0);
  out.uv = in.uv;
  out.color = in.color;
  return out;
}

@fragment
fn fs_main(in: VertexOut) -> @location(0) vec4<f32> {
  return textureSample(albedo, albedoSampler, in.uv) * in.color;
}
