# wx.onBeaconServiceChange(function listener)

> 基础库 1.2.0 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __小程序插件__：支持，需要小程序基础库版本不低于 [1.9.6](/miniprogram/dev/framework/compatibility.md)
>
> __微信 鸿蒙 OS 版__：支持

> 相关文档: [蓝牙信标 (Beacon)](/minigame/dev/guide/device/beacon.md)

## 功能描述

监听 Beacon 服务状态变化事件，仅能注册一个监听

## 参数

### function listener

Beacon 服务状态变化事件的监听函数

#### 参数

##### Object res

| 属性 | 类型 | 说明 |
| ---- | ---- | ---- |
| available  | boolean | 服务目前是否可用 |
| discovering  | boolean | 目前是否处于搜索状态 |

## 示例代码

```js
wx.onBeaconServiceChange(res => {
   console.log(res.available, res.discovering)
})
```
