//! VentoGame WASM math kernel.
//!
//! 约定（详见 `docs/architecture/03-wasm-boundary.md` 与 `docs/adr/0003-rust-wasm-handwritten-c-abi.md`）：
//!
//! - 手写 C ABI，**不使用 wasm-bindgen / wasm-pack**。
//! - **不导出 `WebAssembly.Global`**（微信小游戏 iOS 不支持）。
//! - 入口函数一律**批量处理**：一次调用处理整批数据，禁止逐元素跨边界调用。
//! - 所有入口显式接收缓冲区长度并做校验，返回状态码而不是 panic。
//! - 不依赖 SIMD / 多线程 / SharedArrayBuffer。

use std::alloc::{alloc, dealloc, Layout};
use std::slice;

/// ABI 版本。JS 侧加载后必须校验，不匹配则回退到 TS 实现。
pub const ABI_VERSION: u32 = 1;

/// 成功
const STATUS_OK: u32 = 0;
/// 参数无效（空指针、长度不符、缓冲区大小不匹配）
const STATUS_INVALID_ARGUMENT: u32 = 1;

/// 2D 仿射矩阵元素个数：`[a, b, c, d, tx, ty]`
///
/// 变换约定（与 Canvas `setTransform(a, b, c, d, e, f)` 一致）：
///
/// ```text
/// x' = a * x + c * y + tx
/// y' = b * x + d * y + ty
/// ```
pub const MAT2D_LEN: usize = 6;

/// 缓冲区对齐字节数（f32 / u32 所需）
const ALIGN: usize = 4;

/// 查询 ABI 版本。
#[no_mangle]
pub extern "C" fn vento_abi_version() -> u32 {
    ABI_VERSION
}

/// 在线性内存中分配 `size` 字节。失败返回空指针（0）。
///
/// JS 侧必须检查返回值，不得假设分配一定成功。
#[no_mangle]
pub extern "C" fn vento_alloc(size: usize) -> *mut u8 {
    if size == 0 {
        return std::ptr::null_mut();
    }
    match Layout::from_size_align(size, ALIGN) {
        Ok(layout) => unsafe { alloc(layout) },
        Err(_) => std::ptr::null_mut(),
    }
}

/// 释放由 [`vento_alloc`] 分配的内存。`size` 必须与分配时一致。
#[no_mangle]
pub extern "C" fn vento_free(ptr: *mut u8, size: usize) {
    if ptr.is_null() || size == 0 {
        return;
    }
    if let Ok(layout) = Layout::from_size_align(size, ALIGN) {
        unsafe { dealloc(ptr, layout) }
    }
}

/// 批量 2D 仿射变换：把一个矩阵应用到 N 个点上。
///
/// - `matrix`：`[a, b, c, d, tx, ty]`，长度必须为 6
/// - `points`：`[x0, y0, x1, y1, ...]`，长度必须为偶数
/// - `out`：长度必须与 `points` 相同
///
/// 返回 [`STATUS_OK`] 或 [`STATUS_INVALID_ARGUMENT`]。
#[no_mangle]
pub extern "C" fn math_transform_points_2d(
    matrix_ptr: *const f32,
    matrix_len: usize,
    points_ptr: *const f32,
    points_len: usize,
    out_ptr: *mut f32,
    out_len: usize,
) -> u32 {
    if matrix_ptr.is_null() || points_ptr.is_null() || out_ptr.is_null() {
        return STATUS_INVALID_ARGUMENT;
    }
    if matrix_len != MAT2D_LEN || points_len != out_len || points_len % 2 != 0 {
        return STATUS_INVALID_ARGUMENT;
    }

    // SAFETY: 指针非空且长度已由调用方保证与缓冲区一致（上方校验）。
    unsafe {
        let m = slice::from_raw_parts(matrix_ptr, MAT2D_LEN);
        let pts = slice::from_raw_parts(points_ptr, points_len);
        let out = slice::from_raw_parts_mut(out_ptr, out_len);

        let (a, b, c, d, tx, ty) = (m[0], m[1], m[2], m[3], m[4], m[5]);

        let mut i = 0;
        while i < points_len {
            let x = pts[i];
            let y = pts[i + 1];
            out[i] = a * x + c * y + tx;
            out[i + 1] = b * x + d * y + ty;
            i += 2;
        }
    }

    STATUS_OK
}

/// 批量 2D 仿射矩阵相乘：`out[i] = a[i] * b[i]`（先应用 `b`，再应用 `a`）。
///
/// - `a` / `b` / `out`：每个矩阵 6 个 f32，长度必须相同且为 6 的倍数
///
/// 返回 [`STATUS_OK`] 或 [`STATUS_INVALID_ARGUMENT`]。
#[no_mangle]
pub extern "C" fn math_mat2d_mul_batch(
    a_ptr: *const f32,
    a_len: usize,
    b_ptr: *const f32,
    b_len: usize,
    out_ptr: *mut f32,
    out_len: usize,
) -> u32 {
    if a_ptr.is_null() || b_ptr.is_null() || out_ptr.is_null() {
        return STATUS_INVALID_ARGUMENT;
    }
    if a_len != b_len || a_len != out_len || a_len % MAT2D_LEN != 0 {
        return STATUS_INVALID_ARGUMENT;
    }

    // SAFETY: 指针非空且长度已由调用方保证与缓冲区一致（上方校验）。
    unsafe {
        let a = slice::from_raw_parts(a_ptr, a_len);
        let b = slice::from_raw_parts(b_ptr, b_len);
        let out = slice::from_raw_parts_mut(out_ptr, out_len);

        let mut i = 0;
        while i < a_len {
            let (a0, a1, a2, a3, a4, a5) = (a[i], a[i + 1], a[i + 2], a[i + 3], a[i + 4], a[i + 5]);
            let (b0, b1, b2, b3, b4, b5) = (b[i], b[i + 1], b[i + 2], b[i + 3], b[i + 4], b[i + 5]);

            // out = A ∘ B（先 B 后 A）
            out[i] = a0 * b0 + a2 * b1;
            out[i + 1] = a1 * b0 + a3 * b1;
            out[i + 2] = a0 * b2 + a2 * b3;
            out[i + 3] = a1 * b2 + a3 * b3;
            out[i + 4] = a0 * b4 + a2 * b5 + a4;
            out[i + 5] = a1 * b4 + a3 * b5 + a5;

            i += MAT2D_LEN;
        }
    }

    STATUS_OK
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn abi_version_is_stable() {
        assert_eq!(vento_abi_version(), 1);
    }

    #[test]
    fn alloc_and_free_roundtrip() {
        let ptr = vento_alloc(64);
        assert!(!ptr.is_null());
        vento_free(ptr, 64);
    }

    #[test]
    fn alloc_zero_returns_null() {
        assert!(vento_alloc(0).is_null());
    }

    #[test]
    fn transform_points_identity() {
        let m = [1.0f32, 0.0, 0.0, 1.0, 0.0, 0.0];
        let pts = [1.0f32, 2.0, -3.0, 4.0];
        let mut out = [0.0f32; 4];

        let status = math_transform_points_2d(
            m.as_ptr(),
            m.len(),
            pts.as_ptr(),
            pts.len(),
            out.as_mut_ptr(),
            out.len(),
        );

        assert_eq!(status, STATUS_OK);
        assert_eq!(out, pts);
    }

    #[test]
    fn transform_points_translate_and_scale() {
        // scale(2, 3) + translate(10, 20)
        let m = [2.0f32, 0.0, 0.0, 3.0, 10.0, 20.0];
        let pts = [1.0f32, 1.0, 0.0, 0.0];
        let mut out = [0.0f32; 4];

        let status = math_transform_points_2d(
            m.as_ptr(),
            m.len(),
            pts.as_ptr(),
            pts.len(),
            out.as_mut_ptr(),
            out.len(),
        );

        assert_eq!(status, STATUS_OK);
        assert_eq!(out, [12.0, 23.0, 10.0, 20.0]);
    }

    #[test]
    fn transform_points_rejects_bad_args() {
        let m = [1.0f32, 0.0, 0.0, 1.0, 0.0, 0.0];
        let pts = [1.0f32, 2.0];
        let mut out = [0.0f32; 2];

        // 矩阵长度错误
        assert_eq!(
            math_transform_points_2d(m.as_ptr(), 5, pts.as_ptr(), 2, out.as_mut_ptr(), 2),
            STATUS_INVALID_ARGUMENT
        );
        // out 长度与 points 不一致
        assert_eq!(
            math_transform_points_2d(m.as_ptr(), 6, pts.as_ptr(), 2, out.as_mut_ptr(), 4),
            STATUS_INVALID_ARGUMENT
        );
        // 空指针
        assert_eq!(
            math_transform_points_2d(std::ptr::null(), 6, pts.as_ptr(), 2, out.as_mut_ptr(), 2),
            STATUS_INVALID_ARGUMENT
        );
    }

    #[test]
    fn mat2d_mul_identity() {
        let ident = [1.0f32, 0.0, 0.0, 1.0, 0.0, 0.0];
        let other = [2.0f32, 0.0, 0.0, 3.0, 10.0, 20.0];
        let mut out = [0.0f32; 6];

        let status = math_mat2d_mul_batch(
            ident.as_ptr(),
            6,
            other.as_ptr(),
            6,
            out.as_mut_ptr(),
            6,
        );

        assert_eq!(status, STATUS_OK);
        assert_eq!(out, other);
    }

    #[test]
    fn mat2d_mul_matches_sequential_transform() {
        // A = translate(10, 0)，B = scale(2, 2)
        // out = A ∘ B：先放大再平移
        let a = [1.0f32, 0.0, 0.0, 1.0, 10.0, 0.0];
        let b = [2.0f32, 0.0, 0.0, 2.0, 0.0, 0.0];
        let mut out = [0.0f32; 6];

        let status = math_mat2d_mul_batch(a.as_ptr(), 6, b.as_ptr(), 6, out.as_mut_ptr(), 6);
        assert_eq!(status, STATUS_OK);

        // 用合成矩阵变换点 (1, 1)，应得 (12, 2)
        let pts = [1.0f32, 1.0];
        let mut transformed = [0.0f32; 2];
        let status = math_transform_points_2d(
            out.as_ptr(),
            6,
            pts.as_ptr(),
            2,
            transformed.as_mut_ptr(),
            2,
        );
        assert_eq!(status, STATUS_OK);
        assert_eq!(transformed, [12.0, 2.0]);
    }

    #[test]
    fn mat2d_mul_rejects_bad_args() {
        let a = [1.0f32; 6];
        let b = [1.0f32; 6];
        let mut out = [0.0f32; 6];

        // 长度不是 6 的倍数
        assert_eq!(
            math_mat2d_mul_batch(a.as_ptr(), 5, b.as_ptr(), 5, out.as_mut_ptr(), 5),
            STATUS_INVALID_ARGUMENT
        );
        // 长度不一致
        assert_eq!(
            math_mat2d_mul_batch(a.as_ptr(), 6, b.as_ptr(), 12, out.as_mut_ptr(), 6),
            STATUS_INVALID_ARGUMENT
        );
    }
}
