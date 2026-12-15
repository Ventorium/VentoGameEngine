# RecorderManager.onFrameRecorded(function listener)

> __小程序插件__：支持
>
> __微信 Windows 版__：支持
>
> __微信 Mac 版__：支持
>
> __微信 鸿蒙 OS 版__：支持

## 功能描述

监听已录制完指定帧大小的文件事件。如果设置了 frameSize，则会回调此事件。

## 参数

### function listener

已录制完指定帧大小的文件事件的监听函数

#### 参数

##### Object res

| 属性 | 类型 | 说明 |
| ---- | ---- | ---- |
| frameBuffer  | ArrayBuffer | 录音分片数据 |
| isLastFrame  | boolean | 当前帧是否正常录音结束前的最后一帧 |
