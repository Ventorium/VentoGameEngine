# wx.offFoldStateChange(function listener)

> 基础库 3.18.0 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __小程序插件__：不支持
>
> __微信 iOS 版__：支持
>
> __微信 Android 版__：支持
>
> __微信 鸿蒙 OS 版__：支持

## 功能描述

移除手机折叠状态变化事件的监听函数

## 参数

### function listener

onFoldStateChange 传入的监听函数。不传此参数则移除所有监听函数。

## 示例代码
```js
const listener = function (res) { console.log(res) }

wx.onFoldStateChange(listener)
wx.offFoldStateChange(listener) // 需传入与监听时同一个的函数对象
```
