//! VentoGame WASM grid pathfinding kernel（可选模块 `@ventogame/wasm-path`）。
//!
//! 约定（详见 `docs/architecture/03-wasm-boundary.md` 与 `docs/adr/0003-rust-wasm-handwritten-c-abi.md`）：
//!
//! - 手写 C ABI，**不使用 wasm-bindgen / wasm-pack**。
//! - **不导出 `WebAssembly.Global`**（微信小游戏 iOS 不支持）。
//! - 每次入口调用处理**整个网格 / 整批查询**；禁止逐节点跨边界调用。
//! - 所有入口显式接收尺寸 / 容量并做校验，返回状态码而不是 panic。
//! - 不依赖 SIMD / 多线程 / SharedArrayBuffer；内部只使用 `std`（allocator + slice）。
//!
//! 网格约定：
//!
//! - 索引 `index = y * width + x`，`x ∈ [0, width)`、`y ∈ [0, height)`。
//! - `blocked[i] == 0` 可通行；非 0 为障碍。
//! - A* 代价：4 向直走 1；8 向直走 10、斜走 14（与 `packages/rpg/src/tilemap.ts` 一致）。
//! - 8 向**禁止穿角**：对角移动要求两个相邻正交格都可通行。
//! - 启发函数：4 向曼哈顿 `dx + dy`；8 向 octile `10*(dx+dy) - 6*min(dx,dy)`。
//! - 确定性 tie-break：`f` 小优先 → `h` 小优先 → 索引小优先（等价于 rpg 的 y → x）。
//! - 路径包含起点与终点；`start == goal` 时路径为 `[start]`。

use std::alloc::{alloc, dealloc, Layout};
use std::slice;

/// ABI 版本。JS 侧加载后必须校验，不匹配则回退到 TS 实现。
pub const ABI_VERSION: u32 = 1;

/// 成功
pub const STATUS_OK: u32 = 0;
/// 参数无效（空指针、尺寸非法、越界、非法 flags、对齐错误）
pub const STATUS_INVALID_ARGUMENT: u32 = 1;
/// 输出容量不足（`docs/architecture/03-wasm-boundary.md` §3 约定：2 = 容量不足）
pub const STATUS_BUFFER_TOO_SMALL: u32 = 2;
/// 内部错误（保留；例如路径回溯不变量被破坏）
pub const STATUS_INTERNAL: u32 = 3;
/// 不可达（起终点有效但不存在路径；起点或终点为障碍也归为不可达）
pub const STATUS_NO_PATH: u32 = 4;

/// flags 位 0：允许 8 向移动（默认 4 向）。
pub const FLAG_ALLOW_DIAGONAL: u32 = 1;
const ALLOWED_FLAGS: u32 = FLAG_ALLOW_DIAGONAL;

/// 单张网格最大格数（512 × 512）。与 TS 侧 `PATH_MAX_CELLS` 一致。
///
/// 线性内存只增不减；A* 工作区约 21 字节/格，262,144 格约 5.5 MB，
/// 加上输出路径缓冲仍处于小游戏可接受范围。超过上限返回 `STATUS_INVALID_ARGUMENT`。
pub const MAX_CELLS: u32 = 262_144;

/// 单批最大查询数。与 TS 侧 `PATH_BATCH_MAX_QUERIES` 一致。
pub const MAX_BATCH_QUERIES: u32 = 65_536;

/// 无路径时的 cost 哨兵值（`u32::MAX`）。
pub const COST_NONE: u32 = u32::MAX;

/// 批量 meta 每个查询占用的 u32 个数：`[offset, length, status, visited, cost]`。
pub const BATCH_META_STRIDE: usize = 5;

const NOT_IN_HEAP: u32 = u32::MAX;
const NO_PARENT: u32 = u32::MAX;

/// 缓冲区对齐字节数（u32 所需）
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

fn aligned_u32(ptr: *const u32) -> bool {
    (ptr as usize) & (ALIGN - 1) == 0
}

/// 校验并切出网格障碍掩码。返回 `Err(STATUS_INVALID_ARGUMENT)` 时不触碰任何内存。
struct Grid<'a> {
    blocked: &'a [u8],
    width: u32,
    height: u32,
    cells: u32,
}

impl<'a> Grid<'a> {
    fn new(blocked_ptr: *const u8, width: u32, height: u32) -> Result<Self, u32> {
        if blocked_ptr.is_null() || width == 0 || height == 0 {
            return Err(STATUS_INVALID_ARGUMENT);
        }
        let cells = match width.checked_mul(height) {
            Some(v) if v <= MAX_CELLS => v,
            _ => return Err(STATUS_INVALID_ARGUMENT),
        };
        // SAFETY: 指针非空，长度由调用方按 width*height 提供（JS 侧从线性内存分配）。
        let blocked = unsafe { slice::from_raw_parts(blocked_ptr, cells as usize) };
        Ok(Grid {
            blocked,
            width,
            height,
            cells,
        })
    }

    #[inline]
    fn walkable(&self, index: u32) -> bool {
        self.blocked[index as usize] == 0
    }
}

struct SearchOutcome {
    status: u32,
    path: Vec<u32>,
    visited: u32,
    cost: u32,
}

impl SearchOutcome {
    fn empty(status: u32) -> Self {
        SearchOutcome {
            status,
            path: Vec::new(),
            visited: 0,
            cost: COST_NONE,
        }
    }
}

/// 单次 A* 搜索状态。所有缓冲区大小由已验证的 `cells` 决定，容量固定。
struct Searcher<'a> {
    grid: &'a Grid<'a>,
    goal: u32,
    diagonal: bool,
    g: Vec<u32>,
    h: Vec<u32>,
    parent: Vec<u32>,
    pos: Vec<u32>,
    closed: Vec<u8>,
    heap: Vec<u32>,
    heap_len: usize,
    visited: u32,
}

impl<'a> Searcher<'a> {
    fn new(grid: &'a Grid<'a>, goal: u32, diagonal: bool) -> Self {
        let n = grid.cells as usize;
        Searcher {
            grid,
            goal,
            diagonal,
            g: vec![u32::MAX; n],
            h: vec![0u32; n],
            parent: vec![NO_PARENT; n],
            pos: vec![NOT_IN_HEAP; n],
            closed: vec![0u8; n],
            heap: vec![0u32; n],
            heap_len: 0,
            visited: 0,
        }
    }

    #[inline]
    fn heuristic(&self, index: u32) -> u32 {
        let w = self.grid.width;
        let gx = self.goal % w;
        let gy = self.goal / w;
        let x = index % w;
        let y = index / w;
        let dx = if x >= gx { x - gx } else { gx - x };
        let dy = if y >= gy { y - gy } else { gy - y };
        if self.diagonal {
            10 * (dx + dy) - 6 * dx.min(dy)
        } else {
            dx + dy
        }
    }

    #[inline]
    fn less(&self, a: u32, b: u32) -> bool {
        let ia = a as usize;
        let ib = b as usize;
        let ha = self.h[ia];
        let hb = self.h[ib];
        let fa = self.g[ia] + ha;
        let fb = self.g[ib] + hb;
        fa < fb || (fa == fb && (ha < hb || (ha == hb && a < b)))
    }

    fn sift_up(&mut self, mut i: usize) {
        while i > 0 {
            let parent = (i - 1) / 2;
            let node = self.heap[i];
            let parent_node = self.heap[parent];
            if !self.less(node, parent_node) {
                break;
            }
            self.heap[i] = parent_node;
            self.heap[parent] = node;
            self.pos[parent_node as usize] = i as u32;
            self.pos[node as usize] = parent as u32;
            i = parent;
        }
    }

    fn sift_down(&mut self, mut i: usize) {
        loop {
            let left = i * 2 + 1;
            if left >= self.heap_len {
                break;
            }
            let right = left + 1;
            let mut smallest = left;
            if right < self.heap_len && self.less(self.heap[right], self.heap[left]) {
                smallest = right;
            }
            if !self.less(self.heap[smallest], self.heap[i]) {
                break;
            }
            let a = self.heap[i];
            let b = self.heap[smallest];
            self.heap[i] = b;
            self.heap[smallest] = a;
            self.pos[b as usize] = i as u32;
            self.pos[a as usize] = smallest as u32;
            i = smallest;
        }
    }

    fn insert(&mut self, node: u32) {
        let i = self.heap_len;
        self.heap[i] = node;
        self.pos[node as usize] = i as u32;
        self.heap_len += 1;
        self.sift_up(i);
    }

    fn decrease_key(&mut self, node: u32) {
        let i = self.pos[node as usize] as usize;
        self.sift_up(i);
    }

    fn pop_min(&mut self) -> Option<u32> {
        if self.heap_len == 0 {
            return None;
        }
        let min = self.heap[0];
        self.pos[min as usize] = NOT_IN_HEAP;
        self.heap_len -= 1;
        if self.heap_len > 0 {
            let last = self.heap[self.heap_len];
            self.heap[0] = last;
            self.pos[last as usize] = 0;
            self.sift_down(0);
        }
        Some(min)
    }

    fn relax(&mut self, current: u32, nx: u32, ny: u32, step_cost: u32) {
        let width = self.grid.width;
        let next = ny * width + nx;
        if !self.grid.walkable(next) || self.closed[next as usize] != 0 {
            return;
        }
        let tentative = match self.g[current as usize].checked_add(step_cost) {
            Some(v) => v,
            None => return,
        };
        if tentative >= self.g[next as usize] {
            return;
        }
        let first_visit = self.g[next as usize] == u32::MAX;
        if first_visit {
            self.h[next as usize] = self.heuristic(next);
        }
        self.g[next as usize] = tentative;
        self.parent[next as usize] = current;
        if self.pos[next as usize] == NOT_IN_HEAP {
            self.insert(next);
        } else {
            self.decrease_key(next);
        }
    }

    fn run(mut self, start: u32) -> SearchOutcome {
        let width = self.grid.width;
        let height = self.grid.height;

        self.g[start as usize] = 0;
        self.h[start as usize] = self.heuristic(start);
        self.parent[start as usize] = NO_PARENT;
        self.insert(start);

        while let Some(current) = self.pop_min() {
            let ci = current as usize;
            if self.closed[ci] != 0 {
                continue;
            }
            self.closed[ci] = 1;
            self.visited = self.visited.saturating_add(1);

            if current == self.goal {
                let cost = self.g[ci];
                let mut path: Vec<u32> = Vec::new();
                let mut cursor = self.goal;
                let mut guard: u32 = 0;
                loop {
                    path.push(cursor);
                    if cursor == start {
                        break;
                    }
                    let parent = self.parent[cursor as usize];
                    if parent == NO_PARENT || guard >= self.grid.cells {
                        return SearchOutcome::empty(STATUS_INTERNAL);
                    }
                    cursor = parent;
                    guard += 1;
                }
                path.reverse();
                return SearchOutcome {
                    status: STATUS_OK,
                    path,
                    visited: self.visited,
                    cost,
                };
            }

            let cx = current % width;
            let cy = current / width;

            // 与 rpg tilemap 相同的邻居顺序：4 向上右下左，然后 4 个对角。
            const ORTH: [(i32, i32); 4] = [(0, -1), (1, 0), (0, 1), (-1, 0)];
            const DIAG: [(i32, i32); 4] = [(1, -1), (1, 1), (-1, 1), (-1, -1)];
            let orth_cost = if self.diagonal { 10 } else { 1 };

            for &(dx, dy) in ORTH.iter() {
                let nx = cx as i32 + dx;
                let ny = cy as i32 + dy;
                if nx < 0 || ny < 0 || nx >= width as i32 || ny >= height as i32 {
                    continue;
                }
                self.relax(current, nx as u32, ny as u32, orth_cost);
            }

            if self.diagonal {
                for &(dx, dy) in DIAG.iter() {
                    let nx = cx as i32 + dx;
                    let ny = cy as i32 + dy;
                    if nx < 0 || ny < 0 || nx >= width as i32 || ny >= height as i32 {
                        continue;
                    }
                    let nux = nx as u32;
                    let nuy = ny as u32;
                    // 禁止穿角：两个相邻正交格必须都可通行。
                    if !self.grid.walkable(cy * width + nux)
                        || !self.grid.walkable(nuy * width + cx)
                    {
                        continue;
                    }
                    self.relax(current, nux, nuy, 14);
                }
            }
        }

        SearchOutcome {
            status: STATUS_NO_PATH,
            path: Vec::new(),
            visited: self.visited,
            cost: COST_NONE,
        }
    }
}

fn find_path_core(grid: &Grid<'_>, start: u32, goal: u32, diagonal: bool) -> SearchOutcome {
    if start >= grid.cells || goal >= grid.cells {
        return SearchOutcome::empty(STATUS_INVALID_ARGUMENT);
    }
    if !grid.walkable(start) || !grid.walkable(goal) {
        return SearchOutcome::empty(STATUS_NO_PATH);
    }
    if start == goal {
        return SearchOutcome {
            status: STATUS_OK,
            path: vec![start],
            visited: 1,
            cost: 0,
        };
    }
    let searcher = Searcher::new(grid, goal, diagonal);
    searcher.run(start)
}

/// 单查询 A* 网格寻路。
///
/// - `blocked_ptr`：`width * height` 字节；0 可通行，非 0 障碍
/// - `start` / `goal`：格索引 `y * width + x`
/// - `flags`：位 0 = 允许 8 向（禁止穿角）；其他位保留，置位即 `INVALID_ARGUMENT`
/// - `out_ptr` / `out_capacity`：输出路径（格索引 u32），容量单位 = 格数
/// - `out_len_ptr`：写路径长度；`BUFFER_TOO_SMALL` 时写所需长度
/// - `visited_ptr`：写已扩展（closed）节点数
/// - `cost_ptr`：写路径代价；无路径时写 `COST_NONE`（`u32::MAX`）
///
/// 返回状态码：0 OK、1 INVALID_ARGUMENT、2 BUFFER_TOO_SMALL、3 INTERNAL、4 NO_PATH。
/// 起点或终点为障碍时返回 NO_PATH（与 rpg `findPath` 返回 null 一致）。
#[no_mangle]
pub extern "C" fn vento_path_find(
    blocked_ptr: *const u8,
    width: u32,
    height: u32,
    start: u32,
    goal: u32,
    flags: u32,
    out_ptr: *mut u32,
    out_capacity: u32,
    out_len_ptr: *mut u32,
    visited_ptr: *mut u32,
    cost_ptr: *mut u32,
) -> u32 {
    if blocked_ptr.is_null()
        || out_ptr.is_null()
        || out_len_ptr.is_null()
        || visited_ptr.is_null()
        || cost_ptr.is_null()
    {
        return STATUS_INVALID_ARGUMENT;
    }
    if !aligned_u32(out_ptr)
        || !aligned_u32(out_len_ptr)
        || !aligned_u32(visited_ptr)
        || !aligned_u32(cost_ptr)
    {
        return STATUS_INVALID_ARGUMENT;
    }
    if flags & !ALLOWED_FLAGS != 0 {
        return STATUS_INVALID_ARGUMENT;
    }

    let grid = match Grid::new(blocked_ptr, width, height) {
        Ok(g) => g,
        Err(status) => return status,
    };
    let diagonal = flags & FLAG_ALLOW_DIAGONAL != 0;
    let outcome = find_path_core(&grid, start, goal, diagonal);

    match outcome.status {
        STATUS_OK => {
            // SAFETY: 指针非空且对齐已在上方校验。
            unsafe {
                *visited_ptr = outcome.visited;
                *cost_ptr = outcome.cost;
            }
            let len = outcome.path.len();
            if len > out_capacity as usize {
                unsafe {
                    *out_len_ptr = len as u32;
                }
                return STATUS_BUFFER_TOO_SMALL;
            }
            // SAFETY: len <= out_capacity，且 out_ptr 指向调用方分配的线性内存缓冲区。
            unsafe {
                slice::from_raw_parts_mut(out_ptr, len).copy_from_slice(&outcome.path);
                *out_len_ptr = len as u32;
            }
            STATUS_OK
        }
        STATUS_NO_PATH => {
            unsafe {
                *out_len_ptr = 0;
                *visited_ptr = outcome.visited;
                *cost_ptr = COST_NONE;
            }
            STATUS_NO_PATH
        }
        other => {
            unsafe {
                *out_len_ptr = 0;
                *visited_ptr = 0;
                *cost_ptr = COST_NONE;
            }
            other
        }
    }
}

/// 批量 A* 查询：共享一张网格，一次调用处理 N 个 `(start, goal)`。
///
/// - `queries_ptr`：`[start, goal] * query_count`（u32）
/// - `flags`：作用于全部查询（位 0 = 允许 8 向）
/// - `out_ptr` / `out_capacity`：所有查询路径按查询顺序紧凑写入（u32 格索引）
/// - `meta_ptr`：每查询 5 个 u32：`[offset, length, status, visited, cost]`
///   - `status`：单查询状态（0 OK / 1 INVALID_ARGUMENT（越界）/ 4 NO_PATH）
///   - `offset` 相对 `out_ptr`；无路径时 `offset` 为当前游标、`length` 为 0
/// - `total_len_ptr`：所有路径总格数（即使容量不足也会写入）
///
/// 容量不足时返回 `BUFFER_TOO_SMALL`，且不写 `out_ptr`（但仍写 meta 与 total_len）。
/// 结构非法（空指针、尺寸/查询数非法、flags 非法）返回 `INVALID_ARGUMENT` 且不写输出。
#[no_mangle]
pub extern "C" fn vento_path_find_batch(
    blocked_ptr: *const u8,
    width: u32,
    height: u32,
    queries_ptr: *const u32,
    query_count: u32,
    flags: u32,
    out_ptr: *mut u32,
    out_capacity: u32,
    meta_ptr: *mut u32,
    total_len_ptr: *mut u32,
) -> u32 {
    if blocked_ptr.is_null()
        || queries_ptr.is_null()
        || out_ptr.is_null()
        || meta_ptr.is_null()
        || total_len_ptr.is_null()
    {
        return STATUS_INVALID_ARGUMENT;
    }
    if !aligned_u32(queries_ptr)
        || !aligned_u32(out_ptr)
        || !aligned_u32(meta_ptr)
        || !aligned_u32(total_len_ptr)
    {
        return STATUS_INVALID_ARGUMENT;
    }
    if flags & !ALLOWED_FLAGS != 0 {
        return STATUS_INVALID_ARGUMENT;
    }
    if query_count == 0 || query_count > MAX_BATCH_QUERIES {
        return STATUS_INVALID_ARGUMENT;
    }

    let grid = match Grid::new(blocked_ptr, width, height) {
        Ok(g) => g,
        Err(status) => return status,
    };
    // 路径总格数必须能用 u32 表示（meta/total_len 均为 u32）。
    if grid.cells as u64 * query_count as u64 > u32::MAX as u64 {
        return STATUS_INVALID_ARGUMENT;
    }

    let count = query_count as usize;
    // SAFETY: 指针非空、对齐，且 query_count * 2 已受 MAX_BATCH_QUERIES 约束。
    let queries = unsafe { slice::from_raw_parts(queries_ptr, count * 2) };
    let diagonal = flags & FLAG_ALLOW_DIAGONAL != 0;

    let mut outcomes: Vec<SearchOutcome> = Vec::with_capacity(count);
    let mut total: u32 = 0;
    for i in 0..count {
        let start = queries[i * 2];
        let goal = queries[i * 2 + 1];
        let outcome = find_path_core(&grid, start, goal, diagonal);
        if outcome.status == STATUS_OK {
            total += outcome.path.len() as u32;
        }
        outcomes.push(outcome);
    }

    // SAFETY: 指针非空且对齐。
    unsafe {
        *total_len_ptr = total;
    }

    let fits = total <= out_capacity;
    let meta_len = count * BATCH_META_STRIDE;
    // SAFETY: meta 长度 = query_count * 5，受调用方分配保证。
    let meta = unsafe { slice::from_raw_parts_mut(meta_ptr, meta_len) };
    let mut offset: u32 = 0;
    for (i, outcome) in outcomes.iter().enumerate() {
        let base = i * BATCH_META_STRIDE;
        let is_ok = outcome.status == STATUS_OK;
        let len = if is_ok { outcome.path.len() as u32 } else { 0 };
        meta[base] = offset;
        meta[base + 1] = len;
        meta[base + 2] = outcome.status;
        meta[base + 3] = outcome.visited;
        meta[base + 4] = if is_ok { outcome.cost } else { COST_NONE };
        offset += len;
    }

    if !fits {
        return STATUS_BUFFER_TOO_SMALL;
    }

    if total > 0 {
        // SAFETY: total <= out_capacity，out_ptr 指向调用方分配的线性内存缓冲区。
        let out = unsafe { slice::from_raw_parts_mut(out_ptr, total as usize) };
        let mut cursor: usize = 0;
        for outcome in outcomes.iter() {
            if outcome.status != STATUS_OK {
                continue;
            }
            let len = outcome.path.len();
            out[cursor..cursor + len].copy_from_slice(&outcome.path);
            cursor += len;
        }
    }

    STATUS_OK
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Scratch {
        out: Vec<u32>,
        len: u32,
        visited: u32,
        cost: u32,
    }

    impl Scratch {
        fn new(cap: usize) -> Self {
            Scratch {
                out: vec![0u32; cap],
                len: 0,
                visited: 0,
                cost: 0,
            }
        }
    }

    fn find(
        blocked: &[u8],
        width: u32,
        height: u32,
        start: u32,
        goal: u32,
        flags: u32,
        cap: usize,
    ) -> (u32, Scratch) {
        let mut scratch = Scratch::new(cap);
        let status = vento_path_find(
            blocked.as_ptr(),
            width,
            height,
            start,
            goal,
            flags,
            scratch.out.as_mut_ptr(),
            scratch.out.len() as u32,
            &mut scratch.len,
            &mut scratch.visited,
            &mut scratch.cost,
        );
        (status, scratch)
    }

    #[test]
    fn abi_version_is_stable() {
        assert_eq!(vento_abi_version(), 1);
    }

    #[test]
    fn alloc_and_free_roundtrip() {
        let ptr = vento_alloc(64);
        assert!(!ptr.is_null());
        vento_free(ptr, 64);
        assert!(vento_alloc(0).is_null());
    }

    #[test]
    fn straight_line_4dir() {
        let blocked = [0u8; 9];
        let (status, s) = find(&blocked, 3, 3, 0, 8, 0, 16);
        assert_eq!(status, STATUS_OK);
        assert_eq!(s.len, 5);
        assert_eq!(&s.out[..5], &[0, 1, 2, 5, 8]);
        assert_eq!(s.cost, 4);
        assert_eq!(s.visited, 5);
    }

    #[test]
    fn diagonal_shortcut_and_no_corner_cutting() {
        // 3x3，中心 (1,1) 障碍。4 向不可达若包围；这里测试无障碍对角。
        let open = [0u8; 9];
        let (status, s) = find(&open, 3, 3, 0, 8, FLAG_ALLOW_DIAGONAL, 16);
        assert_eq!(status, STATUS_OK);
        assert_eq!(s.len, 3);
        assert_eq!(s.cost, 28);

        // 角落障碍：从 (0,0) 到 (1,1) 的对角被 (1,0) 挡住。
        let mut blocked = [0u8; 9];
        blocked[1] = 1;
        let (status, s) = find(&blocked, 3, 3, 0, 4, FLAG_ALLOW_DIAGONAL, 16);
        assert_eq!(status, STATUS_OK);
        // 必须绕路：0 -> 3 -> 4（两步直走，禁穿角）
        assert_eq!(s.len, 3);
        assert_eq!(&s.out[..3], &[0, 3, 4]);
        assert_eq!(s.cost, 20);
    }

    #[test]
    fn no_path_and_blocked_endpoints() {
        // 2x2：右上 (1,0) 与左下 (0,1) 均障碍，0 与 3 不可达。
        let blocked = [0u8, 1, 1, 0];
        let (status, s) = find(&blocked, 2, 2, 0, 3, 0, 8);
        assert_eq!(status, STATUS_NO_PATH);
        assert_eq!(s.len, 0);
        assert_eq!(s.cost, COST_NONE);

        let (status, _) = find(&blocked, 2, 2, 1, 3, 0, 8);
        assert_eq!(status, STATUS_NO_PATH);
    }

    #[test]
    fn buffer_too_small_reports_required_length() {
        let blocked = [0u8; 9];
        let (status, s) = find(&blocked, 3, 3, 0, 8, 0, 2);
        assert_eq!(status, STATUS_BUFFER_TOO_SMALL);
        assert_eq!(s.len, 5);
    }

    #[test]
    fn rejects_invalid_arguments() {
        let blocked = [0u8; 9];
        let mut out = [0u32; 16];
        let mut len = 0u32;
        let mut visited = 0u32;
        let mut cost = 0u32;
        let status = vento_path_find(
            std::ptr::null(),
            3,
            3,
            0,
            8,
            0,
            out.as_mut_ptr(),
            16,
            &mut len,
            &mut visited,
            &mut cost,
        );
        assert_eq!(status, STATUS_INVALID_ARGUMENT);

        let (status, _) = find(&blocked, 0, 3, 0, 0, 0, 16);
        assert_eq!(status, STATUS_INVALID_ARGUMENT);

        let (status, _) = find(&blocked, 3, 3, 0, 9, 0, 16);
        assert_eq!(status, STATUS_INVALID_ARGUMENT);

        let (status, _) = find(&blocked, 3, 3, 0, 8, 2, 16);
        assert_eq!(status, STATUS_INVALID_ARGUMENT);
    }

    #[test]
    fn batch_mixed_queries_and_capacity() {
        // 2x2：右上 (1,0) 与左下 (0,1)；0->3 可经 1 到达（长度 3），0->2 终点障碍无路径。
        let blocked = [0u8, 0, 1, 0];
        let queries = [0u32, 2, 0, 1, 0, 3, 99, 0];
        let mut meta = [0u32; 4 * BATCH_META_STRIDE];
        let mut total = 0u32;

        // 容量不足：0->2 无路径，0->1 长度 2，0->3 长度 3，99 越界 invalid；总长 5
        let mut out = [0u32; 1];
        let status = vento_path_find_batch(
            blocked.as_ptr(),
            2,
            2,
            queries.as_ptr(),
            4,
            0,
            out.as_mut_ptr(),
            out.len() as u32,
            meta.as_mut_ptr(),
            &mut total,
        );
        assert_eq!(status, STATUS_BUFFER_TOO_SMALL);
        assert_eq!(total, 5);
        assert_eq!(meta[0 * BATCH_META_STRIDE + 2], STATUS_NO_PATH);
        assert_eq!(meta[1 * BATCH_META_STRIDE + 1], 2);
        assert_eq!(meta[1 * BATCH_META_STRIDE + 2], STATUS_OK);
        assert_eq!(meta[2 * BATCH_META_STRIDE + 1], 3);
        assert_eq!(meta[2 * BATCH_META_STRIDE + 2], STATUS_OK);
        assert_eq!(meta[3 * BATCH_META_STRIDE + 2], STATUS_INVALID_ARGUMENT);

        let mut out2 = [0u32; 8];
        let status = vento_path_find_batch(
            blocked.as_ptr(),
            2,
            2,
            queries.as_ptr(),
            4,
            0,
            out2.as_mut_ptr(),
            out2.len() as u32,
            meta.as_mut_ptr(),
            &mut total,
        );
        assert_eq!(status, STATUS_OK);
        assert_eq!(total, 5);
        assert_eq!(&out2[..5], &[0, 1, 0, 1, 3]);
    }
}
