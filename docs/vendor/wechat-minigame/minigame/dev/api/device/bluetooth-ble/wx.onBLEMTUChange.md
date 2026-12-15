# wx.onBLEMTUChange(function listener)

> 基础库 2.20.1 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __小程序插件__：支持，需要小程序基础库版本不低于 [2.20.1](/miniprogram/dev/framework/compatibility.md)
>
> __微信 鸿蒙 OS 版__：支持

> 相关文档: [蓝牙低功耗 (BLE)](/minigame/dev/guide/device/ble.md)

## 功能描述

监听蓝牙低功耗的最大传输单元变化事件（仅安卓触发）。

## 参数

### function listener

蓝牙低功耗的最大传输单元变化事件的监听函数

#### 参数

##### Object res

| 属性 | 类型 | 说明 |
| ---- | ---- | ---- |
| deviceId  | string | 蓝牙设备 id |
| mtu  | number | 最大传输单元 |

## 示例代码

[在开发者工具中预览效果](https://developers.weixin.qq.com/s/pQU51zmz7a3K)
```js
wx.onBLEMTUChange(function (res) {
  console.log('bluetooth mtu is', res.mtu)
})
```
