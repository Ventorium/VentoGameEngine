# [GridAd](/minigame/dev/api/ad/GridAd) wx.createGridAd(Object object)

从基础库 [2.30.2](/miniprogram/dev/framework/compatibility.md) 开始，本接口停止维护

> 基础库 2.9.2 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

## 功能描述

创建 grid(格子) 。每次调用该方法创建 grid(格子) 广告都会返回一个全新的实例。

## 参数

### Object object


```json
[
  {
    "属性": "adUnitId",
    "类型": "string",
    "默认值": "",
    "必填": "是",
    "说明": "广告单元 id"
  },
  {
    "属性": "adIntervals",
    "类型": "number",
    "默认值": "",
    "必填": "否",
    "说明": "广告自动刷新的间隔时间，单位为秒，参数值必须大于等于30（该参数不传入时 grid(格子) 广告不会自动刷新）"
  },
  {
    "属性": "style",
    "类型": "Object",
    "默认值": "",
    "必填": "是",
    "说明": "grid(格子) 广告组件的样式",
    "子项": [
      {
        "结构属性": "left",
        "类型": "number",
        "默认值": "",
        "必填": "是",
        "说明": "grid(格子) 广告组件的左上角横坐标"
      },
      {
        "结构属性": "top",
        "类型": "number",
        "默认值": "",
        "必填": "是",
        "说明": "grid(格子) 广告组件的左上角纵坐标"
      },
      {
        "结构属性": "width",
        "类型": "number",
        "默认值": "",
        "必填": "是",
        "说明": "grid(格子) 广告组件的宽度"
      },
      {
        "结构属性": "height",
        "类型": "number",
        "默认值": "",
        "必填": "是",
        "说明": "grid(格子) 广告组件的高度"
      }
    ]
  },
  {
    "属性": "adTheme",
    "类型": "string",
    "默认值": "",
    "必填": "是",
    "说明": "grid(格子) 广告广告组件的主题，提供 \u0000INLINECODE_0\u0000 \u0000INLINECODE_1\u0000 两种主题选择。"
  },
  {
    "属性": "gridCount",
    "类型": "number",
    "默认值": "",
    "必填": "是",
    "说明": "grid(格子) 广告组件的格子个数，可设置爱5，8两种格子个数样式，默认值为5"
  }
]
```

## 返回值

### [GridAd](/minigame/dev/api/ad/GridAd)

grid(格子) 广告组件
