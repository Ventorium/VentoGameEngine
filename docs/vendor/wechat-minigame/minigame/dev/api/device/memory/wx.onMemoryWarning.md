# wx.onMemoryWarning(function listener)

> 基础库 2.0.2 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __小程序插件__：不支持

> 相关文档: [内存优化](/miniprogram/dev/framework/performance/tips/runtime_memory.md)

## 功能描述

监听内存不足告警事件。

当 iOS/Android 向小程序进程发出内存警告时，触发该事件。触发该事件不意味小程序被杀，大部分情况下仅仅是告警，开发者可在收到通知后回收一些不必要资源避免进一步加剧内存紧张。

## 参数

### function listener

内存不足告警事件的监听函数

#### 参数

##### Object res


```json
[
  {
    "属性": "level",
    "类型": "number",
    "说明": "内存告警等级，只有 Android 才有，对应系统宏定义",
    "子项": [
      {
        "合法值": "5",
        "说明": "TRIM_MEMORY_RUNNING_MODERATE"
      },
      {
        "合法值": "10",
        "说明": "TRIM_MEMORY_RUNNING_LOW"
      },
      {
        "合法值": "15",
        "说明": "TRIM_MEMORY_RUNNING_CRITICAL"
      }
    ]
  }
]
```

## 示例代码

```js
wx.onMemoryWarning(function () {
  console.log('onMemoryWarningReceive')
})
```
