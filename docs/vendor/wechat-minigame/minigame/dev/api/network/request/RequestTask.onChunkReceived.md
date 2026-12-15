# RequestTask.onChunkReceived(function listener)

> 基础库 2.20.1 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __小程序插件__：支持

> 相关文档: [网络使用说明](/minigame/dev/guide/base-ability/network.md)、[局域网通信](/miniprogram/dev/framework/ability/mDNS.md)、[移动解析HttpDNS](/minigame/dev/guide/base-ability/HTTPDNS.md)

## 功能描述

监听 Transfer-Encoding Chunk Received 事件。当接收到新的chunk时触发。

## 参数

### function listener

Transfer-Encoding Chunk Received 事件的监听函数

#### 参数

##### Object res

| 属性 | 类型 | 说明 |
| ---- | ---- | ---- |
| data  | ArrayBuffer | 返回的chunk buffer |
