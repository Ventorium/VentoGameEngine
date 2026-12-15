# wx.notifyGroupMembers(Object object)

> 基础库 3.7.8 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __以 [Promise 风格](/miniprogram/dev/framework/app-service/api.md#异步-API-返回-Promise) 调用__：支持
>
> __小程序插件__：不支持
>
> __限制__：仅在点击行为时调用

> 相关文档: [聊天工具模式](/minigame/dev/guide/open-ability/chat-tool.md)

## 功能描述

提醒用户完成任务，标题长度不超过 30 个字符，支持中英文和数字，中文算2个字符。

## 参数

### Object object


```json
[
  {
    "属性": "title",
    "类型": "string",
    "默认值": "",
    "必填": "是",
    "说明": "文字链标题，发送的内容将由微信拼接为：@的成员列表+“请完成：”/\"请参与：\"+打开小程序的文字链，如「@alex @cindy 请完成：团建报名统计」。"
  },
  {
    "属性": "members",
    "类型": "Array.<string>",
    "默认值": "",
    "必填": "是",
    "说明": "需要提醒的用户 group_openid 列表"
  },
  {
    "属性": "entrancePath",
    "类型": "string",
    "默认值": "",
    "必填": "是",
    "说明": "文字链跳转路径"
  },
  {
    "属性": "type",
    "类型": "string",
    "默认值": "complete",
    "必填": "否",
    "说明": "展示的动词",
    "子项": [
      {
        "合法值": "participate",
        "说明": "请参与"
      },
      {
        "合法值": "complete",
        "说明": "请完成"
      }
    ]
  },
  {
    "属性": "success",
    "类型": "function",
    "默认值": "",
    "必填": "否",
    "说明": "接口调用成功的回调函数"
  },
  {
    "属性": "fail",
    "类型": "function",
    "默认值": "",
    "必填": "否",
    "说明": "接口调用失败的回调函数"
  },
  {
    "属性": "complete",
    "类型": "function",
    "默认值": "",
    "必填": "否",
    "说明": "接口调用结束的回调函数（调用成功、失败都会执行）"
  }
]
```

## 示例代码

```javascript

  // 最终聊天内显示 @alex @cindy 请完成：团建报名统计
  wx.notifyGroupMembers({
    title: '团建报名统计',
    members: ['alex', 'cindy],
    entrancePath: '/path/to/page',
    type: 'complete',
  })

```
