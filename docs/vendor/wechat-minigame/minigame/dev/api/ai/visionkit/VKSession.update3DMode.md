# VKSession.update3DMode(Object object)

> 基础库 2.30.2 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __小程序插件__：支持，需要小程序基础库版本不低于 [2.30.2](/miniprogram/dev/framework/compatibility.md)

## 功能描述

更新三维识别相关配置，要求调 [wx.createVKSession](/minigame/dev/api/ai/visionkit/wx.createVKSession) 时使用 face / hand / body。

## 参数

### Object object

| 属性 | 类型 | 默认值 | 必填 | 说明 |
| ---- | ---- | ------ | -------- | ---- |
| open3d | boolean |  | 是 | 是否开启三维识别 |
