# wx.isBluetoothDevicePaired(Object object)

> 基础库 2.20.1 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __以 [Promise 风格](/miniprogram/dev/framework/app-service/api.md#异步-API-返回-Promise) 调用__：支持
>
> __小程序插件__：支持，需要小程序基础库版本不低于 [2.19.1](/miniprogram/dev/framework/compatibility.md)
>
> __微信 鸿蒙 OS 版__：支持

> 相关文档: [蓝牙介绍](/minigame/dev/guide/device/bluetooth.md)

## 功能描述

查询蓝牙设备是否配对，仅安卓支持。

## 参数

### Object object

| 属性 | 类型 | 默认值 | 必填 | 说明 |
| ---- | ---- | ------ | -------- | ---- |
| deviceId | string |  | 是 | 蓝牙设备 id |
| success | function |  | 否 | 接口调用成功的回调函数 |
| fail | function |  | 否 | 接口调用失败的回调函数 |
| complete | function |  | 否 | 接口调用结束的回调函数（调用成功、失败都会执行） |
