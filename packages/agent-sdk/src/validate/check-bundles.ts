/**
 * 检查项 10：Bundle 体积与预算（`docs/architecture/09-project-structure.md` §8 / §10）。
 *
 * - 能算的算：`includes` 指向的文件字节数汇总（`ProjectFs` 只有文本读接口，
 *   因此按 **UTF-8 文本字节数**统计，二进制资源是近似值 —— 消息里如实说明）；
 * - 每个 bundle 必须声明 `estimatedBytes` 与 `priority`；**缺失时明确报「未检查」警告，不伪造通过**；
 * - 实际体积超过声明的 `estimatedBytes` / 超过 `options.bundleBudgetBytes` → 警告。
 *
 * 本切片只产出**警告**（09 §10 允许「警告 / 超预算错误」，预算口径尚未定死，见 §13）。
 */

import type { ValidationContext } from './context';
import type { SnapshotFile } from './snapshot';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const SIZE_NOTE = '（按 UTF-8 文本字节数统计；二进制资源为近似值）';

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

async function measure(context: ValidationContext, bundle: SnapshotFile): Promise<{ bytes: number; unreadable: number }> {
  const { snapshot, fs } = context;
  const data = bundle.data;
  if (!isPlainObject(data) || !Array.isArray(data['includes'])) {
    return { bytes: 0, unreadable: 0 };
  }

  let bytes = 0;
  let unreadable = 0;
  for (const item of data['includes'] as readonly unknown[]) {
    if (!isPlainObject(item)) {
      continue;
    }
    const uid = item['uid'];
    const declared = item['path'];
    let target = typeof declared === 'string' ? declared : '';
    if (snapshot.uidsAvailable && typeof uid === 'string') {
      const resolved = snapshot.uids.resolveUid(uid);
      if (resolved.ok) {
        target = resolved.value;
      }
    }
    if (target === '') {
      unreadable += 1;
      continue;
    }
    const read = await fs.readText(target);
    if (!read.ok) {
      unreadable += 1;
      continue;
    }
    bytes += byteLength(read.text);
  }
  return { bytes, unreadable };
}

export async function checkBundleBudget(context: ValidationContext): Promise<void> {
  const { snapshot, issues, options } = context;
  const bundles = snapshot.files.filter((file) => file.kind === 'bundle' && file.parsed);

  let total = 0;

  for (const bundle of bundles) {
    const { bytes, unreadable } = await measure(context, bundle);
    total += bytes;

    const data = bundle.data;
    if (!isPlainObject(data)) {
      continue;
    }

    const estimated = data['estimatedBytes'];
    if (typeof estimated !== 'number') {
      issues.warning(
        'bundle-budget',
        'VALIDATION_FAILED',
        `${bundle.path} 未声明 estimatedBytes，体积预算未检查（实际约 ${bytes} 字节${SIZE_NOTE}）`,
        {
          path: bundle.path,
          pointer: '/estimatedBytes',
          hint: '每个 bundle 必须声明预估体积与优先级（09 §8：不允许无限制预加载）；补上 estimatedBytes',
        },
      );
    } else if (bytes > estimated) {
      issues.warning(
        'bundle-budget',
        'VALIDATION_FAILED',
        `${bundle.path} 实际体积 ${bytes} 字节${SIZE_NOTE} 超过声明的 estimatedBytes ${estimated} 字节`,
        {
          path: bundle.path,
          pointer: '/estimatedBytes',
          hint: '按实际体积更新 estimatedBytes，或把大资源拆到独立 bundle / 远程包',
        },
      );
    }

    if (data['priority'] === undefined) {
      issues.warning('bundle-budget', 'VALIDATION_FAILED', `${bundle.path} 未声明 priority，加载顺序未检查`, {
        path: bundle.path,
        pointer: '/priority',
        hint: '每个 bundle 必须声明预估体积与优先级（09 §8）；补上 priority（数值越小越先加载）',
      });
    }

    if (unreadable > 0) {
      issues.warning(
        'bundle-budget',
        'VALIDATION_FAILED',
        `${bundle.path} 有 ${unreadable} 个 includes 条目无法读取，未计入体积（${bytes} 字节${SIZE_NOTE}）`,
        {
          path: bundle.path,
          pointer: '/includes',
          hint: '先修复引用（uid 未登记 / 文件缺失，见 reference-integrity 与 asset-existence）再评估体积',
        },
      );
    }
  }

  if (options.bundleBudgetBytes !== undefined && total > options.bundleBudgetBytes) {
    issues.warning(
      'bundle-budget',
      'VALIDATION_FAILED',
      `全部 bundle 实际体积合计 ${total} 字节${SIZE_NOTE} 超过预算 ${options.bundleBudgetBytes} 字节`,
      {
        path: '',
        hint: '把低频资源移到 remote bundle，或压缩导入产物',
      },
    );
  }
}
