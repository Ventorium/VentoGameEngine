# [Command](/minigame/dev/wxcloud/reference-sdk-api/database/Command).nin(value: any[]): [Command](/minigame/dev/wxcloud/reference-sdk-api/database/Command)

> 支持端：[小程序](/miniprogram/dev/framework/client-lib/version.md), [云函数](/minigame/dev/wxcloud/reference/changelog-server-sdk), [Web](/minigame/dev/wxcloud/reference/changelog-web-sdk)

查询筛选操作符，表示要求值不在给定的数组内。

## 参数

### value: any[]

## 返回值

### [Command](/minigame/dev/wxcloud/reference-sdk-api/database/Command)

## 示例代码

找出进度不是 0 或 100 的 todo

```js
const _ = db.command
db.collection('todos').where({
  progress: _.nin([0, 100])
})
.get({
  success: console.log,
  fail: console.error
})
```
