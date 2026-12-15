# 获取对局玩家位次信息

> 接口应在服务器端调用，不可在前端（小程序、网页、APP等）直接调用，具体可参考[接口调用指南](/doc/oplatform/developers/dev/guide.md)。

接口英文名：lock-step.getGameIdentityInfo

本接口用于获取对局玩家位次信息

## 1. 调用方式

### HTTPS 调用

```bash
GET https://api.weixin.qq.com/wxa/getwxagameidentityinfo?access_token=ACCESS_TOKEN&access_info=ACCESS_INFO
```

### 云调用

- 调用方法：lockstep.getGameIdentityInfo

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
    "参数名": "access_info",
    "类型": "string",
    "必填": "是",
    "说明": "填[onGameEnd](/minigame/dev/api/game-server-manager/GameServerManager.onGameEnd.md)接口返回给开发者的 gameAccessInfo"
  }
]
```

### 请求体 `Request Payload`

无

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
    "说明": "错误提示信息"
  },
  {
    "参数名": "data",
    "类型": "object",
    "说明": "房间/对局访问凭证数据"
  }
]
```

### Res.data `Object Payload`

房间/对局访问凭证数据

```json
[
  {
    "参数名": "info_list",
    "类型": "objarray",
    "说明": "房间/对局访问凭证"
  }
]
```

">

### Res.data.info_list(Array) `Object Payload`

房间/对局访问凭证

```json
[
  {
    "参数名": "client_id",
    "类型": "number",
    "说明": "玩家在房间里的唯一性标识 id，该 id 不同于玩家座位号，一旦分配不能修改"
  },
  {
    "参数名": "open_id",
    "类型": "string",
    "说明": "玩家 OpenId"
  }
]
```

## 4. 注意事项

本接口无特殊注意事项

## 5. 代码示例

本接口无代码示例

## 6. 错误码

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
    "错误码": "1",
    "错误描述": "数据不存在"
  }
]
```

## 7. 适用范围

本接口支持「小游戏」账号类型调用。其他账号类型如无特殊说明，均不可调用。
