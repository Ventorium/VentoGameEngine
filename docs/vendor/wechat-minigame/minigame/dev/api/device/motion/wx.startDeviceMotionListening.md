# wx.startDeviceMotionListening(Object object)

> 基础库 2.3.0 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __以 [Promise 风格](/miniprogram/dev/framework/app-service/api.md#异步-API-返回-Promise) 调用__：支持
>
> __小程序插件__：支持，需要小程序基础库版本不低于 [2.9.1](/miniprogram/dev/framework/compatibility.md)

## 功能描述

开始监听设备方向的变化。

## 参数

### Object object


```json
[
  {
    "属性": "interval",
    "类型": "string",
    "默认值": "normal",
    "必填": "否",
    "说明": "监听设备方向的变化回调函数的执行频率",
    "子项": [
      {
        "合法值": "game",
        "说明": "适用于更新游戏的回调频率，在 20ms/次 左右"
      },
      {
        "合法值": "ui",
        "说明": "适用于更新 UI 的回调频率，在 60ms/次 左右"
      },
      {
        "合法值": "normal",
        "说明": "普通的回调频率，在 200ms/次 左右"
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
