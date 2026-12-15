# SocketTask.onClose(function listener)

> __小程序插件__：支持
>
> __微信 Windows 版__：支持
>
> __微信 Mac 版__：支持
>
> __微信 鸿蒙 OS 版__：支持

> 相关文档: [网络使用说明](/minigame/dev/guide/base-ability/network.md)、[局域网通信](/miniprogram/dev/framework/ability/mDNS.md)

## 功能描述

监听 WebSocket 连接关闭事件

## 参数

### function listener

WebSocket 连接关闭事件的监听函数

#### 参数

##### Object res

| 属性 | 类型 | 说明 |
| ---- | ---- | ---- |
| code  | number | 一个数字值表示关闭连接的状态号，表示连接被关闭的原因。 |
| reason  | string | 一个可读的字符串，表示连接被关闭的原因。 |
