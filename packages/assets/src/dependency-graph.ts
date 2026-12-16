/**
 * 资源依赖图（DAG）。
 *
 * 04 文档约定循环依赖在构建期（asset-compiler）报错；本模块在运行时构造 AssetManager 时
 * 再次校验（拒绝非法 manifest），并提供依赖顺序解析与反向依赖查询。
 */

import { assetNotFound, invalidArgument } from './errors';
import type { AssetId, NormalizedAssetManifest } from './types';

/** 在邻接表中查找环；返回环路径（首尾相同，例如 `['a', 'b', 'a']`）。 */
export function findDependencyCycle(
  edges: ReadonlyMap<AssetId, readonly AssetId[]>,
): readonly AssetId[] | undefined {
  const visiting = new Set<AssetId>();
  const visited = new Set<AssetId>();
  const stack: AssetId[] = [];

  const dfs = (id: AssetId): readonly AssetId[] | undefined => {
    if (visited.has(id)) return undefined;
    const cycleIndex = stack.indexOf(id);
    if (visiting.has(id) && cycleIndex >= 0) {
      return [...stack.slice(cycleIndex), id];
    }
    visiting.add(id);
    stack.push(id);
    const deps = edges.get(id) ?? [];
    for (const dep of deps) {
      if (!edges.has(dep)) continue;
      const cycle = dfs(dep);
      if (cycle !== undefined) return cycle;
    }
    stack.pop();
    visiting.delete(id);
    visited.add(id);
    return undefined;
  };

  for (const id of edges.keys()) {
    if (visited.has(id)) continue;
    const cycle = dfs(id);
    if (cycle !== undefined) return cycle;
  }
  return undefined;
}

/** 依赖图（只读）。构造时校验依赖存在性与无环。 */
export class DependencyGraph {
  private readonly dependencyMap: ReadonlyMap<AssetId, readonly AssetId[]>;
  private readonly dependentMap: ReadonlyMap<AssetId, readonly AssetId[]>;

  constructor(manifest: NormalizedAssetManifest) {
    const dependencies = new Map<AssetId, readonly AssetId[]>();
    const dependents = new Map<AssetId, AssetId[]>();

    for (const id of Object.keys(manifest.assets)) {
      dependencies.set(id, []);
      dependents.set(id, []);
    }

    for (const id of Object.keys(manifest.assets)) {
      const definition = manifest.assets[id];
      if (definition === undefined) continue;
      dependencies.set(id, [...definition.dependencies]);
      for (const dep of definition.dependencies) {
        if (!dependencies.has(dep)) {
          throw invalidArgument(
            `Asset "${id}" depends on unregistered asset "${dep}"`,
            {
              details: { assetId: id, missingDependency: dep },
              hint: `在 manifest.assets 中补充 "${dep}"，或移除 "${id}" 的该依赖`,
            },
          );
        }
        const list = dependents.get(dep);
        if (list !== undefined) list.push(id);
      }
    }

    const cycle = findDependencyCycle(dependencies);
    if (cycle !== undefined) {
      const path = cycle.join(' -> ');
      throw invalidArgument(`Circular asset dependency detected: ${path}`, {
        details: { cycle: [...cycle] },
        hint: `依赖图必须是无环图（DAG）；移除以下环中的一条依赖边：${path}`,
      });
    }

    this.dependencyMap = dependencies;
    this.dependentMap = dependents;
  }

  static fromManifest(manifest: NormalizedAssetManifest): DependencyGraph {
    return new DependencyGraph(manifest);
  }

  has(id: AssetId): boolean {
    return this.dependencyMap.has(id);
  }

  /** 直接依赖（保持 manifest 声明顺序）。未知 ID 返回空数组。 */
  dependenciesOf(id: AssetId): readonly AssetId[] {
    return this.dependencyMap.get(id) ?? [];
  }

  /** 直接反向依赖（谁依赖它）。未知 ID 返回空数组。 */
  dependentsOf(id: AssetId): readonly AssetId[] {
    return this.dependentMap.get(id) ?? [];
  }

  /**
   * 计算给定资源集合的依赖闭包，按“依赖在前、使用者在后”的拓扑顺序返回并去重。
   * 所有请求的 ID 必须已注册，否则抛 `NOT_FOUND`。
   */
  transitiveDependencies(
    roots: readonly AssetId[],
    options: { readonly includeRoots?: boolean } = {},
  ): readonly AssetId[] {
    const includeRoots = options.includeRoots ?? true;
    const rootSet = new Set<AssetId>(roots);
    for (const root of roots) {
      if (!this.dependencyMap.has(root)) throw assetNotFound(root);
    }
    const visited = new Set<AssetId>();
    const result: AssetId[] = [];

    const visit = (id: AssetId, isRoot: boolean): void => {
      if (visited.has(id)) return;
      visited.add(id);
      for (const dep of this.dependencyMap.get(id) ?? []) visit(dep, false);
      if (!isRoot || includeRoots) result.push(id);
    };

    for (const root of roots) visit(root, rootSet.has(root));
    return result;
  }
}
