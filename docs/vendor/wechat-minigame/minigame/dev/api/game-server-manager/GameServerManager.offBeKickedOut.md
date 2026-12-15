# GameServerManager.offBeKickedOut(function listener)

> __微信 鸿蒙 OS 版__：支持

## 功能描述

移除自己被踢出当前房间的监听函数

## 参数

### function listener

onBeKickedOut 传入的监听函数。不传此参数则移除所有监听函数。

## 示例代码
```js
const listener = function (res) { console.log(res) }

GameServerManager.onBeKickedOut(listener)
GameServerManager.offBeKickedOut(listener) // 需传入与监听时同一个的函数对象
```
