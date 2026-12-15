# wx.onNetworkWeakChange(function listener)

> 基础库 2.21.0 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __小程序插件__：不支持
>
> __微信 Windows 版__：支持

> 相关文档: [弱网体验优化](/minigame/dev/guide/performance/weak-network.md)、[网络调优](/miniprogram/dev/framework/performance/network.md)

## 功能描述

监听弱网状态变化事件

## 参数

### function listener

弱网状态变化事件的监听函数

#### 参数

##### Object res

| 属性 | 类型 | 说明 |
| ---- | ---- | ---- |
| weakNet  | boolean | 当前是否处于弱网状态 |
| networkType  | string | 当前网络类型 |

## 示例代码

```js
wx.onNetworkWeakChange(function (res) {
  console.log(res.weakNet)
  console.log(res.networkType)
})
// 取消监听
wx.offNetworkWeakChange()
```
