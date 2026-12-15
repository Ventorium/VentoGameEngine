# wx.removeStorage(Object object)

> __以 [Promise 风格](/miniprogram/dev/framework/app-service/api.md#异步-API-返回-Promise) 调用__：支持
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

从本地缓存中移除指定 key。

## 参数

### Object object

| 属性 | 类型 | 默认值 | 必填 | 说明 |
| ---- | ---- | ------ | -------- | ---- |
| key | string |  | 是 | 本地缓存中指定的 key |
| success | function |  | 否 | 接口调用成功的回调函数 |
| fail | function |  | 否 | 接口调用失败的回调函数 |
| complete | function |  | 否 | 接口调用结束的回调函数（调用成功、失败都会执行） |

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
