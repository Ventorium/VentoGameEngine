# wx.getScreenRecordingState(Object object)

> 基础库 2.24.0 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __以 [Promise 风格](/miniprogram/dev/framework/app-service/api.md#异步-API-返回-Promise) 调用__：不支持
>
> __小程序插件__：不支持
>
> __微信 iOS 版__：支持
>
> __微信 Android 版__：不支持

## 功能描述

查询用户是否在录屏。

## 参数

### Object object

| 属性 | 类型 | 默认值 | 必填 | 说明 |
| ---- | ---- | ------ | -------- | ---- |
| success | function |  | 否 | 接口调用成功的回调函数 |
| fail | function |  | 否 | 接口调用失败的回调函数 |
| complete | function |  | 否 | 接口调用结束的回调函数（调用成功、失败都会执行） |

#### object.success 回调函数
##### 参数

###### Object res


```json
[
  {
    "属性": "state",
    "类型": "string",
    "说明": "录屏状态",
    "子项": [
      {
        "合法值": "on",
        "说明": "开启"
      },
      {
        "合法值": "off",
        "说明": "关闭"
      }
    ]
  }
]
```

## 示例代码

```js
wx.getScreenRecordingState({
  success: function (res) {
    console.log(res.state)
  },
})
```
