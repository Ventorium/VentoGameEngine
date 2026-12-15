# [Command](/minigame/dev/wxcloud/reference-sdk-api/database/Command).min(value: any): [Command](/minigame/dev/wxcloud/reference-sdk-api/database/Command)

> 支持端：[小程序 2.8.3](/miniprogram/dev/framework/client-lib/version.md), [云函数 1.2.1](/minigame/dev/wxcloud/reference/changelog-server-sdk), [Web](/minigame/dev/wxcloud/reference/changelog-web-sdk)

更新操作符，给定一个值，只有该值小于字段当前值才进行更新。

## 参数

### value: any

## 返回值

### [Command](/minigame/dev/wxcloud/reference-sdk-api/database/Command)

## 示例代码

如果字段 progress > 50，则更新到 50

```js
const _ = db.command
db.collection('todos').doc('doc-id').update({
  data: {
    progress: _.min(50)
  }
})
```
