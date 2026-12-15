# GridAd.offResize(function listener)

从基础库 [2.30.2](/miniprogram/dev/framework/compatibility.md) 开始，本接口停止维护

## 功能描述

移除 grid(格子) 广告尺寸变化事件的监听函数

## 参数

### function listener

onResize 传入的监听函数。不传此参数则移除所有监听函数。

## 示例代码
```js
const listener = function (res) { console.log(res) }

GridAd.onResize(listener)
GridAd.offResize(listener) // 需传入与监听时同一个的函数对象
```
