# wx.createBLEPeripheralServer(Object object)

> 基础库 2.10.3 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __以 [Promise 风格](/miniprogram/dev/framework/app-service/api.md#异步-API-返回-Promise) 调用__：支持
>
> __[用户授权](/minigame/dev/guide/base-ability/authorize.md)__：需要 scope.bluetooth
>
> __小程序插件__：支持，需要小程序基础库版本不低于 [2.22.1](/miniprogram/dev/framework/compatibility.md)
>
> __微信 鸿蒙 OS 版__：支持

> 相关文档: [蓝牙介绍](/minigame/dev/guide/device/bluetooth.md)

## 功能描述

建立本地作为蓝牙低功耗外围设备的服务端，可创建多个。

## 参数

### Object object

| 属性 | 类型 | 默认值 | 必填 | 说明 |
| ---- | ---- | ------ | -------- | ---- |
| success | function |  | 否 | 接口调用成功的回调函数 |
| fail | function |  | 否 | 接口调用失败的回调函数 |
| complete | function |  | 否 | 接口调用结束的回调函数（调用成功、失败都会执行） |

#### object.success 回调函数
##### 参数

###### Object res

| 属性 | 类型 | 说明 |
| ---- | ---- | ---- |
| server  | [BLEPeripheralServer](/minigame/dev/api/device/bluetooth-peripheral/BLEPeripheralServer) | 外围设备的服务端。 |
