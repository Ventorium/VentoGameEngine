# Object wx.getBatteryInfoSync()

> __以 [Promise 风格](/miniprogram/dev/framework/app-service/api.md#异步-API-返回-Promise) 调用__：不支持
>
> __小程序插件__：支持，需要小程序基础库版本不低于 [2.15.0](/miniprogram/dev/framework/compatibility.md)
>
> __微信 Windows 版__：支持
>
> __微信 鸿蒙 OS 版__：支持

## 功能描述

[wx.getBatteryInfo](/minigame/dev/api/device/battery/wx.getBatteryInfo) 的同步版本

## 返回值

### Object res

| 属性 | 类型 | 说明 | 最低版本 |
| ---- | ---- | ---- | -------- |
| level  | number | 设备电量，范围 1 - 100 |  |
| isCharging  | boolean | 是否正在充电中 |  |
| isLowPowerModeEnabled  | boolean | 是否处于省电模式 | [3.5.0](/miniprogram/dev/framework/compatibility.md) |
