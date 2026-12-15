# wx.getUserInfo(Object object)

> __以 [Promise 风格](/miniprogram/dev/framework/app-service/api.md#异步-API-返回-Promise) 调用__：不支持
>
> __[用户授权](/minigame/dev/guide/base-ability/authorize.md)__：需要 scope.WxFriendInteraction

## 功能描述

批量获取用户信息，仅支持获取自己和好友的用户信息。该接口需要用户授权，且只在开放数据域下可用。

## 参数

### Object object


```json
[
  {
    "属性": "openIdList",
    "类型": "Array.<string>",
    "默认值": "[]",
    "必填": "否",
    "说明": "要获取信息的用户的 openId 数组，如果要获取当前用户信息，则将数组中的一个元素设为 'selfOpenId'"
  },
  {
    "属性": "lang",
    "类型": "string",
    "默认值": "en",
    "必填": "否",
    "说明": "显示用户信息的语言",
    "子项": [
      {
        "合法值": "en",
        "说明": "英文"
      },
      {
        "合法值": "zh_CN",
        "说明": "简体中文"
      },
      {
        "合法值": "zh_TW",
        "说明": "繁体中文"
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

#### object.success 回调函数
##### 参数

###### Object res


```json
[
  {
    "属性": "data",
    "类型": "Array.<Object>",
    "说明": "用户信息列表",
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

获取当前用户和其他几个用户的用户信息
```javascript

wx.getUserInfo({
  openIdList: ['selfOpenId', 'ownAP0b9qt6AzvYOSWOX8VX8KMq0', 'ownAP0QJHIN2w3X60EUsj2Vah5Ig', 'ownAP0f8ANWUCcloXN1oZPfxtz0g'],
  lang: 'zh_CN',
  success: (res) => {
    console.log('success', res.data)
  },
  fail: (res) => {
    reject(res)
  }
})

```
