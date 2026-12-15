// 反例：共享着色器禁止未列入白名单的 enable 扩展（ADR-0008 §3）。
// 用于构建期 linter 测试。

enable f16;

@fragment
fn fs_main() -> @location(0) vec4<f32> {
  return vec4<f32>(0.0, 0.0, 0.0, 1.0);
}
