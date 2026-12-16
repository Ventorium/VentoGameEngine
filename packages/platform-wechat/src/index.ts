export { createWeChatPlatform, WeChatPlatform } from './platform';

export {
  DEFAULT_WECHAT_USER_FILE_QUOTA_BYTES,
  WeChatFilePlatform,
} from './fs';
export { WeChatAudioPlatform } from './audio';
export { WeChatClock, WeChatFramePlatform } from './frame';
export {
  mapWeChatScreenInfo,
  unwrapWeChatCanvas,
  WeChatGraphicsPlatform,
} from './graphics';
export { WeChatInputPlatform } from './input';
export {
  mapWeChatMemoryWarningLevel,
  WeChatLifecyclePlatform,
} from './lifecycle';
export { WeChatNetworkPlatform } from './network';
export { WeChatStoragePlatform } from './storage';

export type {
  WeChatAudioBufferSourceLike,
  WeChatAudioInterruptionEndListener,
  WeChatCanvasLike,
  WeChatCreateWorkerLike,
  WeChatEnvLike,
  WeChatFileStatsEntryLike,
  WeChatFileStatsLike,
  WeChatFileSystemManagerLike,
  WeChatGainNodeLike,
  WeChatHideListener,
  WeChatImageLike,
  WeChatInnerAudioContextLike,
  WeChatInnerAudioErrorLike,
  WeChatLoadSubpackageOptionsLike,
  WeChatLoadSubpackageTaskLike,
  WeChatMemoryWarningListener,
  WeChatPlatformOptions,
  WeChatRequestFailLike,
  WeChatRequestOptionsLike,
  WeChatRequestSuccessLike,
  WeChatRequestTaskLike,
  WeChatRuntime,
  WeChatSafeAreaLike,
  WeChatShowListener,
  WeChatStorageInfoLike,
  WeChatSubpackageProgressLike,
  WeChatSystemInfoLike,
  WeChatTouchEventLike,
  WeChatTouchLike,
  WeChatTouchListener,
  WeChatWebAudioContextLike,
  WeChatWindowInfoLike,
  WeChatWindowResizeListener,
} from './runtime';
