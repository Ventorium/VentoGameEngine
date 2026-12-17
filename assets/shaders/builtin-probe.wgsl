// 跨后端 builtin 语义像素探针（ADR-0019 §6 / ADR-0038）。
//
// 用途：在真实 WebGPU + WebGL2 上像素化验证 `@builtin(vertex_index)` 与
// `@builtin(instance_index)` 的引擎契约：索引绘制的 vertex_index 等于索引值
// （不含 baseVertex），instance_index 从 0 起（不含 firstInstance）。
//
// 几何：4 顶点 / 6 索引四边形，以 3 个实例绘制；instance_index 只改变 x 偏移，
// vertex_index 只改变顶点颜色分量。WebGL2 的 naga GLSL 变体会固定翻转 clip.y，
// 因此浏览器示例为 GLSL 变体使用 y 反向的顶点缓冲（数据层补偿，不手写 GLSL），
// 使两条路径的最终像素应当逐像素一致；探针管线关闭背面剔除。
//
// 无 bind group；唯一顶点输入是 @location(0) position: vec2<f32>。

struct VertexOut {
  @builtin(position) clipPosition: vec4<f32>,
  @location(0) color: vec4<f32>,
};

@vertex
fn vs_main(
  @location(0) position: vec2<f32>,
  @builtin(vertex_index) vertexIndex: u32,
  @builtin(instance_index) instanceIndex: u32,
) -> VertexOut {
  let instanceOffset = (f32(instanceIndex) - 1.0) * 0.64;
  var out: VertexOut;
  out.clipPosition = vec4<f32>(position.x + instanceOffset, position.y, 0.0, 1.0);
  out.color = vec4<f32>(f32(vertexIndex) / 3.0, f32(instanceIndex) / 2.0, 0.25, 1.0);
  return out;
}

@fragment
fn fs_main(in: VertexOut) -> @location(0) vec4<f32> {
  return in.color;
}
