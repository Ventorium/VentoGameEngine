// 3D 受光网格着色器（P6 首个垂直切片，WGSL 唯一事实来源）。
//
// 约定：
// - 世界坐标右手系、Y 向上；相机沿 -Z 观察；投影矩阵采用 WebGPU NDC（z ∈ [0,1]）。
// - group(0) binding(0) SceneGlobals：每帧场景参数（128 字节，std140 对齐）。
// - group(1) binding(0) ObjectUniforms：每物体参数（160 字节，std140 对齐）。
// - lightDirection.xyz 是「从表面指向光源」的单位向量；漫反射 = max(dot(N, L), 0)。
// - 颜色按线性 RGB 计算并 clamp 到 [0,1] 输出（RGBA8 目标）；alpha = baseColor.a。
// - params.x 为 emissive 标量（默认 0）；params.yzw 保留，必须写 0。
// - 顶点输入 location 0/1/2：position(vec3) / normal(vec3) / uv(vec2)，
//   与 renderer-3d 的交错顶点布局（stride 32 字节）一致。
// - 光照模型：Lambert 漫反射 + 环境光 + 自发光；无高光/纹理/PBR/阴影。

struct SceneGlobals {
    viewProjection: mat4x4<f32>,
    cameraPosition: vec4<f32>,
    lightDirection: vec4<f32>,
    lightColor: vec4<f32>,
    ambientColor: vec4<f32>,
};

struct ObjectUniforms {
    model: mat4x4<f32>,
    normalMatrix: mat4x4<f32>,
    baseColor: vec4<f32>,
    // x = emissive 标量；y/z/w 保留（0）。
    params: vec4<f32>,
};

@group(0) @binding(0) var<uniform> sceneGlobals: SceneGlobals;
@group(1) @binding(0) var<uniform> objectUniforms: ObjectUniforms;

struct VertexInput {
    @location(0) position: vec3<f32>,
    @location(1) normal: vec3<f32>,
    @location(2) uv: vec2<f32>,
};

struct VertexOutput {
    @builtin(position) clipPosition: vec4<f32>,
    @location(0) worldNormal: vec3<f32>,
    @location(1) uv: vec2<f32>,
};

@vertex
fn vs_main(input: VertexInput) -> VertexOutput {
    var output: VertexOutput;
    let worldPosition = objectUniforms.model * vec4<f32>(input.position, 1.0);
    output.clipPosition = sceneGlobals.viewProjection * worldPosition;
    output.worldNormal = (objectUniforms.normalMatrix * vec4<f32>(input.normal, 0.0)).xyz;
    output.uv = input.uv;
    return output;
}

@fragment
fn fs_main(input: VertexOutput) -> @location(0) vec4<f32> {
    let normal = normalize(input.worldNormal);
    let lightDirection = normalize(sceneGlobals.lightDirection.xyz);
    let diffuse = max(dot(normal, lightDirection), 0.0);
    let lighting = sceneGlobals.ambientColor.rgb + sceneGlobals.lightColor.rgb * diffuse;
    let base = objectUniforms.baseColor;
    let rgb = base.rgb * lighting + base.rgb * objectUniforms.params.x;
    let color = vec4<f32>(
        clamp(rgb, vec3<f32>(0.0), vec3<f32>(1.0)),
        clamp(base.a, 0.0, 1.0),
    );
    return color;
}
