# [Command](/minigame/dev/wxcloud/reference-sdk-api/database/Command).lte(value: any): [Command](/minigame/dev/wxcloud/reference-sdk-api/database/Command)

> 支持端：[小程序](/miniprogram/dev/framework/client-lib/version.md), [云函数](/minigame/dev/wxcloud/reference/changelog-server-sdk), [Web](/minigame/dev/wxcloud/reference/changelog-web-sdk)

查询筛选操作符，表示需小于或等于指定值。可以传入 `Date` 对象用于进行日期比较。

## 参数

### value: any

## 返回值

### [Command](/minigame/dev/wxcloud/reference-sdk-api/database/Command)

## 示例代码

找出进度小于或等于 50 的 todo

```js
const _ = db.command
db.collection('todos').where({
  progress: _.lte(50)
})
.get({
  success: console.log,
  fail: console.error
})
```
