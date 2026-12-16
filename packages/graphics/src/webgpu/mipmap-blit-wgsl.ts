// Generated from assets/shaders/mipmap-blit.wgsl; do not edit. 同步测试见 tests/mipmap-blit-wgsl.test.ts.
// 重新生成：bun run tools/build-engine-shaders.ts --emit-mipmap-blit-module
//
// 无 import / 无第三方依赖；仅含 WGSL 字符串（供后续 WebGPUResources.writeTexture
// mipmap 生成集成使用）。
export const MIPMAP_BLIT_WGSL = `// WebGPU mipmap 生成全屏 blit 着色器（P1 切片准备）。
//
// 用途：WebGPU 后端内部固定着色器。把源纹理的某个 mip 级别（源视图 baseMipLevel）
// 全屏绘制到目标纹理的下一级 mip（目标视图 baseMipLevel + 1、levelCount = 1），
// 由采样器完成 2x2 缩小（通常 linear 过滤 + clamp-to-edge）。它不同于 sprite-batch：
// 不需要顶点缓冲、索引缓冲或 UBO，入口点固定为 「vs_main」 / 「fs_main」。
// WGSL 是唯一事实来源；GLSL ES 3.00 变体仅由构建期 「tools/build-engine-shaders.ts」
// 经 naga 生成用于语法校验，WebGPU 运行期只消费 WGSL 文本。
// 「packages/graphics/src/webgpu/mipmap-blit-wgsl.ts」 与本文件逐字节同步，
// 同步测试见 「tests/mipmap-blit-wgsl.test.ts」。
//
// 绑定约定（group 0）：
//   @binding(0) sourceTexture: texture_2d<f32>  源 mip 纹理视图（sampleType = 'float'，可过滤）
//   @binding(1) sourceSampler: sampler          源采样器（建议 linear + clamp-to-edge）
//   fragment 输出 @location(0) vec4<f32>        写入目标 mip 颜色附件
//
// 坐标约定与「不镜像」推导（以 WebGPU 规范为准）：
// - NDC：x ∈ [-1, 1] 从左到右；y ∈ [-1, 1] 从下到上（y = +1 为屏幕顶部）。
// - framebuffer / 视口坐标原点在左上角、y 向下，所以 ndc.y = +1 对应 framebuffer 顶部
//   （framebuffer y = 0），ndc.y = -1 对应底部。
// - 纹理采样坐标：uv = (0, 0) 是纹理左上角（v = 0 为纹理顶部），uv = (1, 1) 是右下角。
// - 全屏三角形用 「@builtin(vertex_index)」 生成 3 个顶点，不绑定顶点缓冲或 UBO，clip 位置
//   与 UV 一一对应：
//     vertex_index 0: ndc = (-1, -1)  → uv = (0, 1)  屏幕左下 → 源纹理左下
//     vertex_index 1: ndc = ( 3, -1)  → uv = (2, 1)  右外侧（可见屏幕内 u 严格覆盖 0..1）
//     vertex_index 2: ndc = (-1,  3)  → uv = (0,-1)  上外侧（可见屏幕内 v 严格覆盖 0..1）
//   公式：uv = vec2<f32>(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5)。
//     ndc.x = -1（屏幕左侧）→ uv.x = 0（源左侧）；ndc.x = +1（屏幕右侧）→ uv.x = 1（源右侧）。
//     ndc.y = +1（屏幕顶部 / framebuffer y = 0）→ uv.y = 0（源纹理顶部）。
//     ndc.y = -1（屏幕底部）→ uv.y = 1（源纹理底部）。
//   因此可见屏幕区域 [-1, 1]^2 内插值得到 uv ∈ [0, 1]^2，源 texel (x, y) 写入目标
//   texel (x, y)，不上下翻转、也不左右镜像。
// - 目标像素中心 (px + 0.5, py + 0.5)（py 从顶部起算）映射到 uv
//   ((px + 0.5) / dstW, (py + 0.5) / dstH)，即源坐标 ((px + 0.5) * srcW / dstW,
//   (py + 0.5) * srcH / dstH)；当 dst 宽高为 src 的一半时正好落在每个 2x2 源 texel 块中心，
//   配合 linear 采样器即 2x2 平均（nearest 则取最近 texel）。
//
// 采样使用 textureSampleLevel(..., 0.0) 而不是 textureSample：
// - 显式 LOD 0 采样源视图的 baseMipLevel，不依赖屏幕空间导数，避免全屏三角形外侧顶点
//   或缩小 blit 场景下的导数 / mip 选择歧义。
// - 片段输出统一为 vec4<f32>；若目标格式通道更少（例如 R8 / RG8），由目标格式决定写入的
//   有效通道。真实 WebGPU 若对通道数有额外校验，后续集成再按需增加格式变体。

@group(0) @binding(0) var sourceTexture: texture_2d<f32>;
@group(0) @binding(1) var sourceSampler: sampler;

struct VertexOut {
  @builtin(position) clip_position: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) vertexIndex: u32) -> VertexOut {
  // 3 顶点全屏三角形覆盖整个 NDC 屏幕；不需要顶点缓冲和 UBO。
  let x = select(-1.0, 3.0, vertexIndex == 1u);
  let y = select(-1.0, 3.0, vertexIndex == 2u);
  let ndc = vec2<f32>(x, y);
  var out: VertexOut;
  out.clip_position = vec4<f32>(ndc, 0.0, 1.0);
  out.uv = vec2<f32>(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
  return out;
}

@fragment
fn fs_main(in: VertexOut) -> @location(0) vec4<f32> {
  return textureSampleLevel(sourceTexture, sourceSampler, in.uv, 0.0);
}
`;
