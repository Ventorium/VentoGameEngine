/**
 * 抓取微信小游戏官方文档（Markdown 端点）到 docs/vendor/wechat-minigame/。
 *
 * 微信开放文档的每个页面都提供 `.md` 版本（页面右上角「查看 Markdown」），
 * 因此不需要解析 HTML，直接拉 Markdown 即可，产物干净、体积小。
 *
 * 用法：
 *   bun run tools/fetch-wechat-docs.ts            # 增量（已存在且非空的跳过）
 *   bun run tools/fetch-wechat-docs.ts --force    # 全量重抓
 *   bun run tools/fetch-wechat-docs.ts --dry-run  # 只统计链接，不下载
 *   bun run tools/fetch-wechat-docs.ts --only=minigame/dev/guide
 *
 * 产物：
 *   docs/vendor/wechat-minigame/<原始路径>.md
 *   docs/vendor/wechat-minigame/_manifest.json
 *   docs/vendor/wechat-minigame/README.md
 *
 * 注意：平台文档会变。重新抓取后应复查 docs/platform/wechat-minigame.md 中
 * 被引用的事实是否仍然成立。
 */

import { mkdirSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = join(ROOT, 'docs', 'vendor', 'wechat-minigame');
const BASE = 'https://developers.weixin.qq.com';

/** 抓取入口页：其侧边栏导航是 SSR 的，包含完整目录。 */
const INDEX_PAGES = ['/minigame/dev/guide/', '/minigame/dev/api/', '/minigame/dev/api-backend/'];

/** 只保留这些前缀下的链接。 */
const ALLOWED_PREFIXES = ['/minigame/dev/', '/minigame/introduction/', '/minigame/design/', '/minigame/product/', '/minigame/analysis/'];

const CONCURRENCY = 8;
const TIMEOUT_MS = 30_000;
const MAX_RETRY = 3;

interface Args {
  force: boolean;
  dryRun: boolean;
  only: string | null;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { force: false, dryRun: false, only: null };
  for (const a of argv) {
    if (a === '--force') args.force = true;
    else if (a === '--dry-run') args.dryRun = true;
    else if (a.startsWith('--only=')) args.only = a.slice('--only='.length);
  }
  return args;
}

async function fetchText(url: string, signal?: AbortSignal): Promise<{ status: number; text: string }> {
  const res = await fetch(url, {
    headers: {
      // 文档站会强制返回 gzip；显式声明以便运行时正确解压
      'accept-encoding': 'gzip, deflate, br',
      'user-agent': 'VentoGame-doc-fetcher/1.0 (+local project reference mirror)',
    },
    signal: signal ?? AbortSignal.timeout(TIMEOUT_MS),
  });
  return { status: res.status, text: await res.text() };
}

async function fetchWithRetry(url: string): Promise<{ ok: boolean; status: number; text: string; error?: string }> {
  let lastError = '';
  for (let attempt = 1; attempt <= MAX_RETRY; attempt++) {
    try {
      const { status, text } = await fetchText(url);
      if (status === 200) return { ok: true, status, text };
      if (status === 404) return { ok: false, status, text: '', error: 'not found' };
      lastError = `HTTP ${status}`;
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e);
    }
    // 指数退避，末次失败不再等待
    if (attempt < MAX_RETRY) {
      await new Promise((r) => setTimeout(r, 500 * 2 ** (attempt - 1)));
    }
  }
  return { ok: false, status: 0, text: '', error: lastError };
}

/** 收集所有需要抓取的页面路径（已规范化，去掉锚点）。 */
async function collectPaths(): Promise<string[]> {
  const paths = new Set<string>();

  for (const page of INDEX_PAGES) {
    const { status, text } = await fetchText(BASE + page);
    if (status !== 200) {
      console.error(`[warn] 入口页 ${page} 返回 ${status}，跳过`);
      continue;
    }
    for (const m of text.matchAll(/href="(\/[^"]*)"/g)) {
      let href = m[1]!;
      // 去掉锚点与查询串
      href = href.split('#')[0]!.split('?')[0]!;
      if (!href) continue;
      if (href.endsWith('.md')) {
        // 页面自带的「查看 Markdown」链接：还原为页面路径
        href = href.slice(0, -3);
        if (href.endsWith('/index')) href = href.slice(0, -'/index'.length) + '/';
      }
      if (!ALLOWED_PREFIXES.some((p) => href.startsWith(p))) continue;
      if (href.endsWith('.html')) href = href.slice(0, -'.html'.length);
      paths.add(href);
    }
  }
  return [...paths].sort();
}

/** 页面路径 → Markdown 端点路径。 */
function toMarkdownPath(pagePath: string): string {
  if (pagePath.endsWith('/')) return pagePath + 'index.md';
  return pagePath + '.md';
}

/** 页面路径 → 本地相对文件路径。 */
function toLocalPath(pagePath: string): string {
  return toMarkdownPath(pagePath).replace(/^\//, '');
}

interface ManifestEntry {
  url: string;
  page: string;
  file: string;
  bytes: number;
  status: 'ok' | 'missing' | 'error';
  detail?: string;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  console.error('[1/3] 收集文档目录…');
  let paths = await collectPaths();
  const total = paths.length;
  if (args.only) {
    paths = paths.filter((p) => p.startsWith(args.only!));
    console.error(`      --only=${args.only} → 过滤后 ${paths.length}/${total} 页`);
  } else {
    console.error(`      共 ${total} 页`);
  }

  if (args.dryRun) {
    for (const p of paths.slice(0, 40)) console.log(p);
    if (paths.length > 40) console.log(`… 其余 ${paths.length - 40} 页省略`);
    return;
  }

  mkdirSync(OUT_DIR, { recursive: true });

  console.error(`[2/3] 下载 Markdown（并发 ${CONCURRENCY}）…`);
  const manifest: ManifestEntry[] = [];
  let done = 0;
  let skipped = 0;
  let failed = 0;
  let cursor = 0;

  async function worker(): Promise<void> {
    while (cursor < paths.length) {
      const pagePath = paths[cursor++]!;
      const mdPath = toMarkdownPath(pagePath);
      const url = BASE + mdPath;
      const localFile = join(OUT_DIR, toLocalPath(pagePath));

      // 增量：已存在且非空则跳过
      if (!args.force && existsSync(localFile) && statSync(localFile).size > 0) {
        manifest.push({
          url,
          page: pagePath,
          file: toLocalPath(pagePath),
          bytes: statSync(localFile).size,
          status: 'ok',
          detail: 'cached',
        });
        skipped++;
        done++;
        continue;
      }

      const res = await fetchWithRetry(url);
      done++;

      if (res.ok) {
        mkdirSync(dirname(localFile), { recursive: true });
        writeFileSync(localFile, res.text, 'utf8');
        manifest.push({
          url,
          page: pagePath,
          file: toLocalPath(pagePath),
          bytes: Buffer.byteLength(res.text, 'utf8'),
          status: 'ok',
        });
      } else if (res.status === 404) {
        manifest.push({ url, page: pagePath, file: toLocalPath(pagePath), bytes: 0, status: 'missing', detail: 'HTTP 404' });
        failed++;
      } else {
        manifest.push({ url, page: pagePath, file: toLocalPath(pagePath), bytes: 0, status: 'error', detail: res.error });
        failed++;
      }

      if (done % 100 === 0 || done === paths.length) {
        console.error(`      ${done}/${paths.length}  (失败 ${failed}，跳过 ${skipped})`);
      }
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));

  manifest.sort((a, b) => a.page.localeCompare(b.page));

  console.error('[3/3] 写清单与索引…');
  const totalBytes = manifest.reduce((s, e) => s + e.bytes, 0);
  const fetchedAt = new Date().toISOString();
  writeFileSync(
    join(OUT_DIR, '_manifest.json'),
    JSON.stringify(
      {
        source: `${BASE}/minigame/dev/guide/`,
        fetchedAt,
        tool: 'tools/fetch-wechat-docs.ts',
        total: manifest.length,
        ok: manifest.filter((e) => e.status === 'ok').length,
        missing: manifest.filter((e) => e.status === 'missing').length,
        error: manifest.filter((e) => e.status === 'error').length,
        totalBytes,
        pages: manifest,
      },
      null,
      2,
    ),
    'utf8',
  );

  writeFileSync(join(OUT_DIR, 'README.md'), renderReadme(manifest, fetchedAt, totalBytes), 'utf8');

  console.error(
    `\n完成：${manifest.filter((e) => e.status === 'ok').length} 成功 / ${failed} 失败 / ${skipped} 缓存命中，` +
      `共 ${(totalBytes / 1024 / 1024).toFixed(2)} MB → ${OUT_DIR}`,
  );

  if (failed > 0) {
    console.error('\n失败清单（前 20 条）：');
    for (const e of manifest.filter((x) => x.status !== 'ok').slice(0, 20)) {
      console.error(`  [${e.status}] ${e.page}  ${e.detail ?? ''}`);
    }
    process.exitCode = 1;
  }
}

function renderReadme(manifest: ManifestEntry[], fetchedAt: string, totalBytes: number): string {
  // 按二级分类统计
  const groups = new Map<string, number>();
  for (const e of manifest) {
    const parts = e.page.split('/').filter(Boolean);
    const key = parts.slice(0, 4).join('/');
    groups.set(key, (groups.get(key) ?? 0) + 1);
  }
  const rows = [...groups.entries()].sort((a, b) => b[1] - a[1]);

  const ok = manifest.filter((e) => e.status === 'ok').length;

  return `# 微信小游戏官方文档镜像（本地参考）

> **性质**：第三方文档的本地快照，**仅供开发参考**，不是 VentoGame 的产物。
> 版权归腾讯所有，来源 https://developers.weixin.qq.com/minigame/dev/guide/
> 抓取时间：${fetchedAt} ｜ 页面数：${manifest.length}（成功 ${ok}） ｜ 体积：${(totalBytes / 1024 / 1024).toFixed(2)} MB
> 抓取工具：\`tools/fetch-wechat-docs.ts\`（抓的是官方 Markdown 端点，非 HTML 解析）

## 用途与纪律

1. 这是**快照**，会过期。引用其中的数字前必须回到官方站点复核。
2. 平台事实的**结论**写在 \`docs/platform/wechat-minigame.md\`，本目录只是原始依据。
3. 重新抓取后，应复查 \`docs/platform/wechat-minigame.md\` 中被引用的事实是否仍成立。
4. 不要在本目录里编辑内容——重新抓取会覆盖。

## 更新方式

\`\`\`bash
bun run tools/fetch-wechat-docs.ts            # 增量
bun run tools/fetch-wechat-docs.ts --force    # 全量重抓
bun run tools/fetch-wechat-docs.ts --dry-run  # 只看目录
\`\`\`

## 目录分布

| 分类 | 页数 |
|---|---|
${rows.map(([k, v]) => `| \`${k}\` | ${v} |`).join('\n')}

## 与引擎实现直接相关的重点路径

| 主题 | 路径 |
|---|---|
| 运行时适配 / Canvas / WebGL | \`minigame/dev/guide/runtime/\` |
| Canvas API | \`minigame/dev/api/render/canvas/\` |
| WebGPU | \`minigame/dev/api/render/gpu/\`（若存在，见清单） |
| 渲染接口 | \`minigame/dev/api/render/\` |
| 分包加载 | \`minigame/dev/guide/base-ability/sub-packages.html\` |
| 文件系统 | \`minigame/dev/guide/base-ability/file-system.html\` |
| 音频 | \`minigame/dev/api/media/audio/\` |
| 广告 | \`minigame/dev/api/ad/\`、\`minigame/dev/guide/open-ability/ad.html\` |
| 登录 / 开放接口 | \`minigame/dev/api/open-api/\` |
| 支付 | \`minigame/dev/api/midas-payment/\`（见清单） |
| 性能 | \`minigame/dev/guide/performance/\` |
| 安全 / 反外挂 | \`minigame/dev/guide/security/\` |
| 引擎适配（官方对第三方引擎的说明） | \`minigame/dev/guide/game-engine/\` |
| game.json 配置 | \`minigame/dev/reference/configuration/app.html\` |
| 开发者工具 | \`minigame/dev/devtools/\` |
| 真机测试工具 | \`minigame/dev/minigame-testtool/\` |
| 服务端接口 | \`minigame/dev/api-backend/\` |

## 清单

完整 URL ↔ 本地文件对应关系见 \`_manifest.json\`。
`;
}

await main();
