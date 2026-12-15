# wx.openSystemBluetoothSetting(Object object)

> 基础库 2.20.1 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __以 [Promise 风格](/miniprogram/dev/framework/app-service/api.md#异步-API-返回-Promise) 调用__：支持
>
> __需要页面权限__：当前是插件页面时，宿主小程序不能调用该接口，反之亦然
>
> __小程序插件__：支持，需要小程序基础库版本不低于 [2.21.3](/miniprogram/dev/framework/compatibility.md)
>
> __微信 鸿蒙 OS 版__：支持
>
> __限制__：仅在点击行为时调用

## 功能描述

跳转系统蓝牙设置页。仅支持安卓。

## 参数

### Object object

| 属性 | 类型 | 默认值 | 必填 | 说明 |
| ---- | ---- | ------ | -------- | ---- |
| success | function |  | 否 | 接口调用成功的回调函数 |
| fail | function |  | 否 | 接口调用失败的回调函数 |
| complete | function |  | 否 | 接口调用结束的回调函数（调用成功、失败都会执行） |

## 示例代码

```js
wx.openSystemBluetoothSetting({
  success (res) {
    console.log(res)
  }
})
```
