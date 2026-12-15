# VKSession.updateMaskMode(Object object)

> 基础库 3.2.1 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __小程序插件__：支持，需要小程序基础库版本不低于 [3.2.1](/miniprogram/dev/framework/compatibility.md)

## 功能描述

设置裁剪相关配置，要求调 [wx.createVKSession](/minigame/dev/api/ai/visionkit/wx.createVKSession) 时使用 shoe。

## 参数

### Object object

| 属性 | 类型 | 默认值 | 必填 | 说明 |
| ---- | ---- | ------ | -------- | ---- |
| useMask | boolean |  | 是 | 设置是否开启试鞋，返回腿部遮挡纹理 |
