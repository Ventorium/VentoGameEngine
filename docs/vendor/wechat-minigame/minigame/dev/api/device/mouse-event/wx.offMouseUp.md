# wx.offMouseUp(function listener)

## 功能描述

移除鼠标按键弹起事件的监听函数

## 参数

### function listener

onMouseUp 传入的监听函数。不传此参数则移除所有监听函数。

## 示例代码
```js
const listener = function (res) { console.log(res) }

wx.onMouseUp(listener)
wx.offMouseUp(listener) // 需传入与监听时同一个的函数对象
```
