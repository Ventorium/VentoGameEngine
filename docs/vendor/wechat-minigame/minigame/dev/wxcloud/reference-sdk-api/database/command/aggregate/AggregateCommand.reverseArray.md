# [AggregateCommand](AggregateCommand).reverseArray(value: [Expression](/minigame/dev/wxcloud/reference-sdk-api/database/aggregate/Expression)<any[]>): Object

> 支持端：[小程序 2.7.4](/miniprogram/dev/framework/client-lib/version.md), [云函数 0.8.1](/minigame/dev/wxcloud/reference/changelog-server-sdk), [Web](/minigame/dev/wxcloud/reference/changelog-web-sdk)

聚合操作符。返回给定数组的倒序形式。

## 参数

### value: [Expression](/minigame/dev/wxcloud/reference-sdk-api/database/aggregate/Expression)<any[]>

## 返回值

### Object

## API 说明

语法如下：

```
db.command.aggregate.reverseArray()
```

参数可以是任意解析为数组表达式。

## 示例代码

假设集合 `stats` 有如下记录：

```json
{
  "_id": 1,
  "sales": [ 1, 2, 3, 4, 5 ]
}
```

取 `sales` 倒序：

```js
const $ = db.command.aggregate
db.collection('stats').aggregate()
  .project({
    reversed: $.reverseArray('$sales'),
  })
  .end()
```

返回结果如下：

```json
{ "_id": 1, "reversed": [5, 4, 3, 2, 1] }
```
