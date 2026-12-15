# [BannerAd](/minigame/dev/api/ad/BannerAd) wx.createBannerAd(Object object)

从基础库 [3.5.5](/miniprogram/dev/framework/compatibility.md) 开始，本接口停止维护，请使用 [wx.createCustomAd](/minigame/dev/api/ad/wx.createCustomAd) 代替

> 基础库 2.0.4 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

## 功能描述

创建 banner 广告组件。请通过 [wx.getSystemInfoSync()](/minigame/dev/api/base/system/wx.getSystemInfoSync) 返回对象的 SDKVersion 判断基础库版本号 >= 2.0.4 后再使用该 API。每次调用该方法创建 banner 广告都会返回一个全新的实例。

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
    "说明": "广告自动刷新的间隔时间，单位为秒，参数值必须大于等于30（该参数不传入时 Banner 广告不会自动刷新）"
  },
  {
    "属性": "style",
    "类型": "Object",
    "默认值": "",
    "必填": "是",
    "说明": "banner 广告组件的样式",
    "子项": [
      {
        "结构属性": "left",
        "类型": "number",
        "默认值": "",
        "必填": "是",
        "说明": "banner 广告组件的左上角横坐标"
      },
      {
        "结构属性": "top",
        "类型": "number",
        "默认值": "",
        "必填": "是",
        "说明": "banner 广告组件的左上角纵坐标"
      },
      {
        "结构属性": "width",
        "类型": "number",
        "默认值": "",
        "必填": "是",
        "说明": "banner 广告组件的宽度"
      },
      {
        "结构属性": "height",
        "类型": "number",
        "默认值": "",
        "必填": "是",
        "说明": "banner 广告组件的高度"
      }
    ]
  }
]
```

## 返回值

### [BannerAd](/minigame/dev/api/ad/BannerAd)

banner 广告组件
