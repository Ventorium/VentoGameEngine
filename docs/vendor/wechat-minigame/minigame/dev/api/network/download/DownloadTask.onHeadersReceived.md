# DownloadTask.onHeadersReceived(function listener)

> 基础库 2.1.0 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __小程序插件__：支持

> 相关文档: [网络使用说明](/minigame/dev/guide/base-ability/network.md)、[局域网通信](/miniprogram/dev/framework/ability/mDNS.md)

## 功能描述

监听 HTTP Response Header 事件。会比请求完成事件更早

## 参数

### function listener

HTTP Response Header 事件的监听函数

#### 参数

##### Object res

| 属性 | 类型 | 说明 |
| ---- | ---- | ---- |
| header  | Object | 开发者服务器返回的 HTTP Response Header |
