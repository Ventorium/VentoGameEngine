# wx.openPhotoTopicView(Object object)

> 基础库 3.17.0 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __以 [Promise 风格](/miniprogram/dev/framework/app-service/api.md#异步-API-返回-Promise) 调用__：不支持
>
> __小程序插件__：不支持

## 功能描述

打开微信官方贴图话题发布页。

## 参数

### Object object

| 属性 | 类型 | 默认值 | 必填 | 说明 |
| ---- | ---- | ------ | -------- | ---- |
| queryString | string |  | 否 | 附加的查询字符串，必须是 key1=val1&key2=val2 的格式。 |
| extraData | Object |  | 否 | 传递给贴图话题发布页参数，halfscreen表示是否以半屏打开。 |
| success | function |  | 否 | 接口调用成功的回调函数 |
| fail | function |  | 否 | 接口调用失败的回调函数 |
| complete | function |  | 否 | 接口调用结束的回调函数（调用成功、失败都会执行） |

#### object.success 回调函数
##### 参数

###### Object res

| 属性 | 类型 | 说明 |
| ---- | ---- | ---- |
| extraData  | Object | 贴图话题发布页返回的业务数据（结构由微信官方业务约定） |

#### object.fail 回调函数
##### 参数

###### Object err

| 属性 | 类型 | 说明 |
| ---- | ---- | ---- |
| errMsg  | string | 错误信息 |

## 示例代码

```js
wx.openPhotoTopicView({
  queryString: 'topic=xxx', // 话题名称
  extraData: {
    // 由目标业务约定的字段
    halfscreen: true,
  },
  success(res) {
    console.log(res)
  },
  fail(err) {
    console.error(err)
  },
})
```
