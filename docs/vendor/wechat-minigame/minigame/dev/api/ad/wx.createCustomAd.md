# [CustomAd](/minigame/dev/api/ad/CustomAd) wx.createCustomAd(Object object)

> 基础库 2.11.1 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __微信 鸿蒙 OS 版__：支持，需要微信客户端版本不低于 3.16.3

## 功能描述

创建原生模板广告组件。请通过 [wx.getSystemInfoSync()](/minigame/dev/api/base/system/wx.getSystemInfoSync) 返回对象的 SDKVersion 判断基础库版本号 >= 2.11.1 后再使用该 API。每次调用该方法创建原生模板广告都会返回一个全新的实例。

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
    "必填": "是",
    "说明": "广告自动刷新的间隔时间，单位为秒，参数值必须大于等于30（仅对支持自动刷新的模板生效）"
  },
  {
    "属性": "style",
    "类型": "Object",
    "默认值": "",
    "必填": "是",
    "说明": "原生模板广告组件的样式",
    "子项": [
      {
        "结构属性": "left",
        "类型": "number",
        "默认值": "",
        "必填": "是",
        "说明": "原生模板广告组件的左上角横坐标"
      },
      {
        "结构属性": "top",
        "类型": "number",
        "默认值": "",
        "必填": "是",
        "说明": "原生模板广告组件的左上角纵坐标"
      },
      {
        "结构属性": "width",
        "类型": "number",
        "默认值": "",
        "必填": "是",
        "说明": "原生模板广告组件的宽度（仅在某些模板生效，如矩阵格子）"
      },
      {
        "结构属性": "fixed",
        "类型": "boolean",
        "默认值": "",
        "必填": "是",
        "说明": "(只对小程序适用) 原生模板广告组件是否固定屏幕位置（不跟随屏幕滚动）"
      }
    ]
  }
]
```

## 返回值

### [CustomAd](/minigame/dev/api/ad/CustomAd)

原生模板广告组件
