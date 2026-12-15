# TCPSocket.offBindWifi(function listener)

> 基础库 2.25.0 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __小程序插件__：不支持
>
> __微信 Windows 版__：支持
>
> __微信 Mac 版__：支持
>
> __微信 鸿蒙 OS 版__：支持

> 相关文档: [网络使用说明](/minigame/dev/guide/base-ability/network.md)

## 功能描述

移除当一个 socket 绑定当前 wifi 网络成功时触发该事件的监听函数

## 参数

### function listener

onBindWifi 传入的监听函数。不传此参数则移除所有监听函数。

## 示例代码
```js
const listener = function (res) { console.log(res) }

TCPSocket.onBindWifi(listener)
TCPSocket.offBindWifi(listener) // 需传入与监听时同一个的函数对象
```
