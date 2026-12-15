# wx.onFoldStateChange(function listener)

> 基础库 3.18.0 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __小程序插件__：不支持
>
> __微信 iOS 版__：支持
>
> __微信 Android 版__：支持
>
> __微信 鸿蒙 OS 版__：支持

## 功能描述

监听手机折叠状态变化事件。

## 参数

### function listener

手机折叠状态变化事件的监听函数

#### 参数

##### Object res


```json
[
  {
    "属性": "foldState",
    "类型": "string",
    "说明": "手机当前折叠状态",
    "子项": [
      {
        "合法值": "folded",
        "说明": "折叠状态"
      },
      {
        "合法值": "unfolded",
        "说明": "展开状态"
      },
      {
        "合法值": "partiallyFolded",
        "说明": "半折叠状态"
      },
      {
        "合法值": "unknown",
        "说明": "未知状态"
      }
    ]
  }
]
```

## 示例代码

```js
const handler = function (res) {
  console.log(res.foldState)
}

wx.onFoldStateChange(handler)
wx.offFoldStateChange(handler)
```
