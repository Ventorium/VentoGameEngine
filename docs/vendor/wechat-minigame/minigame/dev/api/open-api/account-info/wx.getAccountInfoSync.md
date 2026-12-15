# Object wx.getAccountInfoSync()

> 基础库 2.2.2 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __小程序插件__：支持，需要小程序基础库版本不低于 [2.2.2](/miniprogram/dev/framework/compatibility.md)
>
> __微信 Windows 版__：支持
>
> __微信 Mac 版__：支持
>
> __微信 鸿蒙 OS 版__：支持

## 功能描述

获取当前账号信息。线上小程序版本号仅支持在正式版小程序中获取，开发版和体验版中无法获取。

## 返回值

### Object

账号信息


```json
[
  {
    "属性": "miniProgram",
    "类型": "Object",
    "说明": "小程序账号信息",
    "子项": [
      {
        "结构属性": "appId",
        "类型": "string",
        "说明": "小程序 appId",
        "最低版本": ""
      },
      {
        "结构属性": "envVersion",
        "类型": "string",
        "说明": "小程序版本",
        "最低版本": "[2.10.0](/miniprogram/dev/framework/compatibility.md)",
        "子项": [
          {
            "合法值": "develop",
            "说明": "开发版，提交代码审核时默认使用开发版进行审核。"
          },
          {
            "合法值": "trial",
            "说明": "体验版"
          },
          {
            "合法值": "release",
            "说明": "正式版"
          }
        ]
      },
      {
        "结构属性": "version",
        "类型": "string",
        "说明": "线上小程序版本号",
        "最低版本": "[2.10.2](/miniprogram/dev/framework/compatibility.md)"
      }
    ]
  },
  {
    "属性": "plugin",
    "类型": "Object",
    "说明": "插件账号信息（仅在插件中调用时包含这一项）",
    "子项": [
      {
        "结构属性": "appId",
        "类型": "string",
        "说明": "插件 appId"
      },
      {
        "结构属性": "version",
        "类型": "string",
        "说明": "插件版本号"
      }
    ]
  }
]
```

## 示例代码

```js
const accountInfo = wx.getAccountInfoSync();
console.log(accountInfo.miniProgram.appId) // 小程序 appId
console.log(accountInfo.plugin.appId) // 插件 appId
console.log(accountInfo.plugin.version) // 插件版本号， 'a.b.c' 这样的形式
```
