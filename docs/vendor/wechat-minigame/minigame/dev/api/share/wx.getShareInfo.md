# wx.getShareInfo(Object object)

从基础库 [2.17.3](/miniprogram/dev/framework/compatibility.md) 开始，本接口停止维护，请使用 [wx.getGroupEnterInfo](/minigame/dev/api/open-api/group/wx.getGroupEnterInfo) 代替

> 基础库 1.1.0 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __以 [Promise 风格](/miniprogram/dev/framework/app-service/api.md#异步-API-返回-Promise) 调用__：不支持
>
> __需要页面权限__：当前是插件页面时，宿主小程序不能调用该接口，反之亦然
>
> __小程序插件__：支持，需要小程序基础库版本不低于 [2.1.0](/miniprogram/dev/framework/compatibility.md)
>
>   在小程序插件中使用时，只能在当前插件的页面中调用
>
> __微信 Windows 版__：支持
>
> __微信 Mac 版__：支持
>
> __微信 鸿蒙 OS 版__：支持

## 功能描述

获取转发详细信息（主要是获取群ID）。 从群聊内的小程序消息卡片打开小程序时，调用此接口才有效。从基础库 v2.17.3 开始，推荐用 [wx.getGroupEnterInfo](/minigame/dev/api/open-api/group/wx.getGroupEnterInfo) 替代此接口。

## 参数

### Object object

| 属性 | 类型 | 默认值 | 必填 | 说明 | 最低版本 |
| ---- | ---- | ------ | -------- | ---- | -------- |
| shareTicket | string |  | 是 | shareTicket，详见[获取更多转发信息](/miniprogram/dev/framework/open-ability/share.md#获取更多转发信息) |  |
| timeout | number |  | 否 | 超时时间，单位 ms | [1.9.90](/miniprogram/dev/framework/compatibility.md) |
| success | function |  | 否 | 接口调用成功的回调函数 |  |
| fail | function |  | 否 | 接口调用失败的回调函数 |  |
| complete | function |  | 否 | 接口调用结束的回调函数（调用成功、失败都会执行） |  |

#### object.success 回调函数
##### 参数

###### Object res

| 属性 | 类型 | 说明 | 最低版本 |
| ---- | ---- | ---- | -------- |
| errMsg  | string | 错误信息 |  |
| encryptedData  | string | 包括敏感数据在内的完整转发信息的加密数据，详细见[加密数据解密算法](/minigame/dev/guide/open-ability/signature.md) |  |
| iv  | string | 加密算法的初始向量，详细见[加密数据解密算法](/minigame/dev/guide/open-ability/signature.md) |  |
| cloudID  | string | 敏感数据对应的云 ID，开通[云开发](/miniprogram/dev/wxcloudservice/wxcloud/basis/getting-started.md)的小程序才会返回，可通过云调用直接获取开放数据，详细见[云调用直接获取开放数据](/minigame/dev/guide/open-ability/signature.md#method-cloud) | [2.7.0](/miniprogram/dev/framework/compatibility.md) |

## 示例代码

敏感数据获取方式 [加密数据解密算法](/minigame/dev/guide/open-ability/signature.md#加密数据解密算法) 。
获取得到的开放数据为以下 json 结构（其中 openGId 为当前群的唯一标识）：

```json
{
 "openGId": "OPENGID"
}
```

## Tips

- 如需要展示群名称，小程序可以使用 [开放数据组件](/miniprogram/dev/component/open-data.md)
- 小游戏可以通过 [`wx.getGroupInfo`](/minigame/dev/api/open-api/data/wx.getGroupInfo) 接口获取群名称
