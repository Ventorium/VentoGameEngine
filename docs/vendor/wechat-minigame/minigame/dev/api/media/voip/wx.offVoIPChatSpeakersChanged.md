# wx.offVoIPChatSpeakersChanged(function listener)

> 基础库 2.9.0 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __小程序插件__：支持，需要小程序基础库版本不低于 [2.9.1](/miniprogram/dev/framework/compatibility.md)
>
> __微信 Windows 版__：支持
>
> __微信 Mac 版__：支持

> 相关文档: [多人音视频对话](/minigame/dev/guide/open-ability/voip-chat.md)

## 功能描述

移除实时语音通话成员通话状态变化事件的监听函数

## 参数

### function listener

onVoIPChatSpeakersChanged 传入的监听函数。不传此参数则移除所有监听函数。

## 示例代码
```js
const listener = function (res) { console.log(res) }

wx.onVoIPChatSpeakersChanged(listener)
wx.offVoIPChatSpeakersChanged(listener) // 需传入与监听时同一个的函数对象
```
