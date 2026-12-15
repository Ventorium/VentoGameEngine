# wx.initFaceDetect(Object object)

该接口已停止维护，推荐使用 [wx.createVKSession](/minigame/dev/api/ai/visionkit/wx.createVKSession) 代替

> 基础库 2.18.0 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __以 [Promise 风格](/miniprogram/dev/framework/app-service/api.md#异步-API-返回-Promise) 调用__：不支持
>
> __小程序插件__：支持，需要小程序基础库版本不低于 [2.21.3](/miniprogram/dev/framework/compatibility.md)

## 功能描述

初始化人脸检测。本接口不再维护，请使用 [wx.createVKSession](/minigame/dev/api/ai/visionkit/wx.createVKSession) 接口代替。详情参考[人脸检测指南文档](/miniprogram/dev/framework/open-ability/visionkit/face.md)

## 参数

### Object object

| 属性 | 类型 | 默认值 | 必填 | 说明 |
| ---- | ---- | ------ | -------- | ---- |
| success | function |  | 否 | 接口调用成功的回调函数 |
| fail | function |  | 否 | 接口调用失败的回调函数 |
| complete | function |  | 否 | 接口调用结束的回调函数（调用成功、失败都会执行） |

### 特别说明
若小程序人脸识别功能涉及采集、存储用户生物特征（如人脸照片或视频、身份证和手持身份证、身份证照和免冠照等），此类型服务需使用[微信原生人脸识别接口](https://developers.weixin.qq.com/community/develop/doc/000442d352c1202bd498ecb105c00d?highline=%E4%BA%BA%E8%84%B8%E6%A0%B8%E8%BA%AB)。
