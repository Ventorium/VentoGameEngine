# [UDPSocket](/minigame/dev/api/network/udp/UDPSocket) wx.createUDPSocket(string type, Object options)

> 基础库 2.7.0 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __小程序插件__：支持，需要小程序基础库版本不低于 [2.11.1](/miniprogram/dev/framework/compatibility.md)
>
> __微信 Windows 版__：支持
>
> __微信 Mac 版__：支持
>
> __微信 鸿蒙 OS 版__：支持

> 相关文档: [网络使用说明](/minigame/dev/guide/base-ability/network.md)、[局域网通信](/miniprogram/dev/framework/ability/mDNS.md)

## 功能描述

创建一个 UDP Socket 实例。使用前请注意阅读[相关说明](/minigame/dev/guide/base-ability/network.md)。

## 参数

### string type

> 基础库 2.18.0 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

套接字族，必须是 udp4 或 udp6，默认是 udp4

### Object options

配置参数，例如contextId: magicBrush环境下的contextId

## 返回值

### [UDPSocket](/minigame/dev/api/network/udp/UDPSocket)

一个 UDP Socket 实例
