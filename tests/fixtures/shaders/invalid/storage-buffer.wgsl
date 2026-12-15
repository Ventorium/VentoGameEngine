// 反例：共享着色器禁止 storage buffer（WebGL2 无对应能力）。
// 用于构建期 linter 测试。

@group(0) @binding(0) var<storage, read> values: array<f32>;

@fragment
fn fs_main() -> @location(0) vec4<f32> {
  return vec4<f32>(values[0], 0.0, 0.0, 1.0);
}
