# [Aggregate](Aggregate).skip(value: number): [Aggregate](Aggregate)

> 支持端：[小程序 2.7.4](/miniprogram/dev/framework/client-lib/version.md), [云函数 0.8.1](/minigame/dev/wxcloud/reference/changelog-server-sdk), [Web](/minigame/dev/wxcloud/reference/changelog-web-sdk)

聚合阶段。指定一个正整数，跳过对应数量的文档，输出剩下的文档。

## 参数

### value: number

## 返回值

### [Aggregate](Aggregate)

## 示例

```javascript
db.collection('users')
  .aggregate()
  .skip(5)
  .end()
```

这段代码会跳过查找到的**前 5 个**文档，并且把剩余的文档输出。
