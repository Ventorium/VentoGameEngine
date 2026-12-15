# wx.clearStorageSync()

> __以 [Promise 风格](/miniprogram/dev/framework/app-service/api.md#异步-API-返回-Promise) 调用__：不支持
>
> __小程序插件__：不支持
>
> __微信 Windows 版__：支持
>
> __微信 Mac 版__：支持
>
> __微信 鸿蒙 OS 版__：支持

> 相关文档: [存储策略](/minigame/dev/guide/base-ability/storage.md)

## 功能描述

[wx.clearStorage](/minigame/dev/api/storage/wx.clearStorage) 的同步版本

## 示例代码

```js
wx.clearStorage()
```

```js
try {
  wx.clearStorageSync()
} catch(e) {
  // Do something when catch error
}
```
