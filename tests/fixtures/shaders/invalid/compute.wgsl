// 反例：共享着色器禁止 @compute 入口（ADR-0008 §3）。
// 用于构建期 linter 测试；不应被转译或打包。

@compute @workgroup_size(1)
fn cs_main() {
}
