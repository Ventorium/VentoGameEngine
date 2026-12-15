# wx.checkIsSupportFacialRecognition(Object object)

> 基础库 3.8.12 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __以 [Promise 风格](/miniprogram/dev/framework/app-service/api.md#异步-API-返回-Promise) 调用__：不支持
>
> __小程序插件__：不支持
>
> __微信 鸿蒙 OS 版__：支持

> 相关文档: [微信人脸核身](/miniprogram/dev/platform-capabilities/cityservice/FacialRecognitionVerify.md)

## 功能描述

检查当前设备是否支持人脸识别能力

## 参数

### Object object

| 属性 | 类型 | 默认值 | 必填 | 说明 |
| ---- | ---- | ------ | -------- | ---- |
| success | function |  | 否 | 接口调用成功的回调函数 |
| fail | function |  | 否 | 接口调用失败的回调函数 |
| complete | function |  | 否 | 接口调用结束的回调函数（调用成功、失败都会执行） |

## 示例代码

```js
wx.checkIsSupportFacialRecognition({
  success() {
   // 支持人脸识别
  },
  fail() {
   // 不支持人脸识别
  },
})
```
