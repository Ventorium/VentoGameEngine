# 查询游戏币余额

[调试诊断](https://developers.weixin.qq.com/console/devtools/debug?utm_source=api_tools)

> 接口应在服务器端调用，不可在前端（小程序、网页、APP等）直接调用，具体可参考[接口调用指南](/doc/oplatform/developers/dev/guide.md)。

接口英文名：pay_v2.getBalance

查询游戏币余额。本接口开通了虚拟支付的小游戏可用。通过本接口查询某个用户的游戏币余额，查询时机可以是用户支付完成，或者用户查看游戏币余额等场景。**注意，某些极端情况下，支付完成后可能余额会延迟到账，需要按一定间隔定期查询，并提示用户耐心等待。**

## 1. 调用方式

### HTTPS 调用

```bash
POST https://api.weixin.qq.com/wxa/game/getbalance?access_token=ACCESS_TOKEN&signature=SIGNATURE&sig_method=SIG_METHOD&pay_sig=PAY_SIG
```

### 云调用

- 调用方法：wxa.game.getBalance

- 出入参和 HTTPS 调用相同，调用方式可查看 [云调用](/doc/oplatform/developers/dev/cloudCall.md) 说明文档。

### 第三方调用

- 本接口不支持第三方平台调用。

## 2. 请求参数

### 查询参数 `Query String Parameters`

```json
[
  {
    "参数名": "access_token",
    "类型": "string",
    "必填": "是",
    "说明": "接口调用凭证，可使用 [access_token](/minigame/dev/api-backend/access-token/api_getaccesstoken)"
  },
  {
    "参数名": "signature",
    "类型": "string",
    "必填": "是",
    "说明": "[用户登录态签名](/minigame/dev/guide/open-ability/signature.md)"
  },
  {
    "参数名": "sig_method",
    "类型": "string",
    "必填": "是",
    "说明": "用户登录态签名的哈希方法，只支持 hmac_sha256，请传入\"hmac_sha256\""
  },
  {
    "参数名": "pay_sig",
    "类型": "string",
    "必填": "是",
    "说明": "[支付请求签名（pay_sig）算法说明](/minigame/dev/guide/open-ability/virtual-payment/signature.md)"
  }
]
```

### 请求体 `Request Payload`

```json
[
  {
    "参数名": "openid",
    "类型": "string",
    "必填": "是",
    "说明": "用户唯一标识符",
    "枚举": "-"
  },
  {
    "参数名": "offer_id",
    "类型": "string",
    "必填": "是",
    "说明": "支付应用 ID（OfferId）",
    "枚举": "-"
  },
  {
    "参数名": "ts",
    "类型": "number",
    "必填": "是",
    "说明": "当前 UNIX 时间戳（请尽可能确保时间准确），单位：秒\n如：1668136271",
    "枚举": "-"
  },
  {
    "参数名": "zone_id",
    "类型": "string",
    "必填": "是",
    "说明": "已发布的分区 ID（MP-分区配置-分区 ID），需要和 env 对应",
    "枚举": "-"
  },
  {
    "参数名": "env",
    "类型": "number",
    "必填": "是",
    "说明": "环境配置",
    "枚举": "枚举值"
  },
  {
    "参数名": "user_ip",
    "类型": "string",
    "必填": "是",
    "说明": "用户外网 ip",
    "枚举": "-"
  },
  {
    "参数名": "coin_type",
    "类型": "number",
    "必填": "否",
    "说明": "代币类型，默认值0",
    "枚举": "枚举值"
  }
]
```

## 3. 返回参数

### 返回体 `Response Payload`

```json
[
  {
    "参数名": "errcode",
    "类型": "number",
    "说明": "错误码"
  },
  {
    "参数名": "errmsg",
    "类型": "string",
    "说明": "错误信息"
  },
  {
    "参数名": "balance",
    "类型": "number",
    "说明": "游戏币总余额，包括现金充值和赠送部分。"
  },
  {
    "参数名": "present_balance",
    "类型": "number",
    "说明": "赠送账户的游戏币余额（原 1.0 的 gen_balance）"
  },
  {
    "参数名": "sum_save",
    "类型": "number",
    "说明": "累计现金充值获得的游戏币数量（原 1.0 的 save_amt）"
  },
  {
    "参数名": "sum_present",
    "类型": "number",
    "说明": "累计赠送的游戏币数量（原 1.0 的 present_sum）"
  },
  {
    "参数名": "sum_balance",
    "类型": "number",
    "说明": "累计获得的游戏币数量，包括现金充值和赠送（原 1.0 的 save_sum）"
  },
  {
    "参数名": "sum_cost",
    "类型": "number",
    "说明": "累计总消耗（即扣除）游戏币数量（原 1.0 的 cost_sum）"
  },
  {
    "参数名": "first_save",
    "类型": "boolean",
    "说明": "是否满足首充活动标记（原 1.0 的 first_save）"
  }
]
```

## 4. 枚举信息

### Body.env `Enum`

环境配置

```json
[
  {
    "枚举值": "0",
    "描述": "现网环境（也叫正式环境）"
  },
  {
    "枚举值": "1",
    "描述": "沙箱环境"
  }
]
```

### Body.coin_type `Enum`

代币类型，默认值0

```json
[
  {
    "枚举值": "0",
    "描述": "游戏币"
  },
  {
    "枚举值": "1",
    "描述": "充值中心余额(zone_id固定填1)"
  }
]
```

## 5. 注意事项

本接口无特殊注意事项

## 6. 代码示例

### 6.1 正确返回

请求示例

```json
{
  "offer_id": "12345678",
  "openid": "oUrsfxxxxxxxxxx",
  "ts": 1668512543,
  "zone_id": "1",
  "env": 0
}
```

返回示例

```json
{
  "errcode": 0,
  "errmsg": "ok",
  "balance": 11,
  "present_balance": 1,
  "sum_save": 10,
  "sum_present": 1,
  "sum_balance": 11,
  "sum_cost": 0,
  "first_save": false
}
```

### 6.2 错误返回

请求示例

```json
{
  "offer_id": "12345678",
  "openid": "oUrsfxxxxxxxxxx",
  "ts": 1668512543,
  "zone_id": "1",
  "env": 0
}
```

返回示例

```json
{
  "errcode": 90018,
  "errmsg": "[openid] openid is invalid"
}
```

## 7. 错误码

以下是本接口的错误码列表，其他错误码可参考 [通用错误码](/doc/oplatform/developers/errCode/README.md)；调用接口遇到报错，可使用官方提供的 [API 诊断工具](https://developers.weixin.qq.com/console/devtools/debug?utm_source=api_errcode) 辅助定位和分析问题。

```json
[
  {
    "错误码": "-1",
    "错误描述": "系统繁忙，此时请开发者稍候再试"
  },
  {
    "错误码": "0",
    "错误描述": "请求成功"
  },
  {
    "错误码": "90000",
    "错误描述": "订单不存在"
  },
  {
    "错误码": "90010",
    "错误描述": "signature 签名错误"
  },
  {
    "错误码": "90011",
    "错误描述": "pay_sig 签名错误"
  },
  {
    "错误码": "90016",
    "错误描述": "sessionkey fail，用户 sessionkey 过期，需要重走登录流程"
  },
  {
    "错误码": "90018",
    "错误描述": "参数错误，具体参数见 errmsg 描述"
  }
]
```

## 8. 适用范围

本接口支持「小游戏（仅认证）」账号类型调用。其他账号类型如无特殊说明，均不可调用。
