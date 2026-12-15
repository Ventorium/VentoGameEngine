# RewardedVideoAd.offClose(function listener)

> __小程序插件__：不支持

## 功能描述

移除用户点击 `关闭广告` 按钮的事件的监听函数

## 参数

### function listener

onClose 传入的监听函数。不传此参数则移除所有监听函数。

## 示例代码
```js
const listener = function (res) { console.log(res) }

RewardedVideoAd.onClose(listener)
RewardedVideoAd.offClose(listener) // 需传入与监听时同一个的函数对象
```
