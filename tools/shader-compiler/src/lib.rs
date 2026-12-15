//! 构建期 WGSL → GLSL ES 3.00 转译（naga）。
//!
//! 这是 ADR-0008 的构建期工具链：WGSL 是唯一事实来源，GLSL ES 3.00 变体只是
//! 构建产物，不进入运行时。本 crate 只负责“读一个 WGSL 文件 → 每个 vertex /
//! fragment 入口输出一段 GLSL + 绑定映射”，不做运行时转译，也不手写 GLSL。
//!
//! 约束：
//! - GLSL 版本固定为 `300 es`（WebGL2 只支持 GLSL ES 3.00，不能用 310 es）。
//! - `@compute` 入口、storage buffer / storage texture 属于共享着色器的禁用特性，
//!   由构建期 TS linter 拦截；本工具也会拒绝 compute 入口，避免静默产出半套变体。
//! - 不实现 WGSL → GLSL 翻译逻辑，全部交给 naga 的 `wgsl-in` / `glsl-out`。

use std::fmt;
use std::fmt::Write as _;

use naga::back::glsl;
use naga::valid::{Capabilities, ValidationFlags, Validator};
use naga::{AddressSpace, Module, ShaderStage};

/// 与 Cargo.toml 中锁定的 naga 版本保持一致（构建期工具，不进入运行时）。
pub const NAGA_VERSION: &str = "31.0.1";

/// WebGL2 只接受 GLSL ES 3.00；310 es 无法在 WebGL2 中编译。
pub const GLSL_ES_VERSION: u16 = 300;

/// 一个 WGSL 绑定在 GLSL 侧的名字与定位信息。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BindingRef {
    pub name: String,
    pub group: u32,
    pub binding: u32,
}

/// WGSL 的 uniform buffer → GLSL uniform block 映射。
///
/// GLSL ES 3.00 不支持 `layout(binding = N)`，因此 `glsl_name` 是 WebGL2 后端
/// 调用 `glGetUniformBlockIndex(program, glsl_name)` 时使用的名字。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UniformBlockMeta {
    pub wgsl_name: String,
    pub group: u32,
    pub binding: u32,
    pub glsl_name: String,
}

/// naga 在 GLSL 侧把 texture 与 sampler 合并成一个 `sampler2D`/`samplerCube` 变量。
/// 这里同时记录两侧的 WGSL 绑定，方便 WebGL2 后端把同一个 texture unit 分配给
/// 纹理与采样器。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TextureMeta {
    /// naga 生成的 GLSL sampler uniform 名（如 `_group_0_binding_1`）。
    pub glsl_name: String,
    pub texture: BindingRef,
    pub sampler: Option<BindingRef>,
    /// 是否由 naga 的反射信息确认与纹理配对；没有采集器时可能为 `None`。
    pub kind: &'static str,
}

/// 一个入口点对应的 GLSL 变体。
#[derive(Debug, Clone)]
pub struct StageOutput {
    pub stage: ShaderStage,
    pub entry_point: String,
    pub file_name: String,
    pub glsl: String,
    pub uniform_blocks: Vec<UniformBlockMeta>,
    pub textures: Vec<TextureMeta>,
}

/// 一次转译的全部产物（内存中）。
#[derive(Debug, Clone)]
pub struct Translation {
    pub source_path: String,
    pub prefix: String,
    pub meta_file_name: String,
    pub stages: Vec<StageOutput>,
}

impl Translation {
    /// naga 生成 GLSL 时的主版本（`#version 300 es`）。
    pub fn glsl_version(&self) -> u16 {
        GLSL_ES_VERSION
    }

    /// 生成绑定映射 meta JSON。字段只来自 naga 的 `ReflectionInfo` 与已解析 module，
    /// 不做猜测性补全。
    pub fn meta_json(&self) -> String {
        let mut out = String::new();
        out.push_str("{\n");
        out.push_str("  \"schemaVersion\": 1,\n");
        out.push_str(&format!(
            "  \"generator\": {},\n",
            json_string(&format!("vento-shader-compiler {}", env!("CARGO_PKG_VERSION")))
        ));
        out.push_str(&format!("  \"nagaVersion\": {},\n", json_string(NAGA_VERSION)));
        out.push_str(&format!("  \"source\": {},\n", json_string(&self.source_path)));
        out.push_str("  \"language\": \"glsl-es-300\",\n");
        out.push_str(&format!("  \"glslVersion\": {},\n", self.glsl_version()));
        out.push_str("  \"stages\": [\n");

        for (stage_index, stage) in self.stages.iter().enumerate() {
            out.push_str("    {\n");
            out.push_str(&format!(
                "      \"stage\": {},\n",
                json_string(stage_name(stage.stage))
            ));
            out.push_str(&format!(
                "      \"entryPoint\": {},\n",
                json_string(&stage.entry_point)
            ));
            out.push_str(&format!("      \"file\": {},\n", json_string(&stage.file_name)));
            out.push_str("      \"uniformBlocks\": [");
            for (i, block) in stage.uniform_blocks.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str("\n        {");
                out.push_str(&format!(
                    "\"group\": {}, \"binding\": {}, \"name\": {}, \"glslName\": {}",
                    block.group,
                    block.binding,
                    json_string(&block.wgsl_name),
                    json_string(&block.glsl_name)
                ));
                out.push('}');
            }
            if !stage.uniform_blocks.is_empty() {
                out.push_str("\n      ");
            }
            out.push_str("],\n");

            out.push_str("      \"textures\": [");
            for (i, texture) in stage.textures.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str("\n        {\"kind\": ");
                out.push_str(&json_string(texture.kind));
                out.push_str(", \"glslName\": ");
                out.push_str(&json_string(&texture.glsl_name));
                out.push_str(", \"texture\": ");
                push_binding_ref(&mut out, &texture.texture);
                out.push_str(", \"sampler\": ");
                match &texture.sampler {
                    Some(sampler) => push_binding_ref(&mut out, sampler),
                    None => out.push_str("null"),
                }
                out.push('}');
            }
            if !stage.textures.is_empty() {
                out.push_str("\n      ");
            }
            out.push_str("]\n");
            out.push_str("    }");
            if stage_index + 1 < self.stages.len() {
                out.push(',');
            }
            out.push('\n');
        }

        out.push_str("  ]\n");
        out.push_str("}\n");
        out
    }
}

#[derive(Debug)]
pub enum TranslateError {
    /// naga 解析 WGSL 失败；`report` 带文件与行列。
    Parse { message: String, report: String },
    /// naga 校验 module 失败。
    Validate { message: String },
    /// 入口点集合不满足共享着色器约束（如 compute）。
    Stage { message: String },
    /// naga GLSL 后端写某个入口点失败。
    Glsl {
        entry_point: String,
        stage: &'static str,
        message: String,
    },
}

impl fmt::Display for TranslateError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            TranslateError::Parse { message, report } => {
                if report.trim().is_empty() {
                    write!(f, "WGSL parse error: {message}")
                } else {
                    write!(f, "{report}")
                }
            }
            TranslateError::Validate { message } => write!(f, "WGSL validation error: {message}"),
            TranslateError::Stage { message } => write!(f, "{message}"),
            TranslateError::Glsl {
                entry_point,
                stage,
                message,
            } => write!(
                f,
                "naga GLSL ES 300 输出失败（{stage} 入口 `{entry_point}`）: {message}"
            ),
        }
    }
}

impl std::error::Error for TranslateError {}

fn stage_name(stage: ShaderStage) -> &'static str {
    match stage {
        ShaderStage::Vertex => "vertex",
        ShaderStage::Fragment => "fragment",
        ShaderStage::Compute => "compute",
        ShaderStage::Task => "task",
        ShaderStage::Mesh => "mesh",
        ShaderStage::RayGeneration => "ray-generation",
        ShaderStage::Miss => "miss",
        ShaderStage::AnyHit => "any-hit",
        ShaderStage::ClosestHit => "closest-hit",
    }
}

fn stage_rank(stage: ShaderStage) -> u8 {
    // 固定 vertex 在前、fragment 在后，保证产物与 meta 顺序稳定。
    match stage {
        ShaderStage::Vertex => 0,
        ShaderStage::Fragment => 1,
        ShaderStage::Compute
        | ShaderStage::Task
        | ShaderStage::Mesh
        | ShaderStage::RayGeneration
        | ShaderStage::Miss
        | ShaderStage::AnyHit
        | ShaderStage::ClosestHit => 2,
    }
}

/// 把一个 WGSL 源转译为 WebGL2 的 vertex / fragment 变体。
///
/// `prefix` 只影响输出文件名与 meta，不参与 npm/naga 模块名。
pub fn translate(
    source: &str,
    source_path: &str,
    prefix: &str,
) -> Result<Translation, TranslateError> {
    let module = naga::front::wgsl::parse_str(source).map_err(|err| TranslateError::Parse {
        message: err.to_string(),
        report: err.emit_to_string_with_path(source, source_path),
    })?;

    // 用完整的 naga capability 做语义校验；GLSL ES 300 的 *输出能力* 由
    // GLSL writer 的 version/feature 检查与构建期 linter 共同兜底。
    let mut validator = Validator::new(ValidationFlags::all(), Capabilities::all());
    let module_info = validator
        .validate(&module)
        .map_err(|err| TranslateError::Validate {
            message: format!("{err:?}"),
        })?;

    if module.entry_points.is_empty() {
        return Err(TranslateError::Stage {
            message: "WGSL 中没有入口点；共享着色器至少需要一个 @vertex 或 @fragment 入口".into(),
        });
    }

    for entry in &module.entry_points {
        if !matches!(entry.stage, ShaderStage::Vertex | ShaderStage::Fragment) {
            let reason = if entry.stage == ShaderStage::Compute {
                "共享着色器禁止 Compute（ADR-0008 §3）；Compute 着色器必须独立成文件，\
                 只用于 WebGPU"
                    .to_string()
            } else {
                format!("GLSL ES 3.00 / WebGL2 不支持 {} 阶段", stage_name(entry.stage))
            };
            return Err(TranslateError::Stage {
                message: format!(
                    "不支持转译 @{} 入口 `{}`：{reason}",
                    stage_name(entry.stage),
                    entry.name
                ),
            });
        }
    }

    let mut entries: Vec<_> = module
        .entry_points
        .iter()
        .filter(|entry| matches!(entry.stage, ShaderStage::Vertex | ShaderStage::Fragment))
        .collect();
    entries.sort_by_key(|entry| (stage_rank(entry.stage), entry.name.clone()));

    if entries.is_empty() {
        return Err(TranslateError::Stage {
            message: "没有可转译的 @vertex / @fragment 入口".into(),
        });
    }

    let mut stage_counts = std::collections::BTreeMap::<u8, usize>::new();
    for entry in &entries {
        *stage_counts.entry(stage_rank(entry.stage)).or_insert(0) += 1;
    }

    let mut stages = Vec::with_capacity(entries.len());
    for entry in entries {
        let file_name = if stage_counts.get(&stage_rank(entry.stage)).copied().unwrap_or(0) > 1 {
            // 同一 stage 有多个入口时把入口名带进文件名，避免互相覆盖。
            format!(
                "{}.{}.{}.webgl2.glsl",
                prefix,
                stage_name(entry.stage),
                entry.name
            )
        } else {
            format!("{}.{}.webgl2.glsl", prefix, stage_name(entry.stage))
        };

        let output = write_entry_point(
            &module,
            &module_info,
            entry,
            &file_name,
            source_path,
        )?;
        stages.push(output);
    }

    Ok(Translation {
        source_path: source_path.to_string(),
        prefix: prefix.to_string(),
        meta_file_name: format!("{prefix}.webgl2.meta.json"),
        stages,
    })
}

fn write_entry_point(
    module: &Module,
    module_info: &naga::valid::ModuleInfo,
    entry: &naga::EntryPoint,
    file_name: &str,
    _source_path: &str,
) -> Result<StageOutput, TranslateError> {
    let stage_text = stage_name(entry.stage);

    let options = glsl::Options {
        // WebGL2 只接受 300 es；is_webgl 开启 WebGL 特有的处理。
        version: glsl::Version::Embedded {
            version: GLSL_ES_VERSION,
            is_webgl: true,
        },
        // naga 默认值：把 WebGPU 的 clip space（Y 向上、Z 0..1）调整到 GL 约定。
        writer_flags: glsl::WriterFlags::ADJUST_COORDINATE_SPACE,
        binding_map: glsl::BindingMap::default(),
        zero_initialize_workgroup_memory: true,
    };
    let pipeline_options = glsl::PipelineOptions {
        entry_point: entry.name.clone(),
        shader_stage: entry.stage,
        multiview: None,
    };

    let mut glsl_source = String::new();
    let reflection = {
        let mut writer = glsl::Writer::new(
            &mut glsl_source,
            module,
            module_info,
            &options,
            &pipeline_options,
            naga::proc::BoundsCheckPolicies::default(),
        )
        .map_err(|err| TranslateError::Glsl {
            entry_point: entry.name.clone(),
            stage: stage_text,
            message: err.to_string(),
        })?;
        writer.write().map_err(|err| TranslateError::Glsl {
            entry_point: entry.name.clone(),
            stage: stage_text,
            message: err.to_string(),
        })?
    };

    let (uniform_blocks, textures) = collect_meta(module, &reflection);
    Ok(StageOutput {
        stage: entry.stage,
        entry_point: entry.name.clone(),
        file_name: file_name.to_string(),
        glsl: glsl_source,
        uniform_blocks,
        textures,
    })
}

fn collect_meta(
    module: &Module,
    reflection: &glsl::ReflectionInfo,
) -> (Vec<UniformBlockMeta>, Vec<TextureMeta>) {
    let mut uniform_blocks = Vec::new();

    for (handle, var) in module.global_variables.iter() {
        let Some(glsl_name) = reflection.uniforms.get(&handle) else {
            continue;
        };
        let Some(resource_binding) = var.binding else {
            continue;
        };

        let is_uniform = matches!(var.space, AddressSpace::Uniform);
        if !is_uniform {
            // storage buffer 在 ES 300 下会被 GLSL writer 拒绝；即使未来放开，
            // 这里也只记录 naga 明确反射到的 uniform block，避免把 storage 混进来。
            continue;
        }

        uniform_blocks.push(UniformBlockMeta {
            wgsl_name: var.name.clone().unwrap_or_default(),
            group: resource_binding.group,
            binding: resource_binding.binding,
            glsl_name: glsl_name.clone(),
        });
    }
    uniform_blocks.sort_by_key(|block| (block.group, block.binding, block.wgsl_name.clone()));

    let mut textures = Vec::new();
    for (glsl_name, mapping) in reflection.texture_mapping.iter() {
        let texture_var = &module.global_variables[mapping.texture];
        let Some(texture_binding) = texture_var.binding else {
            continue;
        };

        let sampler = mapping.sampler.and_then(|handle| {
            let sampler_var = &module.global_variables[handle];
            sampler_var.binding.map(|binding| BindingRef {
                name: sampler_var.name.clone().unwrap_or_default(),
                group: binding.group,
                binding: binding.binding,
            })
        });

        let kind = match module.types[texture_var.ty].inner {
            naga::TypeInner::Image { class, .. } => match class {
                naga::ImageClass::Sampled { .. } => "sampled-texture",
                naga::ImageClass::Depth { .. } => "depth-texture",
                naga::ImageClass::Storage { .. } => "storage-texture",
                naga::ImageClass::External => "external-texture",
            },
            _ => "texture",
        };

        textures.push(TextureMeta {
            glsl_name: glsl_name.clone(),
            texture: BindingRef {
                name: texture_var.name.clone().unwrap_or_default(),
                group: texture_binding.group,
                binding: texture_binding.binding,
            },
            sampler,
            kind,
        });
    }
    textures.sort_by_key(|texture| {
        (
            texture.texture.group,
            texture.texture.binding,
            texture.glsl_name.clone(),
        )
    });

    (uniform_blocks, textures)
}

fn push_binding_ref(out: &mut String, binding: &BindingRef) {
    out.push_str("{\"group\": ");
    out.push_str(&binding.group.to_string());
    out.push_str(", \"binding\": ");
    out.push_str(&binding.binding.to_string());
    out.push_str(", \"name\": ");
    out.push_str(&json_string(&binding.name));
    out.push('}');
}

fn json_string(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for c in value.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                // 控制字符（除已处理的 \n\r\t）转义。
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn fixture_path(name: &str) -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("tests")
            .join("fixtures")
            .join("shaders")
            .join(name)
    }

    #[test]
    fn translates_valid_fixture_into_two_es300_variants() {
        let path = fixture_path("valid/basic.wgsl");
        let source = std::fs::read_to_string(&path).unwrap();
        let translation = translate(&source, "tests/fixtures/shaders/valid/basic.wgsl", "basic")
            .expect("fixture should translate");

        assert_eq!(translation.stages.len(), 2);
        let vertex = translation
            .stages
            .iter()
            .find(|stage| stage.stage == ShaderStage::Vertex)
            .unwrap();
        let fragment = translation
            .stages
            .iter()
            .find(|stage| stage.stage == ShaderStage::Fragment)
            .unwrap();

        assert_eq!(vertex.entry_point, "vs_main");
        assert_eq!(fragment.entry_point, "fs_main");
        for stage in [vertex, fragment] {
            assert!(
                stage.glsl.starts_with("#version 300 es\n"),
                "{} must start with GLSL ES 3.00 version",
                stage.file_name
            );
            assert!(!stage.glsl.contains("#version 310 es"));
            assert!(stage.glsl.contains("precision highp float;"));
        }
        assert_eq!(vertex.file_name, "basic.vertex.webgl2.glsl");
        assert_eq!(fragment.file_name, "basic.fragment.webgl2.glsl");

        // 反射到的 uniform block 与 texture/sampler 绑定必须出现在 meta 中。
        assert_eq!(vertex.uniform_blocks.len(), 1);
        let block = &vertex.uniform_blocks[0];
        assert_eq!((block.group, block.binding), (0, 0));
        assert_eq!(block.wgsl_name, "globals");
        // naga 为每个 stage 生成唯一的 uniform block 名（`<Struct>_block_<N><Stage>`），
        // meta 必须原样记录，WebGL2 后端按 `glGetUniformBlockIndex` 查询。
        assert!(
            block.glsl_name.starts_with("Globals_block_"),
            "unexpected naga block name: {}",
            block.glsl_name
        );
        assert!(vertex.glsl.contains(&format!("uniform {} {{", block.glsl_name)));

        assert_eq!(fragment.uniform_blocks.len(), 1);
        assert_eq!(fragment.textures.len(), 1);
        let texture = &fragment.textures[0];
        assert_eq!(texture.kind, "sampled-texture");
        assert_eq!((texture.texture.group, texture.texture.binding), (0, 1));
        let sampler = texture.sampler.as_ref().unwrap();
        assert_eq!((sampler.group, sampler.binding), (0, 2));
        assert!(fragment.glsl.contains(&texture.glsl_name));

        let meta = translation.meta_json();
        assert!(meta.contains("\"stage\": \"vertex\""));
        assert!(meta.contains("\"stage\": \"fragment\""));
        assert!(meta.contains("\"entryPoint\": \"vs_main\""));
        assert!(meta.contains(&format!("\"glslName\": \"{}\"", block.glsl_name)));
        assert!(meta.contains(&texture.glsl_name));
        // meta 必须是合法 JSON：本 crate 不引 serde，因此至少校验结构与转义。
        assert!(meta.trim_start().starts_with('{'));
        assert!(meta.trim_end().ends_with('}'));
    }

    #[test]
    fn rejects_compute_entry_points() {
        let path = fixture_path("invalid/compute.wgsl");
        let source = std::fs::read_to_string(&path).unwrap();
        let error = translate(&source, "tests/fixtures/shaders/invalid/compute.wgsl", "compute")
            .expect_err("compute must be rejected");
        assert!(error.to_string().contains("@compute"));
    }

    #[test]
    fn reports_parse_errors_with_location() {
        let source = "@vertex\nfn vs_main() -> @builtin(position) vec4<f32> {\n  return vec4<f32>(;\n}\n";
        let error = translate(source, "broken.wgsl", "broken").expect_err("must fail");
        let report = error.to_string();
        assert!(report.contains("broken.wgsl"), "report: {report}");
        assert!(report.contains("error"), "report: {report}");
    }
}
