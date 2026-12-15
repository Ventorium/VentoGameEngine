# wx.getBackgroundFetchToken(Object object)

> 基础库 2.8.0 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __以 [Promise 风格](/miniprogram/dev/framework/app-service/api.md#异步-API-返回-Promise) 调用__：支持
>
> __小程序插件__：不支持
>
> __微信 鸿蒙 OS 版__：支持

> 相关文档: [周期性更新](/minigame/dev/guide/base-ability/background-fetch.md)、[数据预拉取](/minigame/dev/guide/base-ability/pre-fetch.md)

## 功能描述

获取设置过的自定义登录态。若无，则返回 fail。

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

| 属性 | 类型 | 说明 |
| ---- | ---- | ---- |
| token  | String | 自定义的登录态 |
| errMsg  | String | 接口调用结果 |
