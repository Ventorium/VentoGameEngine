# wx.onShareMessageToFriend(function listener)

> 基础库 2.9.4 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __微信 Windows 版__：支持
>
> __微信 Mac 版__：支持

## 功能描述

监听主域接收`wx.shareMessageToFriend`接口的成功失败通知事件

## 参数

### function listener

主域接收`wx.shareMessageToFriend`接口的成功失败通知事件的监听函数

#### 参数

##### Object res

| 属性 | 类型 | 说明 |
| ---- | ---- | ---- |
| success  | boolean | 是否成功 |
| errMsg  | string | 错误信息 |
