# 获取小游戏分析数据

> 接口应在服务器端调用，不可在前端（小程序、网页、APP等）直接调用，具体可参考[接口调用指南](/doc/oplatform/developers/dev/guide.md)。

接口英文名：analysis.getGameAnalysisData

本接口用于获取小游戏分析数据。

## 1. 调用方式

### HTTPS 调用

```bash
POST https://api.weixin.qq.com/datacube/getgameanalysisdata?access_token=ACCESS_TOKEN
```

### 云调用

- 本接口不支持云调用。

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
    "参数名": "metric",
    "类型": "string",
    "必填": "是",
    "说明": "指标 id, 详见[指标定义](/minigame/dev/guide/open-ability/data-analysis.md#%E6%8C%87%E6%A0%87%E5%AE%9A%E4%B9%89)",
    "枚举": "-"
  },
  {
    "参数名": "granularity",
    "类型": "number",
    "必填": "是",
    "说明": "时间粒度",
    "枚举": "枚举值"
  },
  {
    "参数名": "start_time",
    "类型": "number",
    "必填": "是",
    "说明": "开始时间戳(需按查询粒度的零时刻对齐)",
    "枚举": "-"
  },
  {
    "参数名": "end_time",
    "类型": "number",
    "必填": "是",
    "说明": "结束时间戳(需按查询粒度的零时刻对齐)",
    "枚举": "-"
  },
  {
    "参数名": "filter_list",
    "类型": "objarray",
    "必填": "否",
    "说明": "维度筛选列表，支持对 1 个或多个维度做条件过滤",
    "枚举": "-"
  },
  {
    "参数名": "group_list",
    "类型": "objarray",
    "必填": "否",
    "说明": "维度分组列表，展开单个粒度周期下的 1 个或多个维度的取值分布",
    "枚举": "-"
  }
]
```

">

### Body.filter_list(Array) `Object Payload`

维度筛选列表，支持对 1 个或多个维度做条件过滤

```json
[
  {
    "参数名": "dimension",
    "类型": "string",
    "必填": "是",
    "说明": "维度 id, 详见[维度定义](/minigame/dev/guide/open-ability/data-analysis.md#维度定义)"
  },
  {
    "参数名": "value",
    "类型": "string",
    "必填": "是",
    "说明": "维度的取值"
  }
]
```

">

### Body.group_list(Array) `Object Payload`

维度分组列表，展开单个粒度周期下的 1 个或多个维度的取值分布

```json
[
  {
    "参数名": "dimension",
    "类型": "string",
    "必填": "是",
    "说明": "维度 id, 详见[维度定义](/minigame/dev/guide/open-ability/data-analysis.md#维度定义)"
  },
  {
    "参数名": "value",
    "类型": "string",
    "必填": "是",
    "说明": "维度的取值"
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
    "说明": "错误码(失败时才返回该字段)"
  },
  {
    "参数名": "errmsg",
    "类型": "string",
    "说明": "错误信息(失败时才返回该字段)"
  },
  {
    "参数名": "data_list",
    "类型": "objarray",
    "说明": "数据列表"
  }
]
```

">

### Res.data_list(Array) `Object Payload`

数据列表

```json
[
  {
    "参数名": "timestamp",
    "类型": "number",
    "说明": "数据时间戳"
  },
  {
    "参数名": "time_label",
    "类型": "string",
    "说明": "数据时间标签"
  },
  {
    "参数名": "group_dimension_list",
    "类型": "objarray",
    "说明": "维度取值分布列表"
  },
  {
    "参数名": "metric_value",
    "类型": "number",
    "说明": "指标数值，当数据存在时该字段存在"
  }
]
```

__group_dimension_list">

### Res.data_list(Array).group_dimension_list `Object Payload`

维度取值分布列表

```json
[
  {
    "参数名": "value",
    "类型": "string",
    "说明": "维度取值"
  },
  {
    "参数名": "label",
    "类型": "string",
    "说明": "维度标签"
  }
]
```

## 4. 枚举信息

### Body.granularity `Enum`

时间粒度

```json
[
  {
    "枚举值": "1",
    "枚举解释": "1 分钟",
    "最低版本": ""
  },
  {
    "枚举值": "5",
    "枚举解释": "5 分钟",
    "最低版本": ""
  },
  {
    "枚举值": "60",
    "枚举解释": "1 小时",
    "最低版本": ""
  },
  {
    "枚举值": "24",
    "枚举解释": "自然天",
    "最低版本": ""
  },
  {
    "枚举值": "7",
    "枚举解释": "自然周",
    "最低版本": ""
  },
  {
    "枚举值": "30",
    "枚举解释": "自然月",
    "最低版本": ""
  }
]
```

## 5. 注意事项

本接口无特殊注意事项

## 6. 代码示例

本接口无代码示例

## 7. 错误码

以下是本接口的错误码列表，其他错误码可参考 [通用错误码](/doc/oplatform/developers/errCode/README.md)；调用接口遇到报错，可使用官方提供的 [API 诊断工具](https://developers.weixin.qq.com/console/devtools/debug?utm_source=api_errcode) 辅助定位和分析问题。

```json
[
  {
    "错误码": "-10094011",
    "错误描述": "接口访问频率限制"
  },
  {
    "错误码": "-1",
    "错误描述": "系统错误"
  },
  {
    "错误码": "0",
    "错误描述": "请求成功"
  },
  {
    "错误码": "61552",
    "错误描述": "指标无效"
  },
  {
    "错误码": "61553",
    "错误描述": "粒度无效"
  },
  {
    "错误码": "61554",
    "错误描述": "时间范围无效"
  },
  {
    "错误码": "61555",
    "错误描述": "维度无效"
  },
  {
    "错误码": "61556",
    "错误描述": "维度重复"
  },
  {
    "错误码": "61557",
    "错误描述": "当前指标不支持该粒度"
  },
  {
    "错误码": "61558",
    "错误描述": "指标已废弃"
  },
  {
    "错误码": "61559",
    "错误描述": "指标不支持查询分布"
  }
]
```

## 8. 适用范围

本接口支持「小游戏」账号类型调用。其他账号类型如无特殊说明，均不可调用。
