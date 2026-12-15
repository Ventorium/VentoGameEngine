# wx.offNetworkStatusChange(function listener)

> 基础库 2.9.3 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __小程序插件__：支持，需要小程序基础库版本不低于 [2.9.1](/miniprogram/dev/framework/compatibility.md)

> 相关文档: [弱网体验优化](/minigame/dev/guide/performance/weak-network.md)、[网络调优](/miniprogram/dev/framework/performance/network.md)

## 功能描述

移除网络状态变化事件的监听函数

## 参数

### function listener

onNetworkStatusChange 传入的监听函数。不传此参数则移除所有监听函数。

## 示例代码
```js
const listener = function (res) { console.log(res) }

wx.onNetworkStatusChange(listener)
wx.offNetworkStatusChange(listener) // 需传入与监听时同一个的函数对象
```
