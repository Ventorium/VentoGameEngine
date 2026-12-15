# wx.onVoIPChatStateChanged(function listener)

> 基础库 2.16.0 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __小程序插件__：不支持
>
> __微信 Windows 版__：支持
>
> __微信 Mac 版__：支持

> 相关文档: [多人音视频对话](/minigame/dev/guide/open-ability/voip-chat.md)

## 功能描述

监听房间状态变化事件。

## 参数

### function listener

房间状态变化事件的监听函数

#### 参数

##### Object res

| 属性 | 类型 | 说明 |
| ---- | ---- | ---- |
| code  | Number | 事件码 |
| data  | object | 附加信息 |
| errCode  | Number | 错误码 |
| errMsg  | String | 调用结果 |
