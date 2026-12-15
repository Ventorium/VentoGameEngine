# wx.removeStorageSync(string key)

> __以 [Promise 风格](/miniprogram/dev/framework/app-service/api.md#异步-API-返回-Promise) 调用__：不支持
>
> __小程序插件__：支持，需要小程序基础库版本不低于 [1.9.6](/miniprogram/dev/framework/compatibility.md)
>
> __微信 Windows 版__：支持
>
> __微信 Mac 版__：支持
>
> __微信 鸿蒙 OS 版__：支持

> 相关文档: [存储策略](/minigame/dev/guide/base-ability/storage.md)

## 功能描述

[wx.removeStorage](/minigame/dev/api/storage/wx.removeStorage) 的同步版本

## 参数

### string key

本地缓存中指定的 key

## 示例代码

```js
wx.removeStorage({
  key: 'key',
  success (res) {
    console.log(res)
  }
})
```

```js
try {
  wx.removeStorageSync('key')
} catch (e) {
  // Do something when catch error
}
```
