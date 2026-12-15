// 反例：共享着色器禁止 storage texture（texture_storage_* / textureStore）。
// 用于构建期 linter 测试。

@group(0) @binding(0) var output_image: texture_storage_2d<rgba8unorm, write>;

@fragment
fn fs_main() -> @location(0) vec4<f32> {
  textureStore(output_image, vec2<i32>(0, 0), vec4<f32>(1.0, 0.0, 0.0, 1.0));
  return vec4<f32>(0.0);
}
