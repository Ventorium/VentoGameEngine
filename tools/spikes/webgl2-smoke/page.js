/*
 * VentoGame WebGL2 real-browser smoke (spike page).
 *
 * This page is plain browser JavaScript on purpose: it is not part of the engine
 * and must never import packages/graphics (graphics must not depend on the DOM).
 *
 * It clears the WebGL2 default framebuffer to RGBA(12, 34, 56, 255) and reads the
 * pixel back with readPixels. When generated shader artifacts are available it
 * additionally compiles and links the naga-produced GLSL ES 3.00 shaders. No GLSL
 * is written by this file.
 */
(() => {
  'use strict';

  const EXPECTED_RGBA = [12, 34, 56, 255];
  const SHADER_FILES = {
    vertex: 'basic.vertex.webgl2.glsl',
    fragment: 'basic.fragment.webgl2.glsl',
    meta: 'basic.webgl2.meta.json',
  };
  const LIMIT_PARAMETER_NAMES = [
    'MAX_TEXTURE_SIZE',
    'MAX_VERTEX_ATTRIBS',
    'MAX_TEXTURE_IMAGE_UNITS',
    'MAX_VERTEX_TEXTURE_IMAGE_UNITS',
    'MAX_COMBINED_TEXTURE_IMAGE_UNITS',
    'MAX_UNIFORM_BUFFER_BINDINGS',
    'MAX_UNIFORM_BLOCK_SIZE',
    'MAX_VERTEX_UNIFORM_BLOCKS',
    'MAX_FRAGMENT_UNIFORM_BLOCKS',
    'UNIFORM_BUFFER_OFFSET_ALIGNMENT',
    'MAX_COLOR_ATTACHMENTS',
    'MAX_DRAW_BUFFERS',
    'MAX_SAMPLES',
  ];
  const STRIDE_ATTEMPTS = [252, 255, 256];
  const STRIDE_ATTRIBUTE_INDEX = 0;
  const STRIDE_COMPONENT_COUNT = 4;
  const STRIDE_BUFFER_BYTES = 4096;
  // 0x82E5 is GL_MAX_VERTEX_ATTRIB_STRIDE (GLES 3.1 / GL 4.4), not a WebGL2
  // getParameter pname. It is queried here only to record the actual error.
  const MAX_VERTEX_ATTRIB_STRIDE = 0x82e5;

  function emptyLimits() {
    return { tested: false, source: 'gl.getParameter', parameters: {} };
  }

  function emptyCaps() {
    return { tested: false, extensions: {} };
  }

  function emptyStride() {
    return {
      tested: false,
      maxVertexAttribStrideConstant: {
        name: 'MAX_VERTEX_ATTRIB_STRIDE',
        constant: MAX_VERTEX_ATTRIB_STRIDE,
        present: null,
        type: null,
        value: null,
      },
      getParameterQuery: {
        pname: MAX_VERTEX_ATTRIB_STRIDE,
        queried: false,
        value: null,
        returnedNull: null,
        glError: null,
        threw: null,
      },
      attempts: [],
      setup: null,
      cleanup: { tested: false, glErrorAfterCleanup: [] },
    };
  }

  function emptyResult() {
    return {
      ok: false,
      failure: null,
      diagnostics: {
        userAgent: navigator.userAgent,
        visibilityState: document.visibilityState,
        location: location.href,
        secureContext: window.isSecureContext,
      },
      webgl2: {
        available: false,
        contextCreationError: null,
        version: null,
        shadingLanguageVersion: null,
        vendor: null,
        renderer: null,
        debugRendererInfo: { available: false, vendor: null, renderer: null },
        extensions: [],
        limits: emptyLimits(),
        caps: emptyCaps(),
        stride: emptyStride(),
      },
      pixel: {
        tested: false,
        passed: false,
        expected: EXPECTED_RGBA.slice(),
        actual: null,
        glError: null,
        contextAttributes: null,
        drawingBuffer: null,
        readPixelsCall: null,
      },
      shaders: {
        status: 'skipped',
        error: null,
      },
    };
  }

  function glErrorName(gl, code) {
    const names = [
      'NO_ERROR',
      'INVALID_ENUM',
      'INVALID_VALUE',
      'INVALID_OPERATION',
      'INVALID_FRAMEBUFFER_OPERATION',
      'OUT_OF_MEMORY',
      'CONTEXT_LOST_WEBGL',
    ];
    for (const name of names) {
      if (gl[name] === code) return name;
    }
    return '0x' + Number(code).toString(16);
  }

  function drainErrors(gl) {
    const errors = [];
    for (let i = 0; i < 64; i++) {
      const code = gl.getError();
      if (code === gl.NO_ERROR) break;
      errors.push(glErrorName(gl, code));
    }
    return errors;
  }

  function probeCaps(gl) {
    const extensions = {};
    for (const name of ['EXT_color_buffer_float', 'EXT_texture_filter_anisotropic']) {
      let available = false;
      let threw = null;
      try {
        available = gl.getExtension(name) !== null;
      } catch (error) {
        threw = error instanceof Error ? error.message : String(error);
      }
      extensions[name] = {
        extension: name,
        available,
        glError: glErrorName(gl, gl.getError()),
        threw,
      };
    }
    return { tested: true, extensions };
  }

  function probeLimits(gl) {
    const parameters = {};
    for (const name of LIMIT_PARAMETER_NAMES) {
      const pname = gl[name];
      const constantPresent = typeof pname === 'number';
      const entry = {
        pname: constantPresent ? pname : null,
        constantPresent,
        value: null,
        glError: null,
        threw: null,
      };
      if (constantPresent) {
        let value = null;
        try {
          value = gl.getParameter(pname);
        } catch (error) {
          entry.threw = error instanceof Error ? error.message : String(error);
        }
        const code = gl.getError();
        entry.value = typeof value === 'number' ? value : null;
        entry.glError = glErrorName(gl, code);
        const leftovers = drainErrors(gl);
        if (leftovers.length > 0) entry.extraErrors = leftovers;
      }
      parameters[name] = entry;
    }

    const anisotropy = gl.getExtension('EXT_texture_filter_anisotropic');
    const anisotropyEntry = {
      pname: null,
      constantPresent: false,
      value: null,
      glError: null,
      threw: null,
      extension: 'EXT_texture_filter_anisotropic',
      extensionAvailable: anisotropy !== null,
    };
    if (anisotropy) {
      const pname = anisotropy.MAX_TEXTURE_MAX_ANISOTROPY_EXT;
      anisotropyEntry.constantPresent = typeof pname === 'number';
      anisotropyEntry.pname = typeof pname === 'number' ? pname : null;
      if (typeof pname === 'number') {
        let value = null;
        try {
          value = gl.getParameter(pname);
        } catch (error) {
          anisotropyEntry.threw = error instanceof Error ? error.message : String(error);
        }
        const code = gl.getError();
        anisotropyEntry.value = typeof value === 'number' ? value : null;
        anisotropyEntry.glError = glErrorName(gl, code);
        const leftovers = drainErrors(gl);
        if (leftovers.length > 0) anisotropyEntry.extraErrors = leftovers;
      }
    }
    parameters.MAX_TEXTURE_MAX_ANISOTROPY_EXT = anisotropyEntry;
    return { tested: true, source: 'gl.getParameter', parameters };
  }

  // Probes the WebGL2 vertex attribute stride limit and the (non-queryable)
  // MAX_VERTEX_ATTRIB_STRIDE enum. All state is temporary and cleaned up, and
  // the error queue is drained so later clear/readPixels/GLSL checks are not
  // affected by this probe.
  function probeStride(gl) {
    const stride = emptyStride();
    stride.tested = true;
    const constant = gl.MAX_VERTEX_ATTRIB_STRIDE;
    stride.maxVertexAttribStrideConstant = {
      name: 'MAX_VERTEX_ATTRIB_STRIDE',
      constant: MAX_VERTEX_ATTRIB_STRIDE,
      present: typeof constant === 'number',
      type: typeof constant,
      value: typeof constant === 'number' ? constant : null,
    };

    drainErrors(gl);

    let queryValue = null;
    let queryThrew = null;
    try {
      queryValue = gl.getParameter(MAX_VERTEX_ATTRIB_STRIDE);
    } catch (error) {
      queryThrew = error instanceof Error ? error.message : String(error);
    }
    stride.getParameterQuery = {
      pname: MAX_VERTEX_ATTRIB_STRIDE,
      queried: true,
      value: typeof queryValue === 'number' ? queryValue : null,
      returnedNull: queryValue === null,
      glError: glErrorName(gl, gl.getError()),
      threw: queryThrew,
    };
    drainErrors(gl);

    let vao = null;
    let buffer = null;
    let setupThrew = null;
    try {
      vao = gl.createVertexArray();
      buffer = gl.createBuffer();
      if (vao && buffer) {
        gl.bindVertexArray(vao);
        gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
        gl.bufferData(gl.ARRAY_BUFFER, STRIDE_BUFFER_BYTES, gl.DYNAMIC_DRAW);
        gl.enableVertexAttribArray(STRIDE_ATTRIBUTE_INDEX);
      }
    } catch (error) {
      setupThrew = error instanceof Error ? error.message : String(error);
    }
    stride.setup = {
      vaoCreated: vao !== null,
      bufferCreated: buffer !== null,
      bufferBytes: STRIDE_BUFFER_BYTES,
      attributeIndex: STRIDE_ATTRIBUTE_INDEX,
      componentCount: STRIDE_COMPONENT_COUNT,
      glError: glErrorName(gl, gl.getError()),
      threw: setupThrew,
    };
    drainErrors(gl);

    if (vao && buffer) {
      for (const strideValue of STRIDE_ATTEMPTS) {
        const errorsBefore = drainErrors(gl);
        let threw = null;
        try {
          gl.vertexAttribPointer(
            STRIDE_ATTRIBUTE_INDEX,
            STRIDE_COMPONENT_COUNT,
            gl.FLOAT,
            false,
            strideValue,
            0,
          );
        } catch (error) {
          threw = error instanceof Error ? error.message : String(error);
        }
        const glError = glErrorName(gl, gl.getError());
        const leftoverErrors = drainErrors(gl);
        stride.attempts.push({
          stride: strideValue,
          call:
            'vertexAttribPointer(' +
            STRIDE_ATTRIBUTE_INDEX +
            ', ' +
            STRIDE_COMPONENT_COUNT +
            ', FLOAT, false, ' +
            strideValue +
            ', 0)',
          glError,
          accepted: glError === 'NO_ERROR' && threw === null,
          threw,
          errorsBefore,
          leftoverErrors,
        });
      }
    }

    let cleanupThrew = null;
    try {
      gl.disableVertexAttribArray(STRIDE_ATTRIBUTE_INDEX);
      gl.bindBuffer(gl.ARRAY_BUFFER, null);
      gl.bindVertexArray(null);
      if (buffer) gl.deleteBuffer(buffer);
      if (vao) gl.deleteVertexArray(vao);
    } catch (error) {
      cleanupThrew = error instanceof Error ? error.message : String(error);
    }
    stride.cleanup = {
      tested: vao !== null && buffer !== null,
      vaoDeleted: vao !== null,
      bufferDeleted: buffer !== null,
      threw: cleanupThrew,
      glErrorAfterCleanup: drainErrors(gl),
    };
    return stride;
  }

  function glTypeName(gl, type) {
    const names = [
      'FLOAT',
      'FLOAT_VEC2',
      'FLOAT_VEC3',
      'FLOAT_VEC4',
      'INT',
      'INT_VEC2',
      'INT_VEC3',
      'INT_VEC4',
      'BOOL',
      'BOOL_VEC2',
      'BOOL_VEC3',
      'BOOL_VEC4',
      'FLOAT_MAT2',
      'FLOAT_MAT3',
      'FLOAT_MAT4',
      'SAMPLER_2D',
      'SAMPLER_CUBE',
      'SAMPLER_3D',
      'SAMPLER_2D_SHADOW',
      'SAMPLER_2D_ARRAY',
      'SAMPLER_2D_ARRAY_SHADOW',
      'SAMPLER_CUBE_SHADOW',
      'INT_SAMPLER_2D',
      'UNSIGNED_INT',
      'UNSIGNED_INT_VEC2',
      'UNSIGNED_INT_VEC3',
      'UNSIGNED_INT_VEC4',
      'UNSIGNED_INT_SAMPLER_2D',
    ];
    for (const name of names) {
      if (gl[name] === type) return name;
    }
    return String(type);
  }

  async function fetchGenerated(file) {
    const response = await fetch('/shaders/' + file, {
      cache: 'no-store',
      signal: AbortSignal.timeout(5000),
    });
    if (response.status === 404) {
      return { file, missing: true, text: null, httpStatus: 404 };
    }
    if (!response.ok) {
      throw new Error('GET /shaders/' + file + ' returned HTTP ' + response.status);
    }
    return { file, missing: false, text: await response.text(), httpStatus: response.status };
  }

  function fileReport(loaded) {
    const report = {};
    for (const key of Object.keys(loaded)) {
      const entry = loaded[key];
      report[key] = {
        file: entry.file,
        missing: entry.missing,
        httpStatus: entry.httpStatus,
        bytes: entry.missing ? null : new TextEncoder().encode(entry.text).byteLength,
      };
    }
    return report;
  }

  function compileStage(gl, shaderType, source) {
    const shader = gl.createShader(shaderType);
    if (!shader) {
      return {
        shader: null,
        compiled: false,
        infoLog: 'gl.createShader returned null',
        firstLine: '',
        bytes: 0,
      };
    }
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    const compiled = Boolean(gl.getShaderParameter(shader, gl.COMPILE_STATUS));
    const infoLog = gl.getShaderInfoLog(shader) || '';
    return {
      shader,
      compiled,
      infoLog,
      firstLine: source.split(/\r?\n/, 1)[0].trim(),
      bytes: new TextEncoder().encode(source).byteLength,
    };
  }

  function reflectProgram(gl, program, meta) {
    const attributes = [];
    const attributeCount = Number(gl.getProgramParameter(program, gl.ACTIVE_ATTRIBUTES) || 0);
    for (let i = 0; i < attributeCount; i++) {
      const info = gl.getActiveAttrib(program, i);
      if (!info) continue;
      attributes.push({
        name: info.name,
        location: gl.getAttribLocation(program, info.name),
        type: glTypeName(gl, info.type),
        size: info.size,
      });
    }

    const uniforms = [];
    const uniformCount = Number(gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS) || 0);
    for (let i = 0; i < uniformCount; i++) {
      const info = gl.getActiveUniform(program, i);
      if (!info) continue;
      const blockIndex = gl.getActiveUniforms(program, [i], gl.UNIFORM_BLOCK_INDEX)[0];
      uniforms.push({
        name: info.name,
        type: glTypeName(gl, info.type),
        size: info.size,
        uniformBlockIndex: typeof blockIndex === 'number' ? blockIndex : null,
      });
    }

    const blockNames = [];
    if (meta && Array.isArray(meta.stages)) {
      for (const stage of meta.stages) {
        if (!stage || !Array.isArray(stage.uniformBlocks)) continue;
        for (const block of stage.uniformBlocks) {
          if (block && typeof block.glslName === 'string') blockNames.push(block.glslName);
        }
      }
    }
    const uniformBlocks = blockNames.map((glslName) => {
      const index = gl.getUniformBlockIndex(program, glslName);
      let dataSize = null;
      if (index !== gl.INVALID_INDEX) {
        dataSize = gl.getActiveUniformBlockParameter(program, index, gl.UNIFORM_BLOCK_DATA_SIZE);
      }
      return {
        glslName,
        index,
        active: index !== gl.INVALID_INDEX,
        dataSize: typeof dataSize === 'number' ? dataSize : null,
      };
    });

    return { attributes, uniforms, uniformBlocks };
  }

  // Compiles/links ONLY the generated GLSL artifacts; this file contains no GLSL.
  async function runShaders(gl) {
    const entries = Object.entries(SHADER_FILES);
    const loadedEntries = await Promise.all(
      entries.map(async ([key, file]) => [key, await fetchGenerated(file)]),
    );
    const loaded = Object.fromEntries(loadedEntries);
    const files = fileReport(loaded);
    const missing = Object.values(loaded)
      .filter((entry) => entry.missing)
      .map((entry) => entry.file);

    if (missing.length > 0) {
      return {
        status: 'skipped',
        error:
          'generated shader artifacts missing (HTTP 404): ' +
          missing.join(', ') +
          '. Run "bun run build:shaders".',
        files,
      };
    }

    let meta;
    try {
      meta = JSON.parse(loaded.meta.text);
    } catch (error) {
      return {
        status: 'failed',
        error: 'meta JSON parse failed: ' + String(error),
        files,
      };
    }

    const vertex = compileStage(gl, gl.VERTEX_SHADER, loaded.vertex.text);
    const fragment = compileStage(gl, gl.FRAGMENT_SHADER, loaded.fragment.text);
    const stages = {
      vertex: {
        file: loaded.vertex.file,
        bytes: vertex.bytes,
        firstLine: vertex.firstLine,
        compiled: vertex.compiled,
        infoLog: vertex.infoLog,
      },
      fragment: {
        file: loaded.fragment.file,
        bytes: fragment.bytes,
        firstLine: fragment.firstLine,
        compiled: fragment.compiled,
        infoLog: fragment.infoLog,
      },
    };
    const metaSummary = {
      schemaVersion: meta.schemaVersion,
      generator: meta.generator,
      nagaVersion: meta.nagaVersion,
      language: meta.language,
      glslVersion: meta.glslVersion,
      stages: Array.isArray(meta.stages)
        ? meta.stages.map((stage) => ({
            stage: stage.stage,
            entryPoint: stage.entryPoint,
            file: stage.file,
          }))
        : [],
    };

    if (!vertex.compiled || !fragment.compiled) {
      if (vertex.shader) gl.deleteShader(vertex.shader);
      if (fragment.shader) gl.deleteShader(fragment.shader);
      const logs = [];
      if (!vertex.compiled) logs.push('vertex: ' + (vertex.infoLog || '(no info log)'));
      if (!fragment.compiled) logs.push('fragment: ' + (fragment.infoLog || '(no info log)'));
      return {
        status: 'failed',
        error: 'GLSL compile failed: ' + logs.join(' | '),
        files,
        meta: metaSummary,
        stages,
      };
    }

    const program = gl.createProgram();
    if (!program) {
      gl.deleteShader(vertex.shader);
      gl.deleteShader(fragment.shader);
      return {
        status: 'failed',
        error: 'gl.createProgram returned null',
        files,
        meta: metaSummary,
        stages,
      };
    }
    gl.attachShader(program, vertex.shader);
    gl.attachShader(program, fragment.shader);
    gl.linkProgram(program);
    const linked = Boolean(gl.getProgramParameter(program, gl.LINK_STATUS));
    const linkLog = gl.getProgramInfoLog(program) || '';

    if (!linked) {
      gl.deleteProgram(program);
      gl.deleteShader(vertex.shader);
      gl.deleteShader(fragment.shader);
      return {
        status: 'failed',
        error: 'program link failed: ' + (linkLog || '(no info log)'),
        files,
        meta: metaSummary,
        stages,
        program: { linked, infoLog: linkLog },
      };
    }

    const reflection = reflectProgram(gl, program, meta);
    gl.deleteProgram(program);
    gl.deleteShader(vertex.shader);
    gl.deleteShader(fragment.shader);
    return {
      status: 'passed',
      error: null,
      files,
      meta: metaSummary,
      stages,
      program: { linked, infoLog: linkLog },
      reflection,
    };
  }

  async function run() {
    const result = emptyResult();
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 4;
      canvas.height = 4;
      canvas.style.width = '4px';
      canvas.style.height = '4px';
      document.body.appendChild(canvas);

      let contextCreationError = null;
      canvas.addEventListener('webglcontextcreationerror', (event) => {
        contextCreationError = event.statusMessage || 'unknown';
      });
      const gl = canvas.getContext('webgl2', {
        alpha: false,
        depth: true,
        stencil: false,
        antialias: false,
        preserveDrawingBuffer: true,
        powerPreference: 'high-performance',
      });
      result.webgl2.contextCreationError = contextCreationError;
      if (!gl) {
        result.failure = 'canvas.getContext("webgl2") returned null';
        return result;
      }

      result.webgl2.available = true;
      result.webgl2.version = gl.getParameter(gl.VERSION);
      result.webgl2.shadingLanguageVersion = gl.getParameter(gl.SHADING_LANGUAGE_VERSION);
      result.webgl2.vendor = gl.getParameter(gl.VENDOR);
      result.webgl2.renderer = gl.getParameter(gl.RENDERER);
      const debugInfo = gl.getExtension('WEBGL_debug_renderer_info');
      if (debugInfo) {
        result.webgl2.debugRendererInfo = {
          available: true,
          vendor: gl.getParameter(debugInfo.UNMASKED_VENDOR_WEBGL),
          renderer: gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL),
        };
      }
      result.webgl2.extensions = gl.getSupportedExtensions() || [];
      // Start the probes from an empty error queue so recorded errors are theirs.
      drainErrors(gl);
      result.webgl2.caps = probeCaps(gl);
      result.webgl2.limits = probeLimits(gl);
      result.webgl2.stride = probeStride(gl);
      // The probe drains its own errors; drain once more so the pixel test below
      // observes only errors from its own clear/readPixels calls.
      drainErrors(gl);

      // Clear the default framebuffer (4x4) to a known RGBA value and read it back.
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.disable(gl.SCISSOR_TEST);
      gl.clearColor(
        EXPECTED_RGBA[0] / 255,
        EXPECTED_RGBA[1] / 255,
        EXPECTED_RGBA[2] / 255,
        EXPECTED_RGBA[3] / 255,
      );
      gl.clear(gl.COLOR_BUFFER_BIT);
      const pixels = new Uint8Array(4);
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      const glError = gl.getError();
      const actual = Array.from(pixels);
      result.pixel = {
        tested: true,
        passed:
          actual.length === 4 && EXPECTED_RGBA.every((value, index) => actual[index] === value),
        expected: EXPECTED_RGBA.slice(),
        actual,
        glError: glErrorName(gl, glError),
        contextAttributes: gl.getContextAttributes(),
        drawingBuffer: { width: gl.drawingBufferWidth, height: gl.drawingBufferHeight },
        readPixelsCall: {
          x: 0,
          y: 0,
          width: 1,
          height: 1,
          format: 'RGBA',
          type: 'UNSIGNED_BYTE',
        },
      };

      try {
        result.shaders = await runShaders(gl);
      } catch (error) {
        result.shaders = {
          status: 'failed',
          error: 'shader verification threw: ' + (error instanceof Error ? error.message : String(error)),
        };
      }

      result.ok = result.pixel.passed && result.shaders.status !== 'failed';
      if (!result.ok) {
        if (!result.pixel.passed) {
          result.failure =
            'readPixels returned ' + JSON.stringify(actual) + ', expected ' + JSON.stringify(EXPECTED_RGBA);
        } else {
          result.failure = 'GLSL shader compile/link failed';
        }
      }
      return result;
    } catch (error) {
      result.failure = error instanceof Error ? error.stack || error.message : String(error);
      result.ok = false;
      return result;
    }
  }

  window.__SPIKE_RESULT__ = run().then((result) => {
    const status = document.getElementById('status');
    if (status) {
      status.textContent = JSON.stringify(
        {
          ok: result.ok,
          failure: result.failure,
          webgl2: result.webgl2.available,
          pixel: result.pixel.actual,
          shaders: result.shaders.status,
        },
        null,
        2,
      );
    }
    document.documentElement.dataset.spike = result.ok ? 'pass' : 'fail';
    return result;
  });
})();
