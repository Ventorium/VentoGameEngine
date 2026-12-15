# wx.requestSubscribeMessage(Object object)

> 基础库 2.4.4 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __以 [Promise 风格](/miniprogram/dev/framework/app-service/api.md#异步-API-返回-Promise) 调用__：支持
>
> __小程序插件__：支持，需要小程序基础库版本不低于 [3.4.1](/miniprogram/dev/framework/compatibility.md)
>
> __微信 Windows 版__：支持
>
> __微信 Mac 版__：支持
>
> __微信 鸿蒙 OS 版__：支持
>
> __限制__：仅在点击行为时调用

> 相关文档: [小程序订阅消息](/minigame/dev/guide/open-ability/subscribe-message.md)

## 功能描述

调起客户端小程序订阅消息界面，返回用户订阅消息的操作结果。当用户勾选了订阅面板中的“总是保持以上选择，不再询问”时，模板消息会被添加到用户的小程序设置页，通过 [wx.getSetting](/minigame/dev/api/open-api/setting/wx.getSetting) 接口可获取用户对相关模板消息的订阅状态。

## 注意事项
 - 一次性模板 id 和永久模板 id 不可同时使用。
 - 低版本基础库2.4.4~2.8.3 已支持订阅消息接口调用，仅支持传入一个一次性 tmplId / 永久 tmplId。
 - [2.8.2](/miniprogram/dev/framework/compatibility.md) 版本开始，用户发生点击行为或者发起支付回调后，才可以调起订阅消息界面。
 - [2.10.0](/miniprogram/dev/framework/compatibility.md) 版本开始，开发版和体验版小程序将禁止使用模板消息 formId。
 - 一次授权调用里，每个tmplId对应的模板标题不能存在相同的，若出现相同的，只保留一个。
 - [2.10.0](/miniprogram/dev/framework/compatibility.md) 版本开始，支持订阅语音消息提醒，[详情](/minigame/dev/guide/open-ability/subscribe-message.md)

## 参数

### Object object

| 属性 | 类型 | 默认值 | 必填 | 说明 |
| ---- | ---- | ------ | -------- | ---- |
| tmplIds | Array |  | 是 | 需要订阅的消息模板的id的集合，一次调用最多可订阅5条消息（注意：iOS客户端7.0.6版本、Android客户端7.0.7版本之后的一次性订阅/长期订阅才支持多个模板消息，iOS客户端7.0.5版本、Android客户端7.0.6版本之前的一次订阅只支持一个模板消息）消息模板id在[微信公众平台(mp.weixin.qq.com)-功能-订阅消息]中配置。每个tmplId对应的模板标题需要不相同，否则会被过滤。 |
| success | function |  | 否 | 接口调用成功的回调函数 |
| fail | function |  | 否 | 接口调用失败的回调函数 |
| complete | function |  | 否 | 接口调用结束的回调函数（调用成功、失败都会执行） |

#### object.success 回调函数
##### 参数

###### Object res

| 属性 | 类型 | 说明 |
| ---- | ---- | ---- |
| errMsg  | String | 接口调用成功时errMsg值为'requestSubscribeMessage:ok' |
| &lbrack;TEMPLATE_ID: string&rbrack;  | String | [TEMPLATE_ID]是动态的键，即模板id，值包括'accept'、'reject'、'ban'、'filter'。'accept'表示用户同意订阅该条id对应的模板消息，'reject'表示用户拒绝订阅该条id对应的模板消息，'ban'表示已被后台封禁，'filter'表示该模板因为模板标题同名被后台过滤。例如 { errMsg: "requestSubscribeMessage:ok", zun-LzcQyW-edafCVvzPkK4de2Rllr1fFpw2A_x0oXE: "accept"} 表示用户同意订阅zun-LzcQyW-edafCVvzPkK4de2Rllr1fFpw2A_x0oXE这条消息 |

#### object.fail 回调函数
##### 参数

###### Object res

| 属性 | 类型 | 说明 |
| ---- | ---- | ---- |
| errMsg  | String | 接口调用失败错误信息 |
| errCode  | Number | 接口调用失败错误码 |

## 错误码

| errCode | errMsg                                                 | 说明                                                           |
| ------- | ------------------------------------------------------ | -------------------------------------------------------------- |
| 10001   | TmplIds can't be empty                                 | 参数传空了                                                     |
| 10002   | Request list fail                                       | 网络问题，请求消息列表失败                                     |
| 10003   | Request subscribe fail                                 | 网络问题，订阅请求发送失败                                     |
| 10004   | Invalid template id                                    | 参数类型错误                                                   |
| 10005   | Cannot show subscribe message UI                       | 无法展示 UI，一般是小程序这个时候退后台了导致的                |
| 20001   | No template data return, verify the template id exist  | 没有模板数据，一般是模板 ID 不存在 或者和模板类型不对应 导致的 |
| 20002   | Templates type must be same                            | 模板消息类型 既有一次性的又有永久的                            |
| 20003   | Templates count out of max bounds                      | 模板消息数量超过上限                                           |
| 20004   | The main switch is switched off                        | 用户关闭了主开关，无法进行订阅                                 |
| 20005   | This mini program was banned from subscribing messages | 小程序被禁封                                                   |
| 20013   | Reject DeviceMsg Template                              | 不允许通过该接口订阅设备消息                                      |

## 订阅状态值

| 值              | 含义                   | 说明                                                                               |
| --------------- | ---------------------- | ---------------------------------------------------------------------------------- |
| accept          | 用户同意订阅           | 用户勾选并确认订阅，且未开启强提醒（或语音提醒）。一次性订阅模板勾选确认后返回该值 |
| reject          | 用户拒绝订阅           | 用户取消勾选、点击取消或“拒绝，不再询问”，或在消息设置页关闭该模板                 |
| ban             | 模板已被封禁           | 模板被平台封禁，用户无法订阅，也不会收到该模板消息                                 |
| filter          | 模板被过滤             | 模板内容不合规被过滤，不会下发订阅消息                                             |
| acceptWithAudio | 同意订阅并开启语音提醒 | 仅语音提醒模板会出现，表示用户选择了“接收并语音提醒”                               |
| acceptWithAlert | 同意订阅并开启强提醒   | 仅强提醒模板会出现，表示用户选择了“接收并强提醒”                                   |

`accept`、`acceptWithAudio`、`acceptWithAlert` 均表示订阅成功，开发者均可正常下发对应模板消息；`reject`、`ban`、`filter` 表示订阅失败。
*强提醒模板**：部分订阅消息模板为强提醒模板（是否支持强提醒由平台侧模板配置决定，订阅弹窗中会展示强提醒开关），用户在订阅时自行决定是否开启强提醒，开启时返回 `acceptWithAlert`，未开启时返回 `accept`。其中 `acceptWithAlert` 用于长期订阅模板；一次性订阅模板的强提醒能力通过订阅时下发的 SubscribeMsgCode 实现，订阅状态字符串固定返回 `accept`。

## 示例代码

```js
wx.requestSubscribeMessage({
  tmplIds: [''],
  success (res) { }
})
```
