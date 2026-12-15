# [AggregateCommand](AggregateCommand).divide(value: [Expression](/minigame/dev/wxcloud/reference-sdk-api/database/aggregate/Expression)[]): Object

> 支持端：[小程序 2.7.4](/miniprogram/dev/framework/client-lib/version.md), [云函数 0.8.1](/minigame/dev/wxcloud/reference/changelog-server-sdk), [Web](/minigame/dev/wxcloud/reference/changelog-web-sdk)

聚合操作符。传入被除数和除数，求商。

## 参数

### value: [Expression](/minigame/dev/wxcloud/reference-sdk-api/database/aggregate/Expression)[]

[<被除数表达式>, <除数表达式>]

## 返回值

### Object

## API 说明

语法如下：

```
db.command.aggregate.divide([, ])
```

表达式可以是任意解析为数字的表达式。

## 示例代码

假设集合 `railroads` 有如下记录：

```
{ _id: 1, meters: 5300 }
{ _id: 2, meters: 64000 }
{ _id: 3, meters: 130 }
```

可以用如下方式取各个数字转换为千米之后的值：

```js
const $ = db.command.aggregate
db.collection('railroads').aggregate()
  .project({
    km: $.divide(['$meters', 1000])
  })
  .end()
```

返回结果如下：

```
{ _id: 1, km: 5.3 }
{ _id: 2, km: 64 }
{ _id: 3, km: 0.13 }
```
