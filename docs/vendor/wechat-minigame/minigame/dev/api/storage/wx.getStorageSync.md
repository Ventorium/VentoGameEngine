# any wx.getStorageSync(string key)

> __小程序插件__：支持，需要小程序基础库版本不低于 [1.9.6](/miniprogram/dev/framework/compatibility.md)
>
> __微信 Windows 版__：支持
>
> __微信 Mac 版__：支持
>
> __微信 鸿蒙 OS 版__：支持

> 相关文档: [存储策略](/minigame/dev/guide/base-ability/storage.md)

## 功能描述

从本地缓存中同步获取指定 key 的内容。

## 参数

### string key

本地缓存中指定的 key

## 返回值

### any

key对应的内容

## 注意

storage 应只用来进行数据的持久化存储，不应用于运行时的数据传递或全局状态管理。启动过程中过多的同步读写存储，会显著影响启动耗时。

## 示例代码

```js
try {
  var value = wx.getStorageSync('key')
  if (value) {
    // Do something with return value
  }
} catch (e) {
  // Do something when catch error
}
```
