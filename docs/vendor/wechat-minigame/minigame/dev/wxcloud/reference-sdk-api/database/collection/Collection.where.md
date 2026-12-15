# [Collection](/minigame/dev/wxcloud/reference-sdk-api/database/Collection).where(condition: Object): [Collection](/minigame/dev/wxcloud/reference-sdk-api/database/Collection)

> 支持端：[小程序](/miniprogram/dev/framework/client-lib/version.md), [云函数](/minigame/dev/wxcloud/reference/changelog-server-sdk), [Web](/minigame/dev/wxcloud/reference/changelog-web-sdk)

指定查询条件，返回带新查询条件的新的集合引用

## 参数

### condition: Object

查询条件

## 返回值

### [Collection](/minigame/dev/wxcloud/reference-sdk-api/database/Collection)

## 示例代码

```js
const _ = db.command
const result = await db.collection('todos').where({
  price: _.lt(100)
}).get()
```
