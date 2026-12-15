# [AggregateCommand](AggregateCommand).dayOfMonth(value: [Expression](/minigame/dev/wxcloud/reference-sdk-api/database/aggregate/Expression)<string>): Object

> 支持端：[小程序 2.7.4](/miniprogram/dev/framework/client-lib/version.md), [云函数 0.8.1](/minigame/dev/wxcloud/reference/changelog-server-sdk), [Web](/minigame/dev/wxcloud/reference/changelog-web-sdk)

聚合操作符。返回日期字段对应的天数（一个月中的哪一天），是一个介于 1 至 31 之间的数字。

## 参数

### value: [Expression](/minigame/dev/wxcloud/reference-sdk-api/database/aggregate/Expression)<string>

日期字段

## 返回值

### Object

## API 说明

语法如下：

```
db.command.aggregate.dayOfMonth()
```

## 示例代码

假设集合 `dates` 有以下文档：

```json
{
    "_id": 1,
    "date": ISODate("2019-05-14T09:38:51.686Z")
}
```

我们使用 `dayOfMonth()` 对 `date` 字段进行投影，获取对应的日期：

```javascript
const $ = db.command.aggregate
db
  .collection('dates')
  .aggregate()
  .project({
    _id: 0,
    dayOfMonth: $.dayOfMonth('$date')
  })
  .end()
```

输出如下：
```json
{
    "dayOfMonth": 14
}
```
