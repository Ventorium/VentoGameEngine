# Array.<Object> VKSession.getAllOSDMarker()

> 基础库 2.24.5 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __小程序插件__：支持，需要小程序基础库版本不低于 [2.24.5](/miniprogram/dev/framework/compatibility.md)

## 功能描述

获取所有 OSD marker，要求调 [wx.createVKSession](/minigame/dev/api/ai/visionkit/wx.createVKSession) 时传入的 track.OSD 为 true

## 返回值

### Array.<Object>

OSD marker 列表

| 属性 | 类型 | 说明 |
| ---- | ---- | ---- |
| markerId  | number | marker id |
| path  | string | 图片路径 |
