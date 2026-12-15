# wx.getShowSplashAdStatus(Object object)

> 基础库 3.7.8 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __以 [Promise 风格](/miniprogram/dev/framework/app-service/api.md#异步-API-返回-Promise) 调用__：不支持
>
> __小程序插件__：不支持

## 功能描述

获取封面广告组件展示状态。请通过 [wx.getSystemInfoSync()](/minigame/dev/api/base/system/wx.getSystemInfoSync) 返回对象的 SDKVersion 判断基础库版本号后再使用该 API（小游戏端要求 >= 3.7.8， 小程序端要求 >= 3.7.8）。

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
    "属性": "status",
    "类型": "string",
    "说明": "封面广告组件展示状态",
    "子项": [
      {
        "合法值": "unknown",
        "说明": "初始值，状态未知"
      },
      {
        "合法值": "pending",
        "说明": "进行展示中"
      },
      {
        "合法值": "success",
        "说明": "展示成功"
      },
      {
        "合法值": "fail",
        "说明": "展示失败"
      }
    ]
  },
  {
    "属性": "code",
    "类型": "number",
    "说明": "封面广告组件展示状态码",
    "子项": [
      {
        "合法值": "-1",
        "说明": "初始值，状态未知"
      },
      {
        "合法值": "1",
        "说明": "展示成功"
      },
      {
        "合法值": "2",
        "说明": "主动拦截过滤，不展示广告"
      },
      {
        "合法值": "3",
        "说明": "展示超时"
      }
    ]
  }
]
```

## 示例代码

```js
// 获取封面广告展示状态
wx.getShowSplashAdStatus({
  success: res => {
    console.log('getShowSplashAdStatus res', res.status, res.code)
  },
})
```
