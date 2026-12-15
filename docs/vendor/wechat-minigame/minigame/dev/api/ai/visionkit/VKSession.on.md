# VKSession.on(string eventName, function fn)

> 基础库 2.20.0 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __小程序插件__：支持，需要小程序基础库版本不低于 [2.20.0](/miniprogram/dev/framework/compatibility.md)

## 功能描述

监听会话事件。

## 参数

### string eventName

事件名称

**eventName 的合法值**

| 值 | 说明 | 最低版本 |
| -- | ---- | ---- |
| resize | 相机尺寸变化事件，回调参数为相机尺寸 |  |
| addAnchors | 增加 anchor 事件，回调参数为 [VKPlaneAnchor](/minigame/dev/api/ai/visionkit/VKPlaneAnchor)/[VKMarkerAnchor](/minigame/dev/api/ai/visionkit/VKMarkerAnchor)/[VKOSDAnchor](/minigame/dev/api/ai/visionkit/VKOSDAnchor) 列表（只有v2版本支持） 或 [VKFaceAnchor](/minigame/dev/api/ai/visionkit/VKFaceAnchor)/[VKOCRAnchor](/minigame/dev/api/ai/visionkit/VKOCRAnchor)/[VKHandAnchor](/minigame/dev/api/ai/visionkit/VKHandAnchor)/[VKBodyAnchor](/minigame/dev/api/ai/visionkit/VKBodyAnchor)列表（v1、v2都支持） | [2.22.0](/miniprogram/dev/framework/compatibility.md) |
| updateAnchors | 更新 anchor 事件，回调参数为 [VKPlaneAnchor](/minigame/dev/api/ai/visionkit/VKPlaneAnchor)/[VKMarkerAnchor](/minigame/dev/api/ai/visionkit/VKMarkerAnchor)/[VKOSDAnchor](/minigame/dev/api/ai/visionkit/VKOSDAnchor) 列表（只有v2版本支持） 或 [VKFaceAnchor](/minigame/dev/api/ai/visionkit/VKFaceAnchor)/[VKOCRAnchor](/minigame/dev/api/ai/visionkit/VKOCRAnchor)/[VKHandAnchor](/minigame/dev/api/ai/visionkit/VKHandAnchor)/[VKBodyAnchor](/minigame/dev/api/ai/visionkit/VKBodyAnchor)列表（v1、v2都支持） | [2.22.0](/miniprogram/dev/framework/compatibility.md) |
| removeAnchors | 删除 anchor 事件，回调参数为 [VKPlaneAnchor](/minigame/dev/api/ai/visionkit/VKPlaneAnchor)/[VKMarkerAnchor](/minigame/dev/api/ai/visionkit/VKMarkerAnchor)/[VKOSDAnchor](/minigame/dev/api/ai/visionkit/VKOSDAnchor) 列表（只有v2版本支持） 或 [VKFaceAnchor](/minigame/dev/api/ai/visionkit/VKFaceAnchor)/[VKOCRAnchor](/minigame/dev/api/ai/visionkit/VKOCRAnchor)/[VKHandAnchor](/minigame/dev/api/ai/visionkit/VKHandAnchor)/[VKBodyAnchor](/minigame/dev/api/ai/visionkit/VKBodyAnchor) 列表（v1、v2都支持） | [2.22.0](/miniprogram/dev/framework/compatibility.md) |

### function fn

事件监听函数
