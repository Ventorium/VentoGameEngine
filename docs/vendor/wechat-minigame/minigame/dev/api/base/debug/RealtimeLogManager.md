# RealtimeLogManager

> 相关文档: [实时日志](/minigame/dev/guide/runtime/debug/realtimelog/index.md)

实时日志管理器实例，可以通过 [wx.getRealtimeLogManager](/minigame/dev/api/base/debug/wx.getRealtimeLogManager) 获取。

## 方法

### [RealtimeLogManager.info()](/minigame/dev/api/base/debug/RealtimeLogManager.info)

写 info 日志，暂不支持在插件使用

### [RealtimeLogManager.warn()](/minigame/dev/api/base/debug/RealtimeLogManager.warn)

写 warn 日志，暂不支持在插件使用

### [RealtimeLogManager.error()](/minigame/dev/api/base/debug/RealtimeLogManager.error)

写 error 日志，暂不支持在插件使用

### [RealtimeLogManager.setFilterMsg(string msg)](/minigame/dev/api/base/debug/RealtimeLogManager.setFilterMsg)

设置过滤关键字，暂不支持在插件使用

### [RealtimeLogManager.addFilterMsg(string msg)](/minigame/dev/api/base/debug/RealtimeLogManager.addFilterMsg)

添加过滤关键字，暂不支持在插件使用

### [RealtimeLogManager.in(Page pageInstance)](/miniprogram/dev/api/base/debug/RealtimeLogManager.in.md)

设置实时日志page参数所在的页面，暂不支持在插件使用

### [Object RealtimeLogManager.getCurrentState()](/miniprogram/dev/api/base/debug/RealtimeLogManager.getCurrentState.md)

实时日志会将一定时间间隔内缓存的日志聚合上报，如果该时间内缓存的内容超出限制，则会被丢弃。此方法可以获取当前缓存剩余空间。

> 注意：基础库内部在对日志进行上报时会补充一些结构化数据，如果遇到上报溢出的情况也会补充警告日志，所以此方法获取到的当前占用信息会比预期的大一些。

### [RealtimeTagLogManager RealtimeLogManager.tag(string tagName)](/miniprogram/dev/api/base/debug/RealtimeLogManager.tag.md)

获取给定标签的日志管理器实例，目前只支持在插件使用

## 使用说明

为帮助小程序开发者快捷地排查小程序漏洞、定位问题，我们推出了实时日志功能。从基础库2.7.1开始，开发者可通过提供的接口打印日志，日志汇聚并实时上报到小程序后台。

开发者可从小程序管理后台“WE分析->性能质量->实时日志”进入小程序端日志查询页面，或从“小程序插件->实时日志”进入插件端日志查询页面，进而查看开发者打印的日志信息。
