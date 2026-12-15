# BLEPeripheralServer.writeCharacteristicValue(Object Object)

> 基础库 2.10.3 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __以 [Promise 风格](/miniprogram/dev/framework/app-service/api.md#异步-API-返回-Promise) 调用__：不支持
>
> __小程序插件__：不支持
>
> __微信 鸿蒙 OS 版__：支持

> 相关文档: [蓝牙介绍](/minigame/dev/guide/device/bluetooth.md)

## 功能描述

往指定特征写入二进制数据值，并通知已连接的主机，从机的特征值已发生变化，该接口会处理是走回包还是走订阅。

## 参数

### Object Object

| 属性 | 类型 | 默认值 | 必填 | 说明 |
| ---- | ---- | ------ | -------- | ---- |
| serviceId | String |  | 是 | 蓝牙特征对应服务的 UUID |
| characteristicId | String |  | 是 | 蓝牙特征的 UUID |
| value | ArrayBuffer |  | 是 | characteristic 对应的二进制值 |
| needNotify | Boolean |  | 是 | 是否需要通知主机 value 已更新 |
| callbackId | Number |  | 否 | 可选，处理回包时使用 |
| success | function |  | 否 | 接口调用成功的回调函数 |
| fail | function |  | 否 | 接口调用失败的回调函数 |
| complete | function |  | 否 | 接口调用结束的回调函数（调用成功、失败都会执行） |
