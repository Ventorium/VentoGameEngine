# PageManager

> 基础库 3.6.7 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

小游戏开放页面管理器实例。

## 方法

### [Promise PageManager.load(Object object)](/minigame/dev/api/open-api/openlink/PageManager.load)

提供OPENLINK加载活动、功能信息。

### [Promise PageManager.show(Object object)](/minigame/dev/api/open-api/openlink/PageManager.show)

显示已经成功加载信息的开放页面活动、功能。如果调用前未执行 `.load({ ... })` 将自动调用1次并返回加载信息结果。

### [PageManager.on(string eventName, function callback)](/minigame/dev/api/open-api/openlink/PageManager.on)

监听来自活动、功能向开发者产生的某些事件。

### [PageManager.off(string eventName, function callback)](/minigame/dev/api/open-api/openlink/PageManager.off)

取消监听来自活动、功能向开发者产生的某些事件。

### [PageManager.destroy()](/minigame/dev/api/open-api/openlink/PageManager.destroy)

销毁开放页面实例。
