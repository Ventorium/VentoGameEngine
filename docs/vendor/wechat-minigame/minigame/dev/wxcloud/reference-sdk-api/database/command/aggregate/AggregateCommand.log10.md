# [AggregateCommand](AggregateCommand).log10(value: [Expression](/minigame/dev/wxcloud/reference-sdk-api/database/aggregate/Expression)<number>): Object

> 支持端：[小程序 2.7.4](/miniprogram/dev/framework/client-lib/version.md), [云函数 0.8.1](/minigame/dev/wxcloud/reference/changelog-server-sdk), [Web](/minigame/dev/wxcloud/reference/changelog-web-sdk)

聚合操作符。计算给定数字在对数底为 10 下的 log 值。

## 参数

### value: [Expression](/minigame/dev/wxcloud/reference-sdk-api/database/aggregate/Expression)<number>

number

## 返回值

### Object

## API 说明

语法如下：

```
db.command.aggregate.log()
```

`<number>` 可以是任意解析为非负数字的表达式。

`log10` 等同于 `log` 方法的第二个参数固定为 10。

## 示例代码

## db.command.aggregate.log10

聚合操作符。计算给定数字在对数底为 10 下的 log 值。

语法如下：

```
db.command.aggregate.log()
```

`<number>` 可以是任意解析为非负数字的表达式。

`log10` 等同于 `log` 方法的第二个参数固定为 10。
