# [Command](/minigame/dev/wxcloud/reference-sdk-api/database/Command).in(value: any[]): [Command](/minigame/dev/wxcloud/reference-sdk-api/database/Command)

> 支持端：[小程序](/miniprogram/dev/framework/client-lib/version.md), [云函数](/minigame/dev/wxcloud/reference/changelog-server-sdk), [Web](/minigame/dev/wxcloud/reference/changelog-web-sdk)

查询筛选操作符，表示要求值在给定的数组内。

## 参数

### value: any[]

## 返回值

### [Command](/minigame/dev/wxcloud/reference-sdk-api/database/Command)

## 示例代码

找出进度为 0 或 100 的 todo

```js
const _ = db.command
db.collection('todos').where({
  progress: _.in([0, 100])
})
.get({
  success: console.log,
  fail: console.error
})
```
