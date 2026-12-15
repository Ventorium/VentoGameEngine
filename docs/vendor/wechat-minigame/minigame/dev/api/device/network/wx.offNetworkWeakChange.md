# wx.offNetworkWeakChange(function listener)

> 基础库 2.21.0 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __小程序插件__：不支持
>
> __微信 Windows 版__：支持

> 相关文档: [弱网体验优化](/minigame/dev/guide/performance/weak-network.md)、[网络调优](/miniprogram/dev/framework/performance/network.md)

## 功能描述

移除弱网状态变化事件的监听函数

## 参数

### function listener

onNetworkWeakChange 传入的监听函数。不传此参数则移除所有监听函数。

## 示例代码
```js
const listener = function (res) { console.log(res) }

wx.onNetworkWeakChange(listener)
wx.offNetworkWeakChange(listener) // 需传入与监听时同一个的函数对象
```
