//! CLI: 读取一个 WGSL 源文件，输出 GLSL ES 3.00 vertex / fragment 变体 + meta JSON。
//!
//! 用法（由 `tools/build-shaders.ts` 调用，也可单独运行）：
//! ```text
//! vento-shader-compiler --input <file.wgsl> --output-dir <dir> [--name <prefix>]
//! ```
//!
//! 产物：
//! - `<prefix>.vertex.webgl2.glsl` / `<prefix>.fragment.webgl2.glsl`
//!   （同一 stage 有多个入口时：`<prefix>.<stage>.<entry>.webgl2.glsl`）
//! - `<prefix>.webgl2.meta.json`

use std::error::Error;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use vento_shader_compiler::translate;

const USAGE: &str = "\
用法: vento-shader-compiler --input <file.wgsl> --output-dir <dir> [--name <prefix>]

  --input, -i       输入 WGSL 文件（WGSL 是唯一事实来源）
  --output-dir, -o  输出目录（不存在会创建）
  --name            输出文件名前缀；缺省为输入文件去扩展名后的名字
  --help, -h        显示帮助

产物为构建期生成物，不应提交到版本库（ADR-0008）。";

#[derive(Debug)]
enum CliError {
    Usage(String),
    Translate(vento_shader_compiler::TranslateError),
    Io { context: String, source: std::io::Error },
}

impl std::fmt::Display for CliError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            CliError::Usage(message) => write!(f, "{message}"),
            CliError::Translate(error) => write!(f, "{error}"),
            CliError::Io { context, source } => write!(f, "{context}: {source}"),
        }
    }
}

impl Error for CliError {}

impl From<vento_shader_compiler::TranslateError> for CliError {
    fn from(error: vento_shader_compiler::TranslateError) -> Self {
        CliError::Translate(error)
    }
}

fn io_error(context: impl Into<String>, source: std::io::Error) -> CliError {
    CliError::Io {
        context: context.into(),
        source,
    }
}

struct Args {
    input: PathBuf,
    output_dir: PathBuf,
    name: Option<String>,
}

fn parse_args() -> Result<Option<Args>, CliError> {
    let mut input: Option<PathBuf> = None;
    let mut output_dir: Option<PathBuf> = None;
    let mut name: Option<String> = None;
    let mut argv = std::env::args().skip(1);

    while let Some(arg) = argv.next() {
        match arg.as_str() {
            "--help" | "-h" => {
                println!("{USAGE}");
                return Ok(None);
            }
            "--input" | "-i" => {
                let value = argv
                    .next()
                    .ok_or_else(|| CliError::Usage("--input 需要一个路径参数".into()))?;
                input = Some(PathBuf::from(value));
            }
            "--output-dir" | "-o" => {
                let value = argv
                    .next()
                    .ok_or_else(|| CliError::Usage("--output-dir 需要一个路径参数".into()))?;
                output_dir = Some(PathBuf::from(value));
            }
            "--name" => {
                let value = argv
                    .next()
                    .ok_or_else(|| CliError::Usage("--name 需要一个前缀参数".into()))?;
                name = Some(value);
            }
            other => {
                return Err(CliError::Usage(format!(
                    "未知参数 `{other}`；使用 --help 查看用法"
                )));
            }
        }
    }

    let input = input.ok_or_else(|| CliError::Usage("缺少 --input".into()))?;
    let output_dir = output_dir.ok_or_else(|| CliError::Usage("缺少 --output-dir".into()))?;
    Ok(Some(Args {
        input,
        output_dir,
        name,
    }))
}

fn run() -> Result<(), CliError> {
    let Some(args) = parse_args()? else {
        return Ok(());
    };

    let source = std::fs::read_to_string(&args.input)
        .map_err(|err| io_error(format!("读取 {} 失败", args.input.display()), err))?;
    let source_path = args.input.to_string_lossy().replace('\\', "/");
    let prefix = args.name.unwrap_or_else(|| {
        args.input
            .file_stem()
            .map(|stem| stem.to_string_lossy().into_owned())
            .unwrap_or_else(|| "shader".into())
    });

    let translation = translate(&source, &source_path, &prefix)?;

    std::fs::create_dir_all(&args.output_dir).map_err(|err| {
        io_error(
            format!("创建输出目录 {} 失败", args.output_dir.display()),
            err,
        )
    })?;

    for stage in &translation.stages {
        let path = Path::join(&args.output_dir, &stage.file_name);
        std::fs::write(&path, &stage.glsl)
            .map_err(|err| io_error(format!("写入 {} 失败", path.display()), err))?;
        println!(
            "  {} <- {}#{} ({} bytes)",
            path.display(),
            source_path,
            stage.entry_point,
            stage.glsl.len()
        );
    }

    let meta_path = args.output_dir.join(&translation.meta_file_name);
    std::fs::write(&meta_path, translation.meta_json())
        .map_err(|err| io_error(format!("写入 {} 失败", meta_path.display()), err))?;
    println!("  {} <- {} (bindings meta)", meta_path.display(), source_path);

    Ok(())
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(CliError::Usage(message)) => {
            eprintln!("参数错误: {message}\n\n{USAGE}");
            ExitCode::from(2)
        }
        Err(error) => {
            eprintln!("{error}");
            ExitCode::from(1)
        }
    }
}
