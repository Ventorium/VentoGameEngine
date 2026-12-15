# wx.shareTextToGroup(Object object)

> 基础库 3.7.12 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __以 [Promise 风格](/miniprogram/dev/framework/app-service/api.md#异步-API-返回-Promise) 调用__：不支持

> 相关文档: [聊天工具模式](/minigame/dev/guide/open-ability/chat-tool.md)

## 功能描述

转发文本到聊天

## 参数

### Object object

| 属性 | 类型 | 默认值 | 必填 | 说明 |
| ---- | ---- | ------ | -------- | ---- |
| content | string |  | 是 | 要分享的文本内容 |
| needShowEntrance | boolean | true | 否 | 分享的表情消息是否要带小程序入口 |
| entrancePath | string | '' | 否 | 如需传递参数，只传 query 即可，query 形如 ?a=1&b=2 |
| success | function |  | 否 | 接口调用成功的回调函数 |
| fail | function |  | 否 | 接口调用失败的回调函数 |
| complete | function |  | 否 | 接口调用结束的回调函数（调用成功、失败都会执行） |

## 示例代码

```javascript

  wx.shareTextToGroup({
    content: '分享文本到聊天'
  })

```
