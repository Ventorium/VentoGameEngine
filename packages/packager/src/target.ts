/**
 * 构建目标解析与校验。
 *
 * 权威语义（docs/architecture/08-platform-services.md §6 / ADR-0012）：
 * - 项目清单 `targets` 声明 `{ platform, channel }`；未声明的组合不做；
 * - `vento build --platform X --channel Y` 必须命中项目声明的 target 与已实现矩阵；
 * - 组合未实现 / 平台不满足项目 `services` 依赖 → `CAPABILITY_UNAVAILABLE`，
 *   错误 hint 列出**可用组合**（不静默产出跑不通的包）。
 */

import {
  BUILD_TARGET_MATRIX,
  PLATFORM_SERVICES,
  compareStrings,
  findBuildTargetMatrixEntry,
  formatAvailableBuildCombinations,
  listAvailableBuildCombinations,
  type PlatformServiceName,
} from './matrix';
import { packagerError } from './errors';
import type {
  BuildSelector,
  DeviceOrientation,
  PackagerManifest,
  PlatformConfigInput,
  RenderBackend,
  ResolvedBuildTarget,
  TargetDeclarationInput,
} from './types';

const IDENTIFIER_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const TARGET_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const BACKENDS: readonly RenderBackend[] = ['auto', 'webgpu', 'webgl2'];
const ORIENTATIONS: readonly DeviceOrientation[] = ['portrait', 'landscape', 'landscapeLeft', 'landscapeRight'];
const TARGET_KEYS: readonly string[] = [
  'platform',
  'channel',
  'backend',
  'minFeatureLevel',
  'subpackages',
  'independentSubpackages',
  'deviceOrientation',
  'orientation',
];

interface NormalizedPlatformConfig {
  readonly backend?: RenderBackend;
  readonly minFeatureLevel?: number;
  readonly subpackages?: readonly string[];
  readonly deviceOrientation?: DeviceOrientation;
}

interface NormalizedTargetDeclaration {
  readonly name: string;
  readonly platform: string;
  readonly channel: string;
  readonly backend?: RenderBackend;
  readonly minFeatureLevel?: number;
  readonly subpackages?: readonly string[];
  readonly independentSubpackages?: readonly string[];
  readonly deviceOrientation?: DeviceOrientation;
}

interface NormalizedManifest {
  readonly id: string;
  readonly name: string;
  readonly services: readonly PlatformServiceName[];
  readonly targets: ReadonlyMap<string, NormalizedTargetDeclaration>;
  readonly platforms: ReadonlyMap<string, NormalizedPlatformConfig>;
  readonly deviceOrientation?: DeviceOrientation;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 项目内相对 POSIX 路径校验（禁止绝对路径、`.`/`..`、反斜杠、空段）。 */
export function isPackagerProjectPath(path: string): boolean {
  if (path.length === 0 || path.startsWith('/') || path.endsWith('/')) {
    return false;
  }
  if (path.includes('\\') || path.includes('\0')) {
    return false;
  }
  return path.split('/').every((segment) => segment.length > 0 && segment !== '.' && segment !== '..');
}

/** bundle 来源路径校验：`bundles/<...>.bundle.json`。 */
export function isPackagerBundlePath(path: string): boolean {
  return isPackagerProjectPath(path) && path.startsWith('bundles/') && path.endsWith('.bundle.json');
}

function isPlatformServiceName(value: string): value is PlatformServiceName {
  return (PLATFORM_SERVICES as readonly string[]).includes(value);
}

function validateIdentifier(value: unknown, label: string, path: string): string {
  if (typeof value !== 'string' || !IDENTIFIER_PATTERN.test(value)) {
    throw packagerError('INVALID_ARGUMENT', `${label} 必须是非空小写标识符（^[a-z0-9][a-z0-9-]*$），收到 ${JSON.stringify(value)}`, {
      path,
      hint: 'platform / channel 使用小写字母、数字与连字符（例如 browser、wechat、android-webview）',
    });
  }
  return value;
}

function validateBackend(value: unknown, path: string): RenderBackend {
  if (typeof value !== 'string' || !(BACKENDS as readonly string[]).includes(value)) {
    throw packagerError('INVALID_ARGUMENT', `backend 必须是 ${BACKENDS.join(' / ')} 之一，收到 ${JSON.stringify(value)}`, {
      path,
      hint: 'backend 对应项目清单的渲染后端选择（auto 仍会做能力检测）',
    });
  }
  return value as RenderBackend;
}

function validateMinFeatureLevel(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 3) {
    throw packagerError('INVALID_ARGUMENT', `minFeatureLevel 必须是 0–3 的整数，收到 ${JSON.stringify(value)}`, {
      path,
      hint: 'minFeatureLevel 对应项目声明的最低 Feature Level（L0–L3）',
    });
  }
  return value;
}

function validateOrientation(value: unknown, path: string): DeviceOrientation {
  if (typeof value !== 'string' || !(ORIENTATIONS as readonly string[]).includes(value)) {
    throw packagerError(
      'INVALID_ARGUMENT',
      `deviceOrientation 必须是 ${ORIENTATIONS.join(' / ')} 之一，收到 ${JSON.stringify(value)}`,
      {
        path,
        hint: '取值来自微信小游戏 game.json 的 deviceOrientation 合法值（本地镜像 reference/configuration/app.md，核验 2026-12-16）',
      },
    );
  }
  return value as DeviceOrientation;
}

function validatePathArray(value: unknown, path: string, label: string): readonly string[] {
  if (!Array.isArray(value)) {
    throw packagerError('INVALID_ARGUMENT', `${label} 必须是字符串数组`, { path });
  }
  const result: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < value.length; index += 1) {
    const item: unknown = value[index];
    if (typeof item !== 'string' || !isPackagerProjectPath(item)) {
      throw packagerError('INVALID_ARGUMENT', `${label}[${index}] 必须是合法的项目内相对 POSIX 路径，收到 ${JSON.stringify(item)}`, {
        path: `${path}/${index}`,
        hint: '路径形如 bundles/chapter1.bundle.json（禁止绝对路径、反斜杠与 ..）',
      });
    }
    if (seen.has(item)) {
      throw packagerError('INVALID_ARGUMENT', `${label} 中存在重复路径 "${item}"`, {
        path: `${path}/${index}`,
        hint: '每个 bundle 路径只能声明一次',
      });
    }
    seen.add(item);
    result.push(item);
  }
  return result;
}

function parsePlatformConfigs(raw: unknown): ReadonlyMap<string, NormalizedPlatformConfig> {
  const result = new Map<string, NormalizedPlatformConfig>();
  if (raw === undefined) {
    return result;
  }
  if (!isPlainObject(raw)) {
    throw packagerError('INVALID_ARGUMENT', 'manifest.platforms 必须是对象', { path: 'platforms' });
  }
  for (const [name, configRaw] of Object.entries(raw)) {
    const basePath = `platforms.${name}`;
    if (!isPlainObject(configRaw)) {
      throw packagerError('INVALID_ARGUMENT', `platforms.${name} 必须是对象`, { path: basePath });
    }
    const config = configRaw as PlatformConfigInput & Record<string, unknown>;
    const backend = config['backend'] === undefined ? undefined : validateBackend(config['backend'], `${basePath}.backend`);
    const minFeatureLevel =
      config['minFeatureLevel'] === undefined
        ? undefined
        : validateMinFeatureLevel(config['minFeatureLevel'], `${basePath}.minFeatureLevel`);
    const subpackages =
      config['subpackages'] === undefined
        ? undefined
        : validatePathArray(config['subpackages'], `${basePath}.subpackages`, 'subpackages');
    const deviceOrientation =
      config['deviceOrientation'] === undefined
        ? undefined
        : validateOrientation(config['deviceOrientation'], `${basePath}.deviceOrientation`);
    result.set(name, {
      ...(backend === undefined ? {} : { backend }),
      ...(minFeatureLevel === undefined ? {} : { minFeatureLevel }),
      ...(subpackages === undefined ? {} : { subpackages }),
      ...(deviceOrientation === undefined ? {} : { deviceOrientation }),
    });
  }
  return result;
}

function parseTargetDeclarations(raw: unknown): ReadonlyMap<string, NormalizedTargetDeclaration> {
  const result = new Map<string, NormalizedTargetDeclaration>();
  if (raw === undefined) {
    return result;
  }
  if (!isPlainObject(raw)) {
    throw packagerError('INVALID_ARGUMENT', 'manifest.targets 必须是对象（目标名 → { platform, channel? }）', {
      path: 'targets',
      hint: '示例：{ "web": { "platform": "browser", "channel": "none" } }（docs/architecture/08-platform-services.md §6）',
    });
  }
  for (const [name, declarationRaw] of Object.entries(raw)) {
    const basePath = `targets.${name}`;
    if (!TARGET_NAME_PATTERN.test(name)) {
      throw packagerError('INVALID_ARGUMENT', `目标名 "${name}" 非法`, {
        path: basePath,
        hint: '目标名仅允许字母、数字、点、下划线与连字符，且不能以符号开头（避免输出目录路径穿越）',
      });
    }
    if (!isPlainObject(declarationRaw)) {
      throw packagerError('INVALID_ARGUMENT', `targets.${name} 必须是对象`, { path: basePath });
    }
    const declaration = declarationRaw as TargetDeclarationInput & Record<string, unknown>;
    for (const key of Object.keys(declaration)) {
      if (!TARGET_KEYS.includes(key)) {
        throw packagerError('INVALID_ARGUMENT', `targets.${name} 含未知字段 "${key}"`, {
          path: `${basePath}.${key}`,
          hint: `允许的字段：${TARGET_KEYS.join(' / ')}`,
        });
      }
    }
    const platform = validateIdentifier(declaration['platform'], `targets.${name}.platform`, `${basePath}.platform`);
    const channel =
      declaration['channel'] === undefined
        ? 'none'
        : validateIdentifier(declaration['channel'], `targets.${name}.channel`, `${basePath}.channel`);
    const backend =
      declaration['backend'] === undefined ? undefined : validateBackend(declaration['backend'], `${basePath}.backend`);
    const minFeatureLevel =
      declaration['minFeatureLevel'] === undefined
        ? undefined
        : validateMinFeatureLevel(declaration['minFeatureLevel'], `${basePath}.minFeatureLevel`);
    const subpackages =
      declaration['subpackages'] === undefined
        ? undefined
        : validatePathArray(declaration['subpackages'], `${basePath}.subpackages`, 'subpackages');
    const independentSubpackages =
      declaration['independentSubpackages'] === undefined
        ? undefined
        : validatePathArray(declaration['independentSubpackages'], `${basePath}.independentSubpackages`, 'independentSubpackages');
    const orientationRaw = declaration['orientation'];
    const deviceOrientationRaw = declaration['deviceOrientation'];
    const orientation =
      orientationRaw === undefined ? undefined : validateOrientation(orientationRaw, `${basePath}.orientation`);
    const deviceOrientation =
      deviceOrientationRaw === undefined
        ? undefined
        : validateOrientation(deviceOrientationRaw, `${basePath}.deviceOrientation`);
    if (orientation !== undefined && deviceOrientation !== undefined && orientation !== deviceOrientation) {
      throw packagerError('INVALID_ARGUMENT', `targets.${name} 同时声明了冲突的 orientation 与 deviceOrientation`, {
        path: basePath,
        hint: '只保留一个字段，或让两者取值一致',
      });
    }
    const normalizedOrientation = deviceOrientation ?? orientation;
    result.set(name, {
      name,
      platform,
      channel,
      ...(backend === undefined ? {} : { backend }),
      ...(minFeatureLevel === undefined ? {} : { minFeatureLevel }),
      ...(subpackages === undefined ? {} : { subpackages }),
      ...(independentSubpackages === undefined ? {} : { independentSubpackages }),
      ...(normalizedOrientation === undefined ? {} : { deviceOrientation: normalizedOrientation }),
    });
  }
  return result;
}

function parseServices(raw: unknown): readonly PlatformServiceName[] {
  if (raw === undefined) {
    return [];
  }
  if (!Array.isArray(raw)) {
    throw packagerError('INVALID_ARGUMENT', 'manifest.services 必须是字符串数组', { path: 'services' });
  }
  const services: PlatformServiceName[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const item: unknown = raw[index];
    if (typeof item !== 'string' || !isPlatformServiceName(item)) {
      throw packagerError('INVALID_ARGUMENT', `services[${index}] 不是已声明的平台服务：${JSON.stringify(item)}`, {
        path: `services/${index}`,
        hint: `可选值：${PLATFORM_SERVICES.join(' / ')}`,
      });
    }
    if (services.includes(item)) {
      throw packagerError('INVALID_ARGUMENT', `services 中存在重复项 "${item}"`, { path: `services/${index}` });
    }
    services.push(item);
  }
  services.sort(compareStrings);
  return services;
}

function validateManifest(manifest: PackagerManifest): NormalizedManifest {
  if (!isPlainObject(manifest)) {
    throw packagerError('INVALID_ARGUMENT', 'manifest 必须是对象', { path: 'vento.project.json' });
  }
  const idRaw = manifest['id'];
  const nameRaw = manifest['name'];
  if (idRaw !== undefined && typeof idRaw !== 'string') {
    throw packagerError('INVALID_ARGUMENT', 'manifest.id 必须是字符串', { path: 'vento.project.json', pointer: '/id' });
  }
  if (nameRaw !== undefined && typeof nameRaw !== 'string') {
    throw packagerError('INVALID_ARGUMENT', 'manifest.name 必须是字符串', { path: 'vento.project.json', pointer: '/name' });
  }
  const rootOrientationRaw = manifest['orientation'];
  const rootDeviceOrientationRaw = manifest['deviceOrientation'];
  const rootOrientation =
    rootOrientationRaw === undefined
      ? undefined
      : validateOrientation(rootOrientationRaw, 'vento.project.json/orientation');
  const rootDeviceOrientation =
    rootDeviceOrientationRaw === undefined
      ? undefined
      : validateOrientation(rootDeviceOrientationRaw, 'vento.project.json/deviceOrientation');
  if (rootOrientation !== undefined && rootDeviceOrientation !== undefined && rootOrientation !== rootDeviceOrientation) {
    throw packagerError('INVALID_ARGUMENT', 'manifest 同时声明了冲突的 orientation 与 deviceOrientation', {
      path: 'vento.project.json',
      hint: '只保留一个字段，或让两者取值一致',
    });
  }
  const rootDevice = rootDeviceOrientation ?? rootOrientation;
  return {
    id: idRaw ?? '',
    name: nameRaw ?? '',
    services: parseServices(manifest['services']),
    targets: parseTargetDeclarations(manifest['targets']),
    platforms: parsePlatformConfigs(manifest['platforms']),
    ...(rootDevice === undefined ? {} : { deviceOrientation: rootDevice }),
  };
}

function requestedTargetName(selector: BuildSelector): string | undefined {
  if (
    selector.targetName !== undefined &&
    selector.targetKey !== undefined &&
    selector.targetName !== selector.targetKey
  ) {
    throw packagerError('INVALID_ARGUMENT', 'targetName 与 targetKey 同时指定且不一致', {
      path: 'target',
      hint: '只保留一个，或让两者一致',
    });
  }
  return selector.targetName ?? selector.targetKey;
}

function validateSelector(selector: BuildSelector): string | undefined {
  if (!isPlainObject(selector)) {
    throw packagerError('INVALID_ARGUMENT', '构建目标选择器必须是对象', {
      path: '',
      hint: '传入 { targetName } 或 { platform, channel? }',
    });
  }
  const targetName = requestedTargetName(selector);
  if (targetName !== undefined) {
    if (typeof targetName !== 'string' || !TARGET_NAME_PATTERN.test(targetName)) {
      throw packagerError('INVALID_ARGUMENT', `targetName 非法：${JSON.stringify(targetName)}`, {
        path: 'target',
        hint: 'targetName 必须是 manifest.targets 中声明的目标名',
      });
    }
  }
  if (selector.platform !== undefined) {
    validateIdentifier(selector.platform, 'platform', 'platform');
  }
  if (selector.channel !== undefined) {
    validateIdentifier(selector.channel, 'channel', 'channel');
  }
  if (targetName !== undefined && (selector.platform !== undefined || selector.channel !== undefined)) {
    throw packagerError('INVALID_ARGUMENT', 'targetName 不能与 platform/channel 同时指定', {
      path: 'target',
      hint: '二选一：--target <name> 直接选择项目声明目标；或 --platform <platform> --channel <channel>',
    });
  }
  if (targetName === undefined && selector.platform === undefined) {
    if (selector.channel !== undefined) {
      throw packagerError('INVALID_ARGUMENT', '指定 channel 时必须同时指定 platform', {
        path: 'channel',
        hint: '写法：--platform <platform> --channel <channel>（channel 缺省为 none），或 --target <name>',
      });
    }
    throw packagerError('INVALID_ARGUMENT', '必须指定 targetName 或 platform', {
      path: '',
      hint: '写法：--target <name> 或 --platform <platform> [--channel <channel>]',
    });
  }
  return targetName;
}

function describeDeclaredTargets(targets: ReadonlyMap<string, NormalizedTargetDeclaration>): string {
  const names = [...targets.keys()].sort(compareStrings);
  if (names.length === 0) {
    return '（项目清单未声明 targets）';
  }
  return names
    .map((name) => {
      const target = targets.get(name);
      return target === undefined ? name : `${name}（${target.platform}+${target.channel}）`;
    })
    .join('；');
}

function selectionDetails(normalized: NormalizedManifest): Record<string, unknown> {
  return {
    declaredTargets: [...normalized.targets.keys()].sort(compareStrings),
    availableCombinations: listAvailableBuildCombinations(),
  };
}

function hintWithCombinations(prefix?: string): string {
  const combos = formatAvailableBuildCombinations();
  return prefix === undefined ? `已实现组合：${combos}` : `${prefix}；已实现组合：${combos}`;
}

/**
 * 解析并校验构建目标。
 *
 * @throws EngineError（INVALID_ARGUMENT / NOT_FOUND / CAPABILITY_UNAVAILABLE）
 */
export function resolveBuildTarget(manifest: PackagerManifest, selector: BuildSelector = {}): ResolvedBuildTarget {
  const normalized = validateManifest(manifest);
  const targetName = validateSelector(selector);

  let chosen: NormalizedTargetDeclaration;
  const declaredSummary = describeDeclaredTargets(normalized.targets);

  if (targetName !== undefined) {
    const found = normalized.targets.get(targetName);
    if (found === undefined) {
      throw packagerError('NOT_FOUND', `项目清单 targets 未声明目标 "${targetName}"`, {
        path: 'targets',
        hint: hintWithCombinations(`已声明的目标：${declaredSummary}`),
        details: selectionDetails(normalized),
      });
    }
    chosen = found;
  } else {
    const platform = selector.platform as string;
    const channel = selector.channel ?? 'none';
    const matches = [...normalized.targets.values()]
      .filter((target) => target.platform === platform && target.channel === channel)
      .sort((a, b) => compareStrings(a.name, b.name));
    if (matches.length === 0) {
      const noTargets = normalized.targets.size === 0;
      throw packagerError(
        'NOT_FOUND',
        noTargets
          ? `项目清单未声明 targets，无法解析构建组合 ${platform}+${channel}`
          : `项目清单 targets 未声明构建组合 ${platform}+${channel}`,
        {
          path: 'targets',
          hint: hintWithCombinations(
            noTargets
              ? '请在 vento.project.json 的 targets 中声明目标（docs/architecture/08-platform-services.md §6）'
              : `已声明的目标：${declaredSummary}`,
          ),
          details: selectionDetails(normalized),
        },
      );
    }
    const first = matches[0];
    if (matches.length > 1 || first === undefined) {
      const names = matches.map((item) => item.name).join(', ');
      throw packagerError('INVALID_ARGUMENT', `项目清单 targets 中有多个目标声明了 ${platform}+${channel}：${names}`, {
        path: 'targets',
        hint: '请改用 --target <name> 明确指定目标',
        details: selectionDetails(normalized),
      });
    }
    chosen = first;
  }

  const platformConfig = normalized.platforms.get(chosen.name) ?? normalized.platforms.get(chosen.platform);
  const subpackages = chosen.subpackages ?? platformConfig?.subpackages ?? [];
  const independentSubpackages = chosen.independentSubpackages ?? [];
  for (const independentPath of independentSubpackages) {
    if (!subpackages.includes(independentPath)) {
      throw packagerError(
        'INVALID_ARGUMENT',
        `targets.${chosen.name}.independentSubpackages 引用了未在 subpackages 中声明的路径 "${independentPath}"`,
        {
          path: `targets.${chosen.name}.independentSubpackages`,
          hint: '独立分包必须是 subpackages 的子集（微信独立分包同样是分包的一种）',
        },
      );
    }
  }

  const backend = chosen.backend ?? platformConfig?.backend ?? 'auto';
  const minFeatureLevel = chosen.minFeatureLevel ?? platformConfig?.minFeatureLevel ?? 0;
  const deviceOrientation =
    chosen.deviceOrientation ?? platformConfig?.deviceOrientation ?? normalized.deviceOrientation ?? 'portrait';

  const entry = findBuildTargetMatrixEntry(chosen.platform, chosen.channel);
  const availableCombinations = listAvailableBuildCombinations();
  if (entry === undefined) {
    throw packagerError('CAPABILITY_UNAVAILABLE', `不支持的构建组合 ${chosen.platform}+${chosen.channel}`, {
      path: `targets.${chosen.name}`,
      hint: hintWithCombinations('该 Platform + Channel 未登记在构建矩阵中'),
      details: {
        targetName: chosen.name,
        platform: chosen.platform,
        channel: chosen.channel,
        availableCombinations,
      },
    });
  }
  if (entry.status !== 'implemented') {
    throw packagerError('CAPABILITY_UNAVAILABLE', `构建组合 ${chosen.platform}+${chosen.channel} 尚未实现`, {
      path: `targets.${chosen.name}`,
      hint: hintWithCombinations(entry.evidence),
      details: {
        targetName: chosen.name,
        platform: chosen.platform,
        channel: chosen.channel,
        evidence: entry.evidence,
        availableCombinations,
      },
    });
  }

  const missingServices = normalized.services.filter((service) => !entry.services.includes(service));
  if (missingServices.length > 0) {
    const supported = entry.services.length === 0 ? '无' : entry.services.join(', ');
    throw packagerError(
      'CAPABILITY_UNAVAILABLE',
      `构建组合 ${chosen.platform}+${chosen.channel} 不满足项目声明的平台服务：${missingServices.join(', ')}`,
      {
        path: `targets.${chosen.name}`,
        hint: hintWithCombinations(`该组合可用服务：${supported}`),
        details: {
          targetName: chosen.name,
          platform: chosen.platform,
          channel: chosen.channel,
          missingServices,
          supportedServices: [...entry.services],
          availableCombinations,
        },
      },
    );
  }

  if (!entry.supportsSubpackages) {
    if (subpackages.length > 0) {
      throw packagerError('CAPABILITY_UNAVAILABLE', `平台 ${chosen.platform} 不支持平台分包（targets.${chosen.name}.subpackages 非空）`, {
        path: `targets.${chosen.name}.subpackages`,
        hint: 'browser 平台没有平台分包边界；移除 subpackages 并将 bundle delivery 设为 bundled 或 remote，或使用支持分包的平台（如 wechat）',
        details: selectionDetails(normalized),
      });
    }
    if (independentSubpackages.length > 0) {
      throw packagerError('CAPABILITY_UNAVAILABLE', `平台 ${chosen.platform} 不支持独立分包`, {
        path: `targets.${chosen.name}.independentSubpackages`,
      });
    }
  }

  return {
    targetName: chosen.name,
    platform: chosen.platform,
    channel: chosen.channel,
    backend,
    minFeatureLevel,
    deviceOrientation,
    subpackages: [...subpackages],
    independentSubpackages: [...independentSubpackages],
    services: [...normalized.services],
    supportedServices: [...entry.services],
    supportsSubpackages: entry.supportsSubpackages,
    evidence: entry.evidence,
  };
}

/** 测试/调试用：矩阵条目总数（只读导出无副作用）。 */
export function buildTargetMatrixSize(): number {
  return BUILD_TARGET_MATRIX.length;
}
