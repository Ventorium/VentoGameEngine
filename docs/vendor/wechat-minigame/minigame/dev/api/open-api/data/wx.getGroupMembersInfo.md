# wx.getGroupMembersInfo(Object object)

> 基础库 3.7.12 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __以 [Promise 风格](/miniprogram/dev/framework/app-service/api.md#异步-API-返回-Promise) 调用__：不支持

## 功能描述

获取所选群成员的头像、昵称，自行在开放数据域中渲染

## 参数

### Object object

| 属性 | 类型 | 默认值 | 必填 | 说明 |
| ---- | ---- | ------ | -------- | ---- |
| members | Array.<string> |  | 是 | 需要获取的群用户的 groupOpenId 列表 |
| success | function |  | 否 | 接口调用成功的回调函数 |
| fail | function |  | 否 | 接口调用失败的回调函数 |
| complete | function |  | 否 | 接口调用结束的回调函数（调用成功、失败都会执行） |

#### object.success 回调函数
##### 参数

###### Object res


```json
[
  {
    "属性": "membersInfo",
    "类型": "Array.<Object>",
    "说明": "所选用户的头像昵称列表",
    "子项": [
      {
        "结构属性": "avatarUrl",
        "类型": "string",
        "说明": "用户头像图片 url"
      },
      {
        "结构属性": "city",
        "类型": "string",
        "说明": "用户所在城市"
      },
      {
        "结构属性": "country",
        "类型": "string",
        "说明": "用户所在国家"
      },
      {
        "结构属性": "gender",
        "类型": "number",
        "说明": "用户性别"
      },
      {
        "结构属性": "language",
        "类型": "string",
        "说明": "显示 country province city 所用的语言"
      },
      {
        "结构属性": "nickName",
        "类型": "string",
        "说明": "用户昵称"
      },
      {
        "结构属性": "openId",
        "类型": "string",
        "说明": "用户 openId"
      },
      {
        "结构属性": "province",
        "类型": "string",
        "说明": "用户所在省份"
      }
    ]
  }
]
```

## 示例代码

获取所选群用户的用户信息
```javascript

wx.getGroupMembersInfo({
  members: ["geoupopenidxxxxxx", "geoupopenidyyyyyy", "geoupopenidzzzzz"],
  success: (res) => {
    console.log('success', res.membersInfo) // [ { groupOpenId: "geoupopenidxxxxxx", nickName: "xx", avatarUrl: "https://example.jpg" }, {}, {} ]
  }
})

```
