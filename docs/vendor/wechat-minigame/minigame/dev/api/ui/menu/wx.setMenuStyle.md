# wx.setMenuStyle(Object object)

> __以 [Promise 风格](/miniprogram/dev/framework/app-service/api.md#异步-API-返回-Promise) 调用__：支持
>
> __微信 鸿蒙 OS 版__：支持

## 功能描述

动态设置通过右上角按钮拉起的菜单的样式。

## 参数

### Object object


```json
[
  {
    "属性": "style",
    "类型": "string",
    "默认值": "",
    "必填": "是",
    "说明": "样式风格",
    "子项": [
      {
        "合法值": "light",
        "说明": "浅色"
      },
      {
        "合法值": "dark",
        "说明": "深色"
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
