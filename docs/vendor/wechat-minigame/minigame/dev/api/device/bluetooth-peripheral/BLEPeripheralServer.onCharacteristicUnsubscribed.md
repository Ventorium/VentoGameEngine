# BLEPeripheralServer.onCharacteristicUnsubscribed(function listener)

> 基础库 2.13.0 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __小程序插件__：不支持

> 相关文档: [蓝牙介绍](/minigame/dev/guide/device/bluetooth.md)

## 功能描述

监听取消特征订阅事件，仅 iOS 支持。

## 参数

### function listener

取消特征订阅事件的监听函数

#### 参数

##### Object res

| 属性 | 类型 | 说明 |
| ---- | ---- | ---- |
| serviceId  | String | 蓝牙特征对应服务的 UUID |
| characteristicId  | String | 蓝牙特征的 UUID |
