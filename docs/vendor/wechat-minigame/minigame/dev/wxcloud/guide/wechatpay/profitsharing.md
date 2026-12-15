# 微信支付分账能力

云开发原生支持微信支付服务商分账能力。你无需关心证书、签名和微信支付服务器端文档，使用简单，代码较少，只需调用相应的函数即可。云开发基于微信私有协议实现，官方通过服务商提供支付接口对接支持，不依赖第三方模块，免去证书、支付情况等敏感信息泄露的风险。同时，云开发支持云函数接收微信支付进行支付和退款的回调，安全高效。

云开发支付分账能力具备以下优势：

1. 安全：微信私有协议，无证书等信息泄露风险
2. 免签名：所有接口免签名，可直接获取小程序 `wx.requestPayment` 所需参数
3. 接收回调：云函数支持接收异步支付结果回调

在云开发微信支付分账模式下，云开发官方本身是一个服务商，不参与分账，只提供分账接口能力。接入的商户都作为子商户，具体分账由你调用接口决定。

**前置条件**

申请分账能力前，你需要先开通微信支付，并在云开发控制台绑定商户号：

1）开通微信支付，且小程序已绑定商户号，详情可参考[接入指引](https://pay.weixin.qq.com/static/applyment_guide/applyment_detail_miniapp.shtml)。

2）在云开发控制台 - 设置 - 全局设置中开通微信支付能力。

3）添加商户号后完成账号绑定。商户号的超级管理员需要在「微信支付商家助手」小程序上，确认授权给 `1800008281 小程序云开发` 这个服务商账号。

4）前往微信支付商户平台 - 我的授权产品，完成 JSAPI 和 API 退款权限授权。

完成上述配置后，即可申请分账能力。

注意：根据[交易类小程序运营规范](/miniprogram/product/jiaoyilei/yunyingguifan.md)，对于小程序内提供珠宝玉石、3C 数码、盲盒、服饰内衣、海淘、美妆、酒类、家用电器、玩具、箱包皮具、鞋靴、运动户外等商品在线销售及配送服务时，不可使用云调用支付能力，请使用[工作流接入微信支付](workflow)。

**申请接入**

微信支付分账能力需要通过填写以下资料申请接入：

[分账申请收集表](https://doc.weixin.qq.com/forms/AJEAIQdfAAoAQcA2gYMAN43cGj4SR7ROf)（7 个工作日完成审核）

平台仅用于接入评估与需求分析，会保障以上信息安全。评估通过后，申请的商户号会收到授权邀请通知，确认通过后即可调用以下接口进行分账。

### 接口列表

* [请求单次分账](/minigame/dev/wxcloud/reference-sdk-api/open/pay/CloudPay.profitSharing)
* [请求多次分账](/minigame/dev/wxcloud/reference-sdk-api/open/pay/CloudPay.multiProfitSharing)
* [查询分账结果](/minigame/dev/wxcloud/reference-sdk-api/open/pay/CloudPay.profitSharingQuery)
* [添加分账接收方](/minigame/dev/wxcloud/reference-sdk-api/open/pay/CloudPay.profitSharingAddReceiver)
* [删除分账接收方](/minigame/dev/wxcloud/reference-sdk-api/open/pay/CloudPay.profitSharingRemoveReceiver)
* [完结分账](/minigame/dev/wxcloud/reference-sdk-api/open/pay/CloudPay.profitSharingFinish)
* [分账回退](/minigame/dev/wxcloud/reference-sdk-api/open/pay/CloudPay.profitSharingReturn)
* [回退结果查询](/minigame/dev/wxcloud/reference-sdk-api/open/pay/CloudPay.profitSharingReturnQuery)

接口与微信支付原接口（[文档](https://pay.weixin.qq.com/doc/v2/partner/4011984565)）的不同点在于：

- 私有安全链路，免证书管理，免签名计算
- 商户号填入 `sub_mch_id` 字段，小程序/公众号 AppID 填入 `sub_appid` 字段
- 免填写以下字段：`mch_id`、`appid`、`sign`、`sign_type`
- 接口入参和返回值都为 JSON 而不是 XML
