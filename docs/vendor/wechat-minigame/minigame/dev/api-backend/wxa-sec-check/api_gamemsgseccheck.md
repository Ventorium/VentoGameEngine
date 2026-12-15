# 文本内容安全识别

[调试诊断](https://developers.weixin.qq.com/console/devtools/debug?utm_source=api_tools)

> 接口应在服务器端调用，不可在前端（小程序、网页、APP等）直接调用，具体可参考[接口调用指南](/doc/oplatform/developers/dev/guide.md)。

接口英文名：gameMsgSecCheck

文本审核接口能够识别游戏领域常见的违规内容，例如：谩骂、低俗、营销广告、小语种，无意义灌水以及违法违规，帮助构建健康的游戏环境。

- 违法违规内容识别
- 谩骂，隐晦低俗，软色情
- 灰黑产广告引流识别
- 文本变种对抗，拆字叠楼识别
- 文本小语种类型识别
- 灌水无意义文本识别

应用场景：
- 用户昵称检测
- 聊天类文本检测
- 游戏素材类文本检测
- 社区类文本检测
- 资料类文本检测
- 其他文本检测场景

## 1. 调用方式

### HTTPS 调用

```bash
POST https://api.weixin.qq.com/wxa/game/content_spam/msg_sec_check?access_token=ACCESS_TOKEN
```

### 云调用

- 调用方法：wxa.game.contentSpam.msgSecCheck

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
    "示例": "ACCESS_TOKEN",
    "说明": "接口调用凭证，可使用 [access_token](/minigame/dev/api-backend/access-token/api_getaccesstoken)"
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
    "说明": "用户的 openid"
  },
  {
    "参数名": "version",
    "类型": "number",
    "必填": "是",
    "说明": "接口版本号，固定值 2"
  },
  {
    "参数名": "scene",
    "类型": "number",
    "必填": "是",
    "说明": "场景枚举值: 1 资料;2 评论;3 论坛;4 社交日志;5 聊天;"
  },
  {
    "参数名": "content",
    "类型": "string",
    "必填": "是",
    "说明": "需检测的文本内容，文本字数的上限为 2500 字，需使用 UTF-8 编码"
  },
  {
    "参数名": "nickname",
    "类型": "string",
    "必填": "否",
    "说明": "用户昵称，需使用 UTF-8 编码"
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
    "参数名": "trace_id",
    "类型": "string",
    "说明": "唯一请求标识，标记单次请求"
  },
  {
    "参数名": "result",
    "类型": "object",
    "说明": "综合结果"
  },
  {
    "参数名": "detail",
    "类型": "objarray",
    "说明": "详细检测结果"
  }
]
```

### Res.result `Object Payload`

综合结果

```json
[
  {
    "参数名": "suggest",
    "类型": "string",
    "说明": "有risky(拦截)、pass(通过)三种值",
    "枚举": "-"
  },
  {
    "参数名": "label",
    "类型": "number",
    "说明": "命中标签",
    "枚举": "枚举值"
  },
  {
    "参数名": "replaced_content",
    "类型": "string",
    "说明": "将关键词替换成\u0000INLINECODE_4\u0000之后得到文本，如果未命中关键词而是命中模型则全文替换成\u0000INLINECODE_5\u0000，通过则为原文",
    "枚举": "-"
  }
]
```

">

### Res.detail(Array) `Object Payload`

详细检测结果

```json
[
  {
    "参数名": "strategy",
    "类型": "string",
    "说明": "策略类型",
    "枚举": "-"
  },
  {
    "参数名": "errcode",
    "类型": "number",
    "说明": "错误码，仅当该值为0时，该项结果有效",
    "枚举": "-"
  },
  {
    "参数名": "suggest",
    "类型": "string",
    "说明": "有risky(拦截)、pass(通过)三种值",
    "枚举": "-"
  },
  {
    "参数名": "label",
    "类型": "number",
    "说明": "命中标签",
    "枚举": "枚举值"
  },
  {
    "参数名": "keyword",
    "类型": "string",
    "说明": "命中的自定义关键词",
    "枚举": "-"
  },
  {
    "参数名": "prob",
    "类型": "number",
    "说明": "0-100，代表置信度，越高代表越有可能属于当前返回的标签（label）",
    "枚举": "-"
  }
]
```

## 4. 枚举信息

### Res.result.label `Enum`

命中标签

```json
[
  {
    "枚举值": "100",
    "描述": "正常"
  },
  {
    "枚举值": "10001",
    "描述": "营销广告"
  },
  {
    "枚举值": "20001",
    "描述": "时政"
  },
  {
    "枚举值": "20002",
    "描述": "色情"
  },
  {
    "枚举值": "20003",
    "描述": "辱骂"
  },
  {
    "枚举值": "20006",
    "描述": "违法犯罪"
  },
  {
    "枚举值": "20012",
    "描述": "低俗"
  },
  {
    "枚举值": "21000",
    "描述": "其他"
  }
]
```

__label">

### Res.detail(Array).label `Enum`

命中标签

```json
[
  {
    "枚举值": "100",
    "描述": "正常"
  },
  {
    "枚举值": "10001",
    "描述": "营销广告"
  },
  {
    "枚举值": "20001",
    "描述": "时政"
  },
  {
    "枚举值": "20002",
    "描述": "色情"
  },
  {
    "枚举值": "20003",
    "描述": "辱骂"
  },
  {
    "枚举值": "20006",
    "描述": "违法犯罪"
  },
  {
    "枚举值": "20012",
    "描述": "低俗"
  },
  {
    "枚举值": "21000",
    "描述": "其他"
  }
]
```

## 5. 注意事项

- 版本说明: 原 1.0 和 2.0 内容安全接口[【点击查看】](/miniprogram/dev/server/API/sec-center/sec-check/api_msgseccheck.md)适配小程序通用场景，小游戏建议使用游戏专用场景内容安全接口(本接口适配游戏场景标准，增强游戏场景谩骂低俗识别能力，新增对抗叠楼、游戏营销引流、小语种、灌水无意义文本识别能力)；
- 频率限制: 单个 AppID 调用上限为 1 万/分钟，1000 万/天，特殊情况可申请上调；
- 请求耗时: 接口同步返回，一般耗时在 500ms 内，考虑http请求链路耗时，建议设置超时 1s；
- 数据范围: 所有在微信端展示的数据，都建议请求本接口，包括小游戏用户产生的内容，以及其他渠道产生但会在微信端曝光的内容；

## 6. 代码示例

### 6.1 HTTP示例

请求示例

```json
{
  "openid": "OPENID",
  "scene": 5,
  "version": 2,
  "content": "最新队换马嗖红胡子攻略团"
}
```

返回示例

```json
{
  "errcode": 0,
  "errmsg": "ok",
  "trace_id": "54bf091a-821t3794-237p1237",
  "result": {
    "suggest": "risky",
    "label": 10001,
    "replaced_content": "最新***嗖红胡子攻略团"
  },
  "detail": [
    {
      "strategy": "minigame_content_model",
      "errcode": 0,
      "suggest": "risky",
      "label": 10001,
      "prob": 90
    },
    {
      "strategy": "keyword",
      "errcode": 0,
      "suggest": "risky",
      "label": 10001,
      "level": 90,
      "keyword": "命中的关键词1"
    }
  ]
}
```

### 6.2 云调用示例

请求示例

```javascript
const cloud = require('wx-server-sdk');
cloud.init({
  env: cloud.DYNAMIC_CURRENT_ENV,
});
exports.main = async (event, context) => {
  try {
    const result = await cloud.openapi.wxa.game.contentSpam.msgSecCheck({
      openid: 'OPENID',
      scene: 5,
      version: 2,
      content: '最新队换马嗖红胡子攻略团',
    });
    return result;
  } catch (err) {
    return err;
  }
};
```

返回示例

```json
{
  "errcode": 0,
  "errmsg": "ok",
  "trace_id": "54bf091a-821t3794-237p1237",
  "result": {
    "suggest": "risky",
    "label": 10001,
    "replaced_content": "最新***嗖红胡子攻略团"
  },
  "detail": [
    {
      "strategy": "minigame_content_model",
      "errcode": 0,
      "suggest": "risky",
      "label": 10001,
      "prob": 90
    },
    {
      "strategy": "keyword",
      "errcode": 0,
      "suggest": "risky",
      "label": 10001,
      "level": 90,
      "keyword": "命中的关键词1"
    }
  ]
}
```

## 7. 错误码

以下是本接口的错误码列表，其他错误码可参考 [通用错误码](/doc/oplatform/developers/errCode/README.md)；调用接口遇到报错，可使用官方提供的 [API 诊断工具](https://developers.weixin.qq.com/console/devtools/debug?utm_source=api_errcode) 辅助定位和分析问题。

```json
[
  {
    "错误码": "0",
    "错误描述": "成功"
  },
  {
    "错误码": "40001",
    "错误描述": "access_token 无效或不为最新获取的 access_token，请开发者确认 access_token 的有效性"
  },
  {
    "错误码": "40003",
    "错误描述": "不合法的 OpenID ，请开发者确认 OpenID 的有效性"
  },
  {
    "错误码": "40129",
    "错误描述": "场景值错误（目前支持场景:1 资料;2 评论;3 论坛;4 社交日志;5 聊天;）"
  },
  {
    "错误码": "43002",
    "错误描述": "方法调用错误，请用 post 方法调用"
  },
  {
    "错误码": "43104",
    "错误描述": "appid 与 openid 不匹配"
  },
  {
    "错误码": "44002",
    "错误描述": "POST 的数据包为空。post 请求 body 参数不能为空"
  },
  {
    "错误码": "47001",
    "错误描述": "解析 JSON/XML 内容错误;post 数据中参数缺失;检查修正后重试。"
  },
  {
    "错误码": "750030",
    "错误描述": "版本号错误"
  },
  {
    "错误码": "750031",
    "错误描述": "该游戏不支持，联系小游戏侧配置"
  },
  {
    "错误码": "750032",
    "错误描述": "每分钟调用超过上限，有需求可联系小游戏侧修改"
  },
  {
    "错误码": "750033",
    "错误描述": "每日调用超过上限，有需求可联系小游戏侧修改"
  }
]
```

## 8. 适用范围

本接口支持「小游戏」账号类型调用。其他账号类型如无特殊说明，均不可调用。
