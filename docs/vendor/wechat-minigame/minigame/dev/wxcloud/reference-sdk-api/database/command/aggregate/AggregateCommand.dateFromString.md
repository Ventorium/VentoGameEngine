# [AggregateCommand](AggregateCommand).dateFromString(value: any): Object

> 支持端：[小程序 2.7.4](/miniprogram/dev/framework/client-lib/version.md), [云函数 0.8.1](/minigame/dev/wxcloud/reference/changelog-server-sdk), [Web](/minigame/dev/wxcloud/reference/changelog-web-sdk)

聚合操作符。将一个日期/时间字符串转换为日期对象

## 参数

### value: any

## 返回值

### Object

## API 说明

语法如下：

```
db.command.aggregate.dateFromString({
    dateString: ,
    timezone: 
})
```

## 示例代码

```javascript
const $ = db.command.aggregate
db
  .collection('dates')
  .aggregate()
  .project({
    _id: 0,
    date: $.dateFromString({
        dateString: "2019-05-14T09:38:51.686Z"
    })
  })
  .end()
```

输出如下：
```json
{
    "date": ISODate("2019-05-14T09:38:51.686Z")
}
```
