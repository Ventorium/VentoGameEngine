# [InterstitialAd](/minigame/dev/api/ad/InterstitialAd) wx.createInterstitialAd(Object object)

> 基础库 2.6.0 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __小程序插件__：支持，需要小程序基础库版本不低于 [2.8.1](/miniprogram/dev/framework/compatibility.md)

## 功能描述

创建插屏广告组件。请通过 [wx.getSystemInfoSync()](/minigame/dev/api/base/system/wx.getSystemInfoSync) 返回对象的 SDKVersion 判断基础库版本号后再使用该 API。每次调用该方法创建插屏广告都会返回一个全新的实例（小程序端的插屏广告实例不允许跨页面使用）。

## 参数

### Object object

| 属性 | 类型 | 默认值 | 必填 | 说明 |
| ---- | ---- | ------ | -------- | ---- |
| adUnitId | string |  | 是 | 广告单元 id |

## 返回值

### [InterstitialAd](/minigame/dev/api/ad/InterstitialAd)

插屏广告组件
