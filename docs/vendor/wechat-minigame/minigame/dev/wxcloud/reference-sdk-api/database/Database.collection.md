# [Database](Database).collection(name: string): [Collection](Collection)

> 支持端：[小程序](/miniprogram/dev/framework/client-lib/version.md), [云函数](/minigame/dev/wxcloud/reference/changelog-server-sdk), [Web](/minigame/dev/wxcloud/reference/changelog-web-sdk)

获取集合的引用。方法接受一个 name 参数，指定需引用的集合名称。

## 参数

### name: string

集合名称

## 返回值

### [Collection](Collection)

## 示例代码：小程序端

```js
const db = wx.cloud.database()
const todosCollection = db.collection('todos')
```

## 示例代码：云函数端

```js
const cloud = require('wx-server-sdk')
cloud.init({
  env: cloud.DYNAMIC_CURRENT_ENV
})
const db = cloud.database()
const todosCollection = db.collection('todos')
```
