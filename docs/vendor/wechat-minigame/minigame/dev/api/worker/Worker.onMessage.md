# Worker.onMessage(function listener)

> __小程序插件__：不支持

> 相关文档: [多线程 Worker](/minigame/dev/guide/base-ability/workers.md)

## 功能描述

监听主线程/Worker 线程向当前线程发送的消息的事件。

## 参数

### function listener

主线程/Worker 线程向当前线程发送的消息的事件的监听函数

#### 参数

##### Object res

| 属性 | 类型 | 说明 |
| ---- | ---- | ---- |
| message  | Object | 主线程/Worker 线程向当前线程发送的消息 |
