/**
 * `@ventogame/environment-audio` — P3 环境驱动音频导演。
 *
 * 将 `@ventogame/environment` 的音频计划同步到 `@ventogame/platform` 的
 * `AudioPlatform` 流式播放器：按环境版本变化更新、懒创建、0 增益停止并复用、
 * 显式 `dispose()` 释放。只依赖 `@ventogame/core`、`@ventogame/environment`、
 * `@ventogame/platform`；不实现音频后端、不加载音频文件、不触碰平台原生 API。
 */

export type {
  EnvironmentAudioDirectorOptions,
  EnvironmentAudioErrorEvent,
  EnvironmentAudioErrorOperation,
  EnvironmentAudioLayerError,
  EnvironmentAudioLayerSource,
  EnvironmentAudioLayerState,
  EnvironmentAudioSourceMap,
  EnvironmentAudioSyncResult,
} from './types';

export {
  ENVIRONMENT_AUDIO_LAYER_PRIORITY,
  EnvironmentAudioDirector,
} from './director';
