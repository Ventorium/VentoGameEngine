# [Command](/minigame/dev/wxcloud/reference-sdk-api/database/Command).inc(value: number): [Command](/minigame/dev/wxcloud/reference-sdk-api/database/Command)

> 支持端：[小程序](/miniprogram/dev/framework/client-lib/version.md), [云函数](/minigame/dev/wxcloud/reference/changelog-server-sdk), [Web](/minigame/dev/wxcloud/reference/changelog-web-sdk)

更新操作符，原子操作，用于指示字段自增

## 参数

### value: number

自增量，可正可负

## 返回值

### [Command](/minigame/dev/wxcloud/reference-sdk-api/database/Command)

## 原子自增

多个用户同时写，对数据库来说都是将字段自增，不会有后来者覆写前者的情况

## 示例代码

将一个 todo 的进度自增 10：

```js
const _ = db.command
db.collection('todos').doc('todo-id').update({
  data: {
    progress: _.inc(10)
  }
})
```
