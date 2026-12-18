// 跨后端 builtin 语义像素探针（ADR-0019 §6 / ADR-0038）。
//
// 用途：在真实 WebGPU + WebGL2 上像素化验证 `@builtin(vertex_index)` 与
// `@builtin(instance_index)` 的引擎契约：索引绘制的 vertex_index 等于索引值
// （不含 baseVertex），instance_index 从 0 起（不含 firstInstance）。
//
// 几何：4 顶点 / 6 索引四边形，以 3 个实例绘制；instance_index 只改变 x 偏移，
// vertex_index 只改变顶点颜色分量，@location(1) 的逐实例属性（instanceMarker）
// 写入蓝色通道以验证 instance-step 顶点缓冲偏移。真实浏览器套件会以非零
// firstIndex / baseVertex / firstInstance 绘制，并在顶点/实例/索引缓冲前放置前缀数据，
// 从而同时覆盖「原生 builtin 归零 + 属性缓冲偏移仿真」的契约。
// WebGL2 的 naga GLSL 变体会固定翻转 clip.y，因此浏览器示例为 GLSL 变体使用 y 反向
// 的顶点缓冲（数据层补偿，不手写 GLSL），使两条路径的最终像素应当逐像素一致；
// 探针管线关闭背面剔除。
//
// 顶点槽位 0：@location(0) position: vec2<f32>（vertex-step）
// 顶点槽位 1：@location(1) instanceMarker: f32（instance-step）

struct VertexOut {
  @builtin(position) clipPosition: vec4<f32>,
  @location(0) color: vec4<f32>,
};

@vertex
fn vs_main(
  @location(0) position: vec2<f32>,
  @location(1) instanceMarker: f32,
  @builtin(vertex_index) vertexIndex: u32,
  @builtin(instance_index) instanceIndex: u32,
) -> VertexOut {
  let instanceOffset = (f32(instanceIndex) - 1.0) * 0.64;
  var out: VertexOut;
  out.clipPosition = vec4<f32>(position.x + instanceOffset, position.y, 0.0, 1.0);
  out.color = vec4<f32>(f32(vertexIndex) / 3.0, f32(instanceIndex) / 2.0, instanceMarker, 1.0);
  return out;
}

@fragment
fn fs_main(in: VertexOut) -> @location(0) vec4<f32> {
  return in.color;
}
