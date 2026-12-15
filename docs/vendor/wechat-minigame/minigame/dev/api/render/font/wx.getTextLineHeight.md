# number wx.getTextLineHeight(Object object)

> __以 [Promise 风格](/miniprogram/dev/framework/app-service/api.md#异步-API-返回-Promise) 调用__：不支持
>
> __微信 Windows 版__：支持
>
> __微信 Mac 版__：支持
>
> __微信 鸿蒙 OS 版__：支持

## 功能描述

获取一行文本的行高

## 参数

### Object object


```json
[
  {
    "属性": "fontStyle",
    "类型": "string",
    "默认值": "normal",
    "必填": "否",
    "说明": "字体样式",
    "子项": [
      {
        "合法值": "normal",
        "说明": "正常"
      },
      {
        "合法值": "italic",
        "说明": "斜体"
      }
    ]
  },
  {
    "属性": "fontWeight",
    "类型": "string",
    "默认值": "normal",
    "必填": "否",
    "说明": "字重",
    "子项": [
      {
        "合法值": "normal",
        "说明": "正常"
      },
      {
        "合法值": "bold",
        "说明": "粗体"
      }
    ]
  },
  {
    "属性": "fontSize",
    "类型": "number",
    "默认值": "16",
    "必填": "否",
    "说明": "字号"
  },
  {
    "属性": "fontFamily",
    "类型": "string",
    "默认值": "",
    "必填": "是",
    "说明": "字体名称"
  },
  {
    "属性": "text",
    "类型": "string",
    "默认值": "",
    "必填": "是",
    "说明": "文本的内容"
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

## 返回值

### number

文本的行高
