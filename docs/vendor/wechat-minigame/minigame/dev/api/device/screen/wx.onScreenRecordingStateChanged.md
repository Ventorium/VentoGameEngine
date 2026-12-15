# wx.onScreenRecordingStateChanged(function listener)

> 基础库 2.24.0 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __小程序插件__：不支持
>
> __微信 iOS 版__：支持
>
> __微信 Android 版__：不支持

## 功能描述

监听用户录屏事件。

## 参数

### function listener

用户录屏事件的监听函数

#### 参数

##### Object res


```json
[
  {
    "属性": "state",
    "类型": "string",
    "说明": "录屏状态",
    "子项": [
      {
        "合法值": "start",
        "说明": "开始录屏"
      },
      {
        "合法值": "stop",
        "说明": "结束录屏"
      }
    ]
  }
]
```

## 示例代码

```javascript

// 监听用户录屏事件
const handler = function (res) {
  console.log(res.state)
}
wx.onScreenRecordingStateChanged(handler)

// 取消监听用户录屏事件
wx.offScreenRecordingStateChanged(handler)

```
