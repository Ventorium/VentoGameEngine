# TCPSocket.write(string|ArrayBuffer data)

> __小程序插件__：不支持
>
> __微信 Windows 版__：支持
>
> __微信 Mac 版__：支持
>
> __微信 鸿蒙 OS 版__：支持

> 相关文档: [网络使用说明](/minigame/dev/guide/base-ability/network.md)

## 功能描述

在 socket 上发送数据

## 参数

### string|ArrayBuffer data

要发送的数据

## 示例代码

```javascript

  const tcp = wx.createTCPSocket()
  tcp.write('hello, how are you')

```
