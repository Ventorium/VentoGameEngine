# 扣除游戏币

> 接口应在服务器端调用，不可在前端（小程序、网页、APP等）直接调用，具体可参考[接口调用指南](/doc/oplatform/developers/dev/guide.md)。

接口英文名：pay_v2.pay

本接口开通了虚拟支付的小游戏可用。

通过本接口扣除某个用户的游戏币后发放游戏内的等值道具或提供等值的游戏服务。 

**由于可能存在接口调用超时、或返回系统繁忙（errcode 为-1），此时订单状态未知（可能扣除成功，也可能扣除失败），此时可以用相同的 bill_no 再次调用本接口，直到明确返回订单号重复（errcode 为 90012）或者非系统繁忙（errcode 不为-1，即其他的逻辑失败）为止。对相同的 billno 多次调用该接口保证 48 小时内操作幂等，不会重复扣除。开发者需保证不同订单对应的 billno 在 openid+zoneid 下唯一。也可以调用[退回扣除游戏币接口](api_pay_v2.cancelpay)取消本次扣除。**

## 1. 调用方式

### HTTPS 调用

```bash
POST https://api.weixin.qq.com/wxa/game/pay?access_token=ACCESS_TOKEN&signature=SIGNATURE&sig_method=SIG_METHOD&pay_sig=PAY_SIG
```

### 云调用

- 调用方法：wxa.game.pay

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
    "说明": "已发布的分区 ID（MP-分区配置-分区 ID）；需要和 env 对应",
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
    "参数名": "amount",
    "类型": "number",
    "必填": "是",
    "说明": "扣除游戏币数量，需要大于 0（原 1.0 的 amt）",
    "枚举": "-"
  },
  {
    "参数名": "bill_no",
    "类型": "string",
    "必填": "是",
    "说明": "扣除游戏币订单号，业务需要保证全局唯一，相同的订单号多次请求不会重复扣除；长度不超过 63，只能是数字、英文大小写字母及*-的组合；不能以下划线（*）开头（2.0 新增约束）",
    "枚举": "-"
  },
  {
    "参数名": "payitem",
    "类型": "string",
    "必填": "否",
    "说明": "道具信息",
    "枚举": "-"
  },
  {
    "参数名": "remark",
    "类型": "string",
    "必填": "否",
    "说明": "备注",
    "枚举": "-"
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
    "参数名": "bill_no",
    "类型": "string",
    "说明": "扣除游戏币订单号"
  },
  {
    "参数名": "balance",
    "类型": "number",
    "说明": "扣款后的余额"
  },
  {
    "参数名": "used_present_amount",
    "类型": "number",
    "说明": "本次扣的赠送币的数量（原 1.0 的 used_gen_amt）"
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

## 5. 注意事项

本接口无特殊注意事项

## 6. 代码示例

### 6.1 成功返回

请求示例

```json
{
  "offer_id": "12345678",
  "openid": "oUrsfxxxxxxxxxx",
  "ts": 1668512428,
  "zone_id": "1",
  "env": 0,
  "bill_no": "test_pay_1668512428",
  "amount": 1,
  "payitem": "钻石",
  "remark": "测试"
}
```

返回示例

```json
{
  "errcode": 0,
  "errmsg": "ok",
  "bill_no": "test_pay_1668512428",
  "balance": 10,
  "used_present_amount": 1
}
```

### 6.2 错误返回

请求示例

```json
{
  "offer_id": "12345678",
  "openid": "oUrsfxxxxxxxxxx",
  "ts": 1668512428,
  "zone_id": "1",
  "env": 0,
  "bill_no": "test_pay_1668512428",
  "amount": 1,
  "payitem": "钻石",
  "remark": "测试"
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
    "错误码": "90012",
    "错误描述": "订单号重复"
  },
  {
    "错误码": "90013",
    "错误描述": "余额不足"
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
