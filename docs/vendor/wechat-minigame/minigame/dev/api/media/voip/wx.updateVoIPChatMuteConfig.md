# wx.updateVoIPChatMuteConfig(Object object)

> 基础库 2.7.0 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __以 [Promise 风格](/miniprogram/dev/framework/app-service/api.md#异步-API-返回-Promise) 调用__：支持
>
> __小程序插件__：支持，需要小程序基础库版本不低于 [2.9.0](/miniprogram/dev/framework/compatibility.md)
>
> __微信 Windows 版__：支持
>
> __微信 Mac 版__：支持
>
> __微信 鸿蒙 OS 版__：支持

> 相关文档: [多人音视频对话](/minigame/dev/guide/open-ability/voip-chat.md)

## 功能描述

更新实时语音静音设置

## 参数

### Object object


```json
[
  {
    "属性": "muteConfig",
    "类型": "Object",
    "默认值": "",
    "必填": "是",
    "说明": "静音设置",
    "子项": [
      {
        "结构属性": "muteMicrophone",
        "类型": "Boolean",
        "默认值": "false",
        "必填": "否",
        "说明": "是否静音麦克风"
      },
      {
        "结构属性": "muteEarphone",
        "类型": "Boolean",
        "默认值": "false",
        "必填": "否",
        "说明": "是否静音耳机"
      }
    ]
  },
  {
    "属性": "success",
    "类型": "function",
    "默认值": "",
    "必填": "否",
    "说明": "接口调用成功的回调函数"
  },
  {
    "属性": "fail",
    "类型": "function",
    "默认值": "",
    "必填": "否",
    "说明": "接口调用失败的回调函数"
  },
  {
    "属性": "complete",
    "类型": "function",
    "默认值": "",
    "必填": "否",
    "说明": "接口调用结束的回调函数（调用成功、失败都会执行）"
  }
]
```
