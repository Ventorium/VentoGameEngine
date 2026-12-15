# wx.onNetworkStatusChange(function listener)

> 基础库 1.1.0 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __小程序插件__：支持
>
> __微信 Windows 版__：支持
>
> __微信 鸿蒙 OS 版__：支持

> 相关文档: [弱网体验优化](/minigame/dev/guide/performance/weak-network.md)、[网络调优](/miniprogram/dev/framework/performance/network.md)

## 功能描述

监听网络状态变化事件

## 参数

### function listener

网络状态变化事件的监听函数

#### 参数

##### Object res


```json
[
  {
    "属性": "isConnected",
    "类型": "boolean",
    "说明": "当前是否有网络连接"
  },
  {
    "属性": "networkType",
    "类型": "string",
    "说明": "网络类型",
    "子项": [
      {
        "合法值": "wifi",
        "说明": "wifi 网络"
      },
      {
        "合法值": "2g",
        "说明": "2g 网络"
      },
      {
        "合法值": "3g",
        "说明": "3g 网络"
      },
      {
        "合法值": "4g",
        "说明": "4g 网络"
      },
      {
        "合法值": "5g",
        "说明": "5g 网络"
      },
      {
        "合法值": "unknown",
        "说明": "Android 下不常见的网络类型"
      },
      {
        "合法值": "none",
        "说明": "无网络"
      }
    ]
  }
]
```

## 示例代码

```js
wx.onNetworkStatusChange(function (res) {
  console.log(res.isConnected)
  console.log(res.networkType)
})
```
