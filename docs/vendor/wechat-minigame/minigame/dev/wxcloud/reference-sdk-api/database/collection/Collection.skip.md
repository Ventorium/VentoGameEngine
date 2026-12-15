# [Collection](/minigame/dev/wxcloud/reference-sdk-api/database/Collection).skip(offset: number): [Collection](/minigame/dev/wxcloud/reference-sdk-api/database/Collection)

> 支持端：[小程序](/miniprogram/dev/framework/client-lib/version.md), [云函数](/minigame/dev/wxcloud/reference/changelog-server-sdk), [Web](/minigame/dev/wxcloud/reference/changelog-web-sdk)

指定查询返回结果时从指定序列后的结果开始返回，常用于分页

## 参数

### offset: number

## 返回值

### [Collection](/minigame/dev/wxcloud/reference-sdk-api/database/Collection)

## 示例代码

```js
db.collection('todos').skip(10)
  .get()
  .then(console.log)
  .catch(console.error)
```
