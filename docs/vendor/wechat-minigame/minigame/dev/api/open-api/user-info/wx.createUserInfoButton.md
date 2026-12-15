# [UserInfoButton](/minigame/dev/api/open-api/user-info/UserInfoButton) wx.createUserInfoButton(Object object)

> 基础库 2.0.1 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __微信 鸿蒙 OS 版__：支持

## 功能描述

创建用户信息按钮。使用前请参考 [用户信息获取](/minigame/dev/guide/open-ability/user-info.md)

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
  },
  {
    "属性": "withCredentials",
    "类型": "boolean",
    "默认值": "true",
    "必填": "否",
    "说明": "是否带上登录态信息。当 withCredentials 为 true 时，要求此前有调用过 wx.login 且登录态尚未过期，此时返回的数据会包含 encryptedData, iv 等敏感信息；当 withCredentials 为 false 时，不要求有登录态，返回的数据不包含 encryptedData, iv 等敏感信息。"
  },
  {
    "属性": "lang",
    "类型": "string",
    "默认值": "en",
    "必填": "否",
    "说明": "描述用户信息的语言",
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
  }
]
```

## 返回值

### [UserInfoButton](/minigame/dev/api/open-api/user-info/UserInfoButton)

## 示例代码

```javascript

let button = wx.createUserInfoButton({
  type: 'text',
  text: '获取用户信息',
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
button.onTap((res) => {
  console.log(res)
})

```
