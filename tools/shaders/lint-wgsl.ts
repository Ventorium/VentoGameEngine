/**
 * 共享 WGSL 的构建期 linter（ADR-0008 §3）。
 *
 * 只拦截 WebGL2 无法表达、且不允许出现在「共享着色器」里的特性：
 * - `@compute` 入口（WebGL2 无 Compute；Compute 着色器必须独立成文件）
 * - `storage` buffer / `storage` pointer
 * - `texture_storage_*` 类型与 `textureStore` 写入
 * - `enable` 扩展（当前白名单为空）
 * - `textureSample`（隐式导数）出现在 `@vertex` 函数体内
 *
 * 这是构建期 linter，不是完整的 WGSL parser；它按词法规则扫描去注释后的源文本，
 * 报错带行列，供构建脚本在调用 naga 之前快速失败。
 */

export type WgslLintCode =
  | 'WGSL_COMPUTE_FORBIDDEN'
  | 'WGSL_STORAGE_FORBIDDEN'
  | 'WGSL_STORAGE_TEXTURE_FORBIDDEN'
  | 'WGSL_EXTENSION_FORBIDDEN'
  | 'WGSL_TEXTURE_SAMPLE_IN_VERTEX';

export interface WgslLintDiagnostic {
  readonly code: WgslLintCode;
  readonly message: string;
  /** 1-based line. */
  readonly line: number;
  /** 1-based column (code units / UTF-16 index in the line, 与编辑器一致). */
  readonly column: number;
  /** 0-based offset into the original source. */
  readonly offset: number;
}

interface RangeDiagnostic {
  readonly code: WgslLintCode;
  readonly message: string;
  readonly offset: number;
}

const FORBIDDEN_RULES: readonly {
  readonly code: WgslLintCode;
  readonly pattern: RegExp;
  readonly message: string;
}[] = [
  {
    code: 'WGSL_COMPUTE_FORBIDDEN',
    pattern: /@compute\b/g,
    message:
      '共享着色器禁止 @compute 入口；WebGL2 无 Compute。Compute 着色器必须独立成文件并声明 minFeatureLevel: 2（ADR-0008 §3）',
  },
  {
    code: 'WGSL_STORAGE_FORBIDDEN',
    pattern: /\b(?:var|ptr)\s*<\s*(?:storage|storage_buffer)\b/g,
    message:
      '共享着色器禁止 storage buffer / storage 地址空间；WebGL2 无法表达（ADR-0008 §3）。需要 storage 的着色器只能用于 WebGPU（L2）',
  },
  {
    code: 'WGSL_STORAGE_TEXTURE_FORBIDDEN',
    pattern: /\btexture_storage_[A-Za-z0-9_]*\b/g,
    message:
      '共享着色器禁止 texture_storage_* 类型；WebGL2 无法表达（ADR-0008 §3）。需要 storage texture 的着色器只能用于 WebGPU（L2）',
  },
  {
    code: 'WGSL_STORAGE_TEXTURE_FORBIDDEN',
    pattern: /\btextureStore\s*\(/g,
    message:
      '共享着色器禁止 textureStore 写入；WebGL2 无 storage texture（ADR-0008 §3）',
  },
  {
    code: 'WGSL_EXTENSION_FORBIDDEN',
    pattern: /\benable\b/g,
    message:
      '共享着色器禁止 enable 扩展（当前白名单为空）；请改用 WebGPU / WebGL2 共有的基础 WGSL 子集（ADR-0008 §3）',
  },
];

/**
 * 把注释替换成空格，保持长度与换行不变，这样后续正则的 offset 仍对应原始源码。
 * 支持嵌套块注释（WGSL 规范允许）。
 */
export function stripWgslComments(source: string): string {
  let out = '';
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      out += '  ';
      i += 2;
      while (i < source.length && source[i] !== '\n') {
        out += ' ';
        i += 1;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      out += '  ';
      i += 2;
      let depth = 1;
      while (i < source.length && depth > 0) {
        const c = source[i]!;
        const n = source[i + 1];
        if (c === '/' && n === '*') {
          depth += 1;
          out += '  ';
          i += 2;
        } else if (c === '*' && n === '/') {
          depth -= 1;
          out += '  ';
          i += 2;
        } else {
          out += c === '\n' ? '\n' : ' ';
          i += 1;
        }
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function lineStartsOf(source: string): number[] {
  const starts = [0];
  for (let i = 0; i < source.length; i++) {
    if (source[i] === '\n') {
      starts.push(i + 1);
    }
  }
  return starts;
}

function offsetToLineColumn(
  source: string,
  lineStarts: readonly number[],
  offset: number,
): { line: number; column: number } {
  let low = 0;
  let high = lineStarts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (lineStarts[mid]! <= offset) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  const clamped = Math.max(0, Math.min(offset, source.length));
  return { line: low + 1, column: clamped - lineStarts[low]! + 1 };
}

function collectForbiddenPatterns(source: string): RangeDiagnostic[] {
  const found: RangeDiagnostic[] = [];
  for (const rule of FORBIDDEN_RULES) {
    rule.pattern.lastIndex = 0;
    for (
      let match = rule.pattern.exec(source);
      match !== null;
      match = rule.pattern.exec(source)
    ) {
      found.push({ code: rule.code, message: rule.message, offset: match.index });
    }
  }
  return found;
}

/**
 * 查找所有 `@vertex` 函数体，并检查其中的 `textureSample(` 调用。
 *
 * 只检查直接写在 `@vertex` 函数体内的调用；不解析 helper 函数的调用图，
 * 因此通过 helper 间接在 vertex 中调用 textureSample 的情况不在此最小 linter
 * 的覆盖范围内（见最终报告已知限制）。
 */
function collectTextureSampleInVertex(source: string): RangeDiagnostic[] {
  const found: RangeDiagnostic[] = [];
  // 允许 @vertex 与 fn 之间还有其它函数属性（例如 @must_use）。
  const attrFn =
    /@(vertex|fragment|compute)\s+(?:(?:@[A-Za-z_]\w*(?:\s*\([^)]*\))?)\s+)*fn\s+[A-Za-z_]\w*/g;
  for (let match = attrFn.exec(source); match !== null; match = attrFn.exec(source)) {
    if (match[1] !== 'vertex') {
      continue;
    }
    const open = source.indexOf('{', attrFn.lastIndex);
    if (open < 0) {
      continue;
    }
    let depth = 0;
    let close = -1;
    for (let i = open; i < source.length; i++) {
      if (source[i] === '{') {
        depth += 1;
      } else if (source[i] === '}') {
        depth -= 1;
        if (depth === 0) {
          close = i;
          break;
        }
      }
    }
    if (close < 0) {
      continue;
    }
    const body = source.slice(open, close + 1);
    const sample = /\btextureSample\s*\(/g;
    for (let hit = sample.exec(body); hit !== null; hit = sample.exec(body)) {
      found.push({
        code: 'WGSL_TEXTURE_SAMPLE_IN_VERTEX',
        message:
          'textureSample 使用隐式导数，不能出现在 @vertex 阶段（GLSL ES 3.00 无隐式导数）；请改用 textureSampleLevel / textureSampleGrad，或把采样移到 @fragment（ADR-0008 §3）',
        offset: open + hit.index,
      });
    }
  }
  return found;
}

/**
 * 对一段 WGSL 源码执行共享着色器规则检查。返回空数组表示通过。
 * 诊断按偏移排序。
 */
export function lintWgsl(source: string): WgslLintDiagnostic[] {
  const sanitized = stripWgslComments(source);
  const starts = lineStartsOf(source);
  const found = [
    ...collectForbiddenPatterns(sanitized),
    ...collectTextureSampleInVertex(sanitized),
  ].sort((a, b) => a.offset - b.offset);

  return found.map((item) => {
    const { line, column } = offsetToLineColumn(source, starts, item.offset);
    return { ...item, line, column };
  });
}

/** 把诊断格式化为 `file:line:column: error CODE: message`，供构建脚本打印。 */
export function formatWgslDiagnostics(
  fileName: string,
  diagnostics: readonly WgslLintDiagnostic[],
): string {
  return diagnostics
    .map(
      (d) => `${fileName}:${d.line}:${d.column}: error ${d.code}: ${d.message}`,
    )
    .join('\n');
}
