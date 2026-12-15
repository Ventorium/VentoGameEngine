# wx.getFriendSendGiftStatus(Object object)

> 基础库 3.11.2 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __以 [Promise 风格](/miniprogram/dev/framework/app-service/api.md#异步-API-返回-Promise) 调用__：不支持
>
> __微信 鸿蒙 OS 版__：支持

## 功能描述

指定一批 openid 查询好友送礼状态，该接口只在开放数据域下可用。

## 参数

### Object object

| 属性 | 类型 | 默认值 | 必填 | 说明 |
| ---- | ---- | ------ | -------- | ---- |
| giftId | string |  | 是 | 礼包 id |
| openidList | Array.<string> |  | 是 | 要查询的 openid 列表 |
| success | function |  | 否 | 接口调用成功的回调函数 |
| fail | function |  | 否 | 接口调用失败的回调函数 |
| complete | function |  | 否 | 接口调用结束的回调函数（调用成功、失败都会执行） |

#### object.success 回调函数
##### 参数

###### Object res

| 属性 | 类型 | 说明 |
| ---- | ---- | ---- |
| data  | Array.<[FriendSendGiftStatus](/minigame/dev/api/open-api/data/FriendSendGiftStatus)> | 好友送礼状态信息列表 |
