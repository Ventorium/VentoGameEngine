# 统一下单

> 使用本接口需要开启[开放接口服务](/minigame/dev/wxcloudrun/src/guide/weixin/open)

商户在小程序中先调用该接口在微信支付服务后台生成预支付交易单，返回正确的预支付交易后调起支付。

## 接口地址

``` bash
http://api.weixin.qq.com/_/pay/unifiedOrder
```

## 关键参数说明

- 回调设置：`envId` 和 `container` 用来设置接收微信支付异步通知回调的云托管服务地址
- 返回字段 `payment`：该对象即是在小程序端调用 `wx.requestPayment` 所需的信息

## 入参数据

``` json
{
  "body":"测试微信支付",
  "openid":"oZp5njTTsWaCeEoXi14oeOVCKlik",
  "out_trade_no":"2021WERUN1647840687637",
  "spbill_create_ip":"59.37.125.120",
  "env_id":"环境ID",
  "sub_mch_id":"1712734762",
  "total_fee":1,
  "callback_type":2,
  "container":{
    "service":"pay",
    "path":"/"
  }
}
```

## 出参数据

``` json
{
  "errcode":0,
  "errmsg":"ok",
  "respdata":{
    "return_code":"SUCCESS",
    "return_msg":"OK",
    "appid":"wxd2565e6a04246fd1",
    "mch_id":"1800780001",
    "sub_appid":"wxd2565e6a04246fd1",
    "sub_mch_id":"1712734762",
    "nonce_str":"BfM1ojiTfFCbpmkL",
    "sign":"00F0CB2E2491AD98CF0A5817002B8962",
    "result_code":"SUCCESS",
    "trade_type":"JSAPI",
    "prepay_id":"wx29415831e6a111ccb805125015a7282000",
    "payment":{
      "appId":"wxd2565e6a04246fd1",
      "timeStamp":"1647841885",
      "nonceStr":"BfM1ojiTfFCbpmkL",
      "package":"prepay_id=wx2825019415cb82821e6a15a7c113510000",
      "signType":"MD5",
      "paySign":"038EE415FD025B0D37717E8A1D6C34B6"
    }
  }
}
```

## 接收支付结果回调的容器服务入参和返回协议

详见[支付结果回调](/minigame/dev/wxcloudrun/src/development/pay/callback/index)。

## 参数说明

| 字段名 | 变量名 | 必填 | 类型 | 示例值 | 描述 |
|---|---|---|---|---|---|
| 结果通知类型 | callback_type | 是 | Int| 1 | 1 云函数 2 云托管 |
| 结果通知回调云环境 | env_id | 是 | String| test-123 | 接收微信支付异步通知回调的云函数所在的环境 ID|
| 结果通知回调云函数名 | function_name | 否 | String| paycallback | 接收微信支付异步通知回调的云函数名（与回调云托管信息二选一） |
| 结果通知回调云托管信息 | container | 否 | Object|| 接收微信支付异步通知回调的云托管信息（与回调云函数名二选一） |
| 子商户号 | sub_mch_id | 是 | String(32) | 1900000109 | 微信支付分配的子商户号 |
| 设备号 | device_info| 否 | String(32) | 013467007045764| 终端设备号(门店号或收银设备ID)，注意：PC网页或公众号内支付请传"WEB"|
| 随机字符串 | nonce_str| 否 | String(32) | 5K8264ILTKCH16CQ2502SI8ZNMTM67VS | 随机字符串，不长于32位。推荐[随机数生成算法](https://pay.weixin.qq.com/doc/v2/partner/4011985884#2%E3%80%81%E7%94%9F%E6%88%90%E9%9A%8F%E6%9C%BA%E6%95%B0%E7%AE%97%E6%B3%95) |
| 商品描述 | body | 是 | String(128)| 腾讯充值中心-QQ会员充值| 商品简单描述，该字段须严格按照规范传递，具体请见[参数规定](https://pay.weixin.qq.com/doc/v2/partner/4011941200) |
| 商品详情 | detail | 否 | String(6000) || 商品详细描述，对于使用单品优惠的商户，该字段必须按照规范上传，详见["单品优惠参数说明"](https://pay.weixin.qq.com/doc/v2/partner/4011983265) |
| 附加数据 | attach | 否 | String(127)| 说明 | 附加数据，在查询API和支付通知中原样返回，该字段主要用于商户携带订单的自定义数据|
| 商户订单号 | out_trade_no | 是 | String(32) | 1217752501201407033233368018| 商户系统内部订单号，要求32个字符内，只能是数字、大小写字母_-\|*在同一个商户号下唯一。详见[商户订单号](https://pay.weixin.qq.com/doc/v2/partner/4011941200#6%E3%80%81%E5%95%86%E6%88%B7%E8%AE%A2%E5%8D%95%E5%8F%B7) |
| 货币类型 | fee_type | 否 | String(16) | CNY| 符合ISO 4217标准的三位字母代码，默认人民币：CNY，其他值列表详见[货币类型](https://pay.weixin.qq.com/doc/v2/partner/4011941200#3%E3%80%81%E8%B4%A7%E5%B8%81%E7%B1%BB%E5%9E%8B)|
| 总金额 | total_fee| 是 | Int| 888| 订单总金额，只能为整数，详见[支付金额](https://pay.weixin.qq.com/doc/v2/partner/4011941200#1%E3%80%81%E4%BA%A4%E6%98%93%E9%87%91%E9%A2%9D) |
| 终端IP | spbill_create_ip | 是 | String(64) | 123.12.12.123| 支持IPV4和IPV6两种格式的IP地址。调用微信支付API的机器IP|
| 交易起始时间 | time_start | 否 | String(14) | 20091225091010| 订单生成时间，格式为yyyyMMddHHmmss，如2009年12月25日9点10分10秒表示为20091225091010。其他详见[时间规则](https://pay.weixin.qq.com/doc/v2/partner/4011941200#4%E3%80%81%E6%97%B6%E9%97%B4)|
| 交易结束时间 | time_expire| 否 | String(14) | 20091227091010| 订单失效时间，格式为yyyyMMddHHmmss，如2009年12月25日9点10分10秒表示为20091225091010。订单失效时间是针对订单号而言，由于在请求支付的时候有一个必传参数prepay_id只有两小时的有效期，所以在重入时间超过2小时的时候需要重新请求下单接口获取新的prepay_id。其他详见[时间规则](https://pay.weixin.qq.com/doc/v2/partner/4011941200#4%E3%80%81%E6%97%B6%E9%97%B4)。
建议：最短失效时间间隔大于1分钟 |
| 订单优惠标记 | goods_tag| 否 | String(32) | WXG| 订单优惠标记，代金券或立减优惠功能的参数，说明详见[代金券或立减优惠](https://pay.weixin.qq.com/doc/v3/merchant/4012084079) |
| 交易类型 | trade_type | 是 | String(16) | JSAPI| 小程序取值如下：JSAPI，详细说明见[参数规定](https://pay.weixin.qq.com/doc/v2/partner/4011941200)|
| 指定支付方式 | limit_pay| 否 | String(32) | no_credit| no_credit--指定不能使用信用卡支付|
| 用户标识 | openid | 否 | String(128)| oUpF8uMuAJO_M2pxb1Q9zNjWeS6o | trade_type=JSAPI，此参数必传，用户在商户appid下的唯一标识。openid如何获取，可参考【[获取openid](https://mp.weixin.qq.com/wiki?t=resource/res_main&id=mp1421140842)】。|
| 用户子标识 | sub_openid | 否 | String(128)| oUpF8uMuAJO_M2pxb1Q9zNjWeS6o | trade_type=JSAPI，此参数必传，用户在子商户appid下的唯一标识。openid和sub_openid可以选传其中之一，如果选择传sub_openid,则必须传sub_appid。下单前需要调用【[网页授权获取用户信息](https://mp.weixin.qq.com/wiki?t=resource/res_main&id=mp1421140842)】接口获取到用户的Openid。|
| 电子发票入口开放标识 | receipt| 否 | String(8)| Y| Y，传入Y时，支付成功消息和支付详情页将出现开票入口。需要在微信支付商户平台或微信公众平台开通电子发票功能，传此字段才可生效 |
| 场景信息 | scene_info| 否 | String(256)| Y| 该字段常用于线下活动时的场景信息上报，支持上报实际门店信息，商户也可以按需求自己上报相关信息。该字段为JSON对象数据，对象格式为{"store_info":{"id": "门店ID","name": "名称","area_code": "编码","address": "地址" }}|

**sceneInfo.storeInfo 对象说明**

| 字段名 | 变量名 | 必填 | 类型 | 示例值 | 描述 |
|-----|-----------|----|----|----------|--|
| 门店id | id| 否 | String(32)| SZTX001| 门店编号，由商户自定义 |
| 门店名称 | name| 否 | String(64)| 腾讯大厦腾大餐厅 | 门店名称 ，由商户自定义|
| 门店行政区划码 | area_code | 否 | String(6) | 440305 | 门店所在地行政区划码，详细见[《最新县及县以上行政区划代码》](https://pay.weixin.qq.com/doc/v3/partner/4012082815) |
| 门店详细地址 | address | 否 | String(128) | 科技园中一路腾讯大厦 | 门店详细地址 ，由商户自定义|

**container 对象说明**

| 名称 | 变量名| 必填 | 类型 | 示例值 | 描述|
|----|---|------|--|------|-|
| 服务名 | service | 是 | string(64) | callback | 服务名称 |
| 路径 | path | 是 | string(64) | /test | 业务路径 |

## 返回值说明

| 字段名 | 变量名| 必填 | 类型| 示例值 | 描述 |
|---|---|------|---|----------|----------|
| 返回状态码 | return_code | 是 | String(16)| SUCCESS| SUCCESS/FAIL 此字段是通信标识，非交易标识，交易是否成功需要查看result_code来判断 |
| 返回信息 | return_msg| 否 | String(128) | 签名失败 | 返回信息，如非空，为错误原因。如 签名失败、参数格式校验错误|

以下字段在 return_code 为 SUCCESS 的时候有返回

| 字段名| 变量名 | 必填 | 类型| 示例值 | 描述 |
|---|--|------|-|----------|------|
| 小程序中发起支付所需信息 | payment| 是 | Object|| 小程序端调用 wx.requestPayment 所需信息|
| 服务商的APPID | appid| 是 | String(32)| wxd678efh567hg6787 | 服务商商户的APPID|
| 商户号| mch_id | 是 | String(32)| 1900000109 | 调用接口提交的商户号 |
| 小程序的APPID | sub_appid| 是 | String(32)| wx8888888888888888 | 微信分配的小程序ID |
| 子商户号| sub_mch_id | 是 | String(32)| 1900000109 | 微信支付分配的子商户号 |
| 设备号| device_info| 否 | String(32)| 013467007045764| 调用接口提交的终端设备号， |
| 随机字符串| nonce_str| 是 | String(32)| 5K8264ILTKCH16CQ2502SI8ZNMTM67VS | 微信返回的随机字符串 |
| 签名| sign | 是 | String(64)| C380BEC2BFD727A4B6845133519F3AD6 | 微信返回的签名，详见[签名算法](https://pay.weixin.qq.com/doc/v2/partner/4011985884) |
| 业务结果| result_code| 是 | String(16)| SUCCESS/FAIL |
| 错误代码| err_code | 否 | String(32)| SYSTEMERROR| 详细参见第6节错误列表|
| 错误代码描述| err_code_des| 否 | String(128) | 系统错误 | 错误返回的信息描述 |

以下字段在 returnCode 和 result_code 都为 SUCCESS 的时候有返回

| 字段名 | 变量名 | 必填 | 类型 | 示例值| 描述|
|--------|---|------|---|---|---------|
| 交易类型 | trade_type | 是 | String(16) | JSAPI | 调用接口提交的交易类型，取值如下：JSAPI，详细说明见[参数规定](https://pay.weixin.qq.com/doc/v2/partner/4011941200) |
| 预支付交易会话标识 | prepay_id| 是 | String(64) | wx201410272009395522657a690389285100| 微信生成的预支付会话标识，用于后续接口调用中使用，该值有效期为2小时 |

## 错误码

| 名称| 描述| 原因 | 解决方案 |
|-----------|---------|------|----|
| INVALID_REQUEST | 参数错误| 参数格式有误或者未按规则上传 | 订单重入时，要求参数值与原请求一致，请确认参数问题 |
| NOAUTH| 商户无此接口权限| 商户未开通此接口权限 | 请商户前往申请此接口权限 |
| NOTENOUGH | 余额不足| 用户账号余额不足 | 用户账号余额不足，请用户充值或更换支付卡后再支付 |
| ORDERPAID | 商户订单已支付| 商户订单已支付，无需重复操作 | 商户订单已支付，无需更多操作 |
| ORDERCLOSED | 订单已关闭| 当前订单已关闭，无法支付 | 当前订单已关闭，请重新下单 |
| SYSTEMERROR | 系统错误| 系统超时 | 系统异常，请用相同参数重新调用 |
| APPID_NOT_EXIST | APPID不存在 | 参数中缺少APPID| 请检查APPID是否正确|
| MCHID_NOT_EXIST | MCHID不存在 | 参数中缺少MCHID| 请检查MCHID是否正确|
| APPID_MCHID_NOT_MATCH | appid和mch_id不匹配 | appid和mch_id不匹配| 请确认appid和mch_id是否匹配|
| LACK_PARAMS | 缺少参数| 缺少必要的请求参数 | 请检查参数是否齐全 |
| OUT_TRADE_NO_USED | 商户订单号重复| 同一笔交易不能多次提交 | 请核实商户订单号是否重复提交 |
| SIGNERROR | 签名错误| 参数签名结果不正确 | 请检查签名参数和方法是否都符合签名算法要求 |
| XML_FORMAT_ERROR| XML格式错误 | XML格式错误| 请检查XML参数格式是否正确|
| REQUIRE_POST_METHOD | 请使用post方法| 未使用post传递参数 | 请检查请求参数是否通过post方法提交 |
| POST_DATA_EMPTY | post数据为空| post数据不能为空 | 请检查post数据是否为空 |
| NOT_UTF8| 编码格式错误| 未使用指定编码格式 | 请使用UTF-8编码格式|
