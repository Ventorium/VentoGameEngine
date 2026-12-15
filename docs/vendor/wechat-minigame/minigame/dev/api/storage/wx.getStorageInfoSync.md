# Object wx.getStorageInfoSync()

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

[wx.getStorageInfo](/minigame/dev/api/storage/wx.getStorageInfo) 的同步版本

## 返回值

### Object object

| 属性 | 类型 | 说明 |
| ---- | ---- | ---- |
| keys  | Array.<string> | 当前 storage 中所有的 key |
| currentSize  | number | 当前占用的空间大小, 单位 KB |
| limitSize  | number | 限制的空间大小，单位 KB |

## 示例代码

```js
wx.getStorageInfo({
  success (res) {
    console.log(res.keys)
    console.log(res.currentSize)
    console.log(res.limitSize)
  }
})
```

```js
try {
  const res = wx.getStorageInfoSync()
  console.log(res.keys)
  console.log(res.currentSize)
  console.log(res.limitSize)
} catch (e) {
  // Do something when catch error
}
```
