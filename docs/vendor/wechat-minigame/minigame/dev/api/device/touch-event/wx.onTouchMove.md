# wx.onTouchMove(function listener)

> __微信 鸿蒙 OS 版__：支持

## 功能描述

监听触点移动事件

## 参数

### function listener

触点移动事件的监听函数

#### 参数

##### Object res

| 属性 | 类型 | 说明 |
| ---- | ---- | ---- |
| touches  | Array.<[Touch](/minigame/dev/api/device/touch-event/Touch)> | 当前所有触摸点的列表 |
| changedTouches  | Array.<[Touch](/minigame/dev/api/device/touch-event/Touch)> | 触发此次事件的触摸点列表 |
| timeStamp  | number | 事件触发时的时间戳 |

## 注意

- 在 Windows/Mac 设备上，将会由鼠标事件转义而成。
- 在 Windows/Mac 设备上并处于鼠标锁定状态时，touchMove 事件将会随着鼠标滑动持续触发。
