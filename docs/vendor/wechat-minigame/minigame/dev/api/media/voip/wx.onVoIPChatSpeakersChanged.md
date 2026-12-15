# wx.onVoIPChatSpeakersChanged(function listener)

> 基础库 2.7.0 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __小程序插件__：支持，需要小程序基础库版本不低于 [2.9.1](/miniprogram/dev/framework/compatibility.md)
>
> __微信 Windows 版__：支持
>
> __微信 Mac 版__：支持

> 相关文档: [多人音视频对话](/minigame/dev/guide/open-ability/voip-chat.md)

## 功能描述

监听实时语音通话成员通话状态变化事件。有成员开始/停止说话时触发回调

## 参数

### function listener

实时语音通话成员通话状态变化事件的监听函数

#### 参数

##### Object res

| 属性 | 类型 | 说明 |
| ---- | ---- | ---- |
| openIdList  | Array.<String> | 还在实时语音通话中的成员 openId 名单 |
| errCode  | Number | 错误码 |
| errMsg  | String | 调用结果（错误原因） |
