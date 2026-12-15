/**
 * 场景管理器：注册、切换、驱动当前场景。
 */

import { EngineError, type Logger } from '@ventogame/core';
import { deserializeScene, type ComponentRegistry, type Scene, type SceneData } from '@ventogame/scene';

export interface SceneManagerOptions {
  readonly registry: ComponentRegistry;
  readonly logger?: Logger;
}

export class SceneManager {
  private readonly scenes = new Map<string, Scene>();
  private readonly registry: ComponentRegistry;
  private readonly logger: Logger | undefined;
  private currentScene: Scene | null = null;

  constructor(options: SceneManagerOptions) {
    this.registry = options.registry;
    this.logger = options.logger;
  }

  get size(): number {
    return this.scenes.size;
  }

  get current(): Scene | null {
    return this.currentScene;
  }

  register(scene: Scene): void {
    if (this.scenes.has(scene.id)) {
      throw new EngineError('DUPLICATE_ID', `scene already registered: ${scene.id}`, {
        details: { sceneId: scene.id },
      });
    }
    this.scenes.set(scene.id, scene);
  }

  /** 从场景数据反序列化并注册。 */
  load(data: SceneData, id?: string): Scene {
    const scene = deserializeScene(data, this.registry, {
      ...(id === undefined ? {} : { id }),
      ...(this.logger === undefined ? {} : { logger: this.logger }),
    });
    this.register(scene);
    return scene;
  }

  unregister(id: string): boolean {
    const scene = this.scenes.get(id);
    if (!scene) return false;
    if (this.currentScene === scene) {
      this.currentScene = null;
    }
    this.scenes.delete(id);
    return true;
  }

  /** 切换当前场景。场景未注册时抛 `NOT_FOUND`。 */
  switchTo(id: string): Scene {
    const scene = this.scenes.get(id);
    if (!scene) {
      throw new EngineError('NOT_FOUND', `scene not registered: ${id}`, {
        details: { sceneId: id, available: [...this.scenes.keys()] },
      });
    }
    if (this.currentScene === scene) return scene;

    const previous = this.currentScene;
    this.currentScene = scene;
    this.logger?.info('scene switched', { from: previous?.id ?? null, to: scene.id });
    return scene;
  }

  ids(): string[] {
    return [...this.scenes.keys()];
  }

  /** 推进当前场景的组件 `onUpdate`。 */
  update(dtMs: number): void {
    this.currentScene?.update(dtMs);
  }

  /** 重算当前场景的脏世界矩阵。 */
  updateWorldMatrices(): number {
    return this.currentScene?.transforms.updateWorld() ?? 0;
  }

  clear(): void {
    for (const scene of this.scenes.values()) {
      scene.clear();
    }
    this.scenes.clear();
    this.currentScene = null;
  }
}
