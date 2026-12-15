# Object wx.getExtConfigSync()

> 基础库 1.1.0 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __小程序插件__：不支持
>
> __微信 Windows 版__：支持
>
> __微信 Mac 版__：支持

## 功能描述

[wx.getExtConfig](/minigame/dev/api/ext/wx.getExtConfig) 的同步版本。

## 返回值

### Object

第三方平台自定义的数据

## Tips

1. 本接口暂时无法通过 [wx.canIUse](/miniprogram/dev/api/base/wx.canIUse.md) 判断是否兼容，开发者需要自行判断 [wx.getExtConfigSync](/minigame/dev/api/ext/wx.getExtConfigSync) 是否存在来兼容

```js
let extConfig = wx.getExtConfigSync? wx.getExtConfigSync(): {}
console.log(extConfig)
```
