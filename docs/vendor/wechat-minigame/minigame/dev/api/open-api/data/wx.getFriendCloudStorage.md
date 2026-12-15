# wx.getFriendCloudStorage(Object object)

> 基础库 1.9.92 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __以 [Promise 风格](/miniprogram/dev/framework/app-service/api.md#异步-API-返回-Promise) 调用__：不支持
>
> __[用户授权](/minigame/dev/guide/base-ability/authorize.md)__：需要 scope.WxFriendInteraction
>
> __微信 鸿蒙 OS 版__：支持

## 功能描述

拉取当前用户所有同玩好友的托管数据。该接口需要用户授权，且只在开放数据域下可用。需要注意，添加新微信好友后的2小时内，getFriendCloudStorage 可能获取不到该新好友的数据。

## 参数

### Object object

| 属性 | 类型 | 默认值 | 必填 | 说明 |
| ---- | ---- | ------ | -------- | ---- |
| keyList | Array.<string> |  | 是 | 要拉取的 key 列表 |
| success | function |  | 否 | 接口调用成功的回调函数 |
| fail | function |  | 否 | 接口调用失败的回调函数 |
| complete | function |  | 否 | 接口调用结束的回调函数（调用成功、失败都会执行） |

#### object.success 回调函数
##### 参数

###### Object res

| 属性 | 类型 | 说明 |
| ---- | ---- | ---- |
| data  | Array.<[UserGameData](/minigame/dev/api/open-api/data/UserGameData)> | 同玩好友的托管数据 |
