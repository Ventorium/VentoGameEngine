# [Command](/minigame/dev/wxcloud/reference-sdk-api/database/Command).size(value: string): [Command](/minigame/dev/wxcloud/reference-sdk-api/database/Command)

> 支持端：[小程序 2.8.3](/miniprogram/dev/framework/client-lib/version.md), [云函数 1.2.1](/minigame/dev/wxcloud/reference/changelog-server-sdk), [Web](/minigame/dev/wxcloud/reference/changelog-web-sdk)

更新操作符，用于数组字段的查询筛选条件，要求数组长度为给定值

## 参数

### value: string

## 返回值

### [Command](/minigame/dev/wxcloud/reference-sdk-api/database/Command)

## 示例

找出 tags 数组字段长度为 2 的所有记录

```js
const _ = db.command
db.collection('todos').where({
  places: _.size(2)
})
.get({
  success: console.log,
  fail: console.error,
})
```
