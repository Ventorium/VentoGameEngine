# RecorderManager.onInterruptionEnd(function listener)

> 基础库 2.3.0 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __小程序插件__：支持
>
> __微信 Windows 版__：支持
>
> __微信 Mac 版__：支持
>
> __微信 鸿蒙 OS 版__：支持

## 功能描述

监听录音中断结束事件。在收到 interruptionBegin 事件之后，小程序内所有录音会暂停，收到此事件之后才可再次录音成功。

## 参数

### function listener

录音中断结束事件的监听函数
