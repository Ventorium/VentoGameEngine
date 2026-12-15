# wx.onGamepadDisconnected(function listener)

> 基础库 3.6.4 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

## 功能描述

监听用户断开游戏手柄的事件。

## 参数

### function listener

用户断开游戏手柄的事件的监听函数

#### 参数

##### Object res

| 属性 | 类型 | 说明 |
| ---- | ---- | ---- |
| gamepad  | string | 本次断开的 Gamepad 实例。 |

## 示例代码

```javascript

  wx.onGamepadDisconnected(() => {
    console.log('gamepad disconnected.', e.gamepad)
  })

  wx.offGamepadDisconnected()

```
