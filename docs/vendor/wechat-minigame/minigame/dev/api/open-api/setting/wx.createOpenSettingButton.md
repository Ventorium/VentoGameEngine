# [OpenSettingButton](/minigame/dev/api/open-api/setting/OpenSettingButton) wx.createOpenSettingButton(Object object)

从基础库 [3.0.0](/miniprogram/dev/framework/compatibility.md) 开始，本接口停止维护，请使用 [wx.openSetting](/minigame/dev/api/open-api/setting/wx.openSetting) 代替

> 基础库 2.0.7 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

## 功能描述

创建打开设置页面的按钮

## 参数

### Object object


```json
[
  {
    "属性": "type",
    "类型": "string",
    "默认值": "",
    "必填": "是",
    "说明": "按钮的类型。",
    "子项": [
      {
        "合法值": "text",
        "说明": "可以设置背景色和文本的按钮"
      },
      {
        "合法值": "image",
        "说明": "只能设置背景贴图的按钮，背景贴图会直接拉伸到按钮的宽高"
      }
    ]
  },
  {
    "属性": "text",
    "类型": "string",
    "默认值": "",
    "必填": "否",
    "说明": "按钮上的文本，仅当 type 为 \u0000INLINECODE_0\u0000 时有效"
  },
  {
    "属性": "image",
    "类型": "string",
    "默认值": "",
    "必填": "否",
    "说明": "按钮的背景图片，仅当 type 为 \u0000INLINECODE_1\u0000 时有效"
  },
  {
    "属性": "style",
    "类型": "Object",
    "默认值": "",
    "必填": "是",
    "说明": "按钮的样式",
    "子项": [
      {
        "结构属性": "left",
        "类型": "number",
        "默认值": "",
        "必填": "是",
        "说明": "左上角横坐标"
      },
      {
        "结构属性": "top",
        "类型": "number",
        "默认值": "",
        "必填": "是",
        "说明": "左上角纵坐标"
      },
      {
        "结构属性": "width",
        "类型": "number",
        "默认值": "",
        "必填": "是",
        "说明": "宽度"
      },
      {
        "结构属性": "height",
        "类型": "number",
        "默认值": "",
        "必填": "是",
        "说明": "高度"
      },
      {
        "结构属性": "backgroundColor",
        "类型": "string",
        "默认值": "",
        "必填": "是",
        "说明": "背景颜色"
      },
      {
        "结构属性": "borderColor",
        "类型": "string",
        "默认值": "",
        "必填": "否",
        "说明": "边框颜色"
      },
      {
        "结构属性": "borderWidth",
        "类型": "number",
        "默认值": "",
        "必填": "否",
        "说明": "边框宽度"
      },
      {
        "结构属性": "borderRadius",
        "类型": "number",
        "默认值": "",
        "必填": "否",
        "说明": "边框圆角"
      },
      {
        "结构属性": "color",
        "类型": "string",
        "默认值": "",
        "必填": "否",
        "说明": "文本的颜色。格式为 6 位 16 进制数。"
      },
      {
        "结构属性": "textAlign",
        "类型": "string",
        "默认值": "",
        "必填": "否",
        "说明": "文本的水平居中方式",
        "子项": [
          {
            "合法值": "left",
            "说明": "居左"
          },
          {
            "合法值": "center",
            "说明": "居中"
          },
          {
            "合法值": "right",
            "说明": "居右"
          }
        ]
      },
      {
        "结构属性": "fontSize",
        "类型": "number",
        "默认值": "",
        "必填": "否",
        "说明": "字号"
      },
      {
        "结构属性": "lineHeight",
        "类型": "number",
        "默认值": "",
        "必填": "否",
        "说明": "文本的行高"
      }
    ]
  }
]
```

## 返回值

### [OpenSettingButton](/minigame/dev/api/open-api/setting/OpenSettingButton)

## 示例代码

```javascript

let button = wx.createOpenSettingButton({
  type: 'text',
  text: '打开设置页面',
  style: {
    left: 10,
    top: 76,
    width: 200,
    height: 40,
    lineHeight: 40,
    backgroundColor: '#ff0000',
    color: '#ffffff',
    textAlign: 'center',
    fontSize: 16,
    borderRadius: 4
  }
})

```
