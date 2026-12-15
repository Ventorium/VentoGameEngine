# 获取用户标签 getUserLabel

> 原接口继续服务，[点击了解详情](https://docs.qq.com/doc/DQmRiWXhPcXFtRGtm)。建议切换下文的新接口，

接口应在**服务器端**调用，不可在前端（小游戏、网页、App 等）直接调用，避免 access\_token 与业务数据外泄。**调用时机**看完广告延迟30s。

小游戏可通过本接口查询指定用户的商业化标签，用于潜力系数分档、广告策略与用户价值分层等场景。目前支持 iaa\_feature 与 iaa\_feature\_v2 两类标签。

### 各个预测档位对应的潜力参考系数

**value 用户潜力系数分档**  查询时，按当日0点至今累计数据进行预测  当日0点至今潜力系数均值  value=0-500，潜力系数0-5000（value=跨度+1，潜力系数+10），value=501，潜力系数>5000。

**value2 用户总价值系数分档**  查询时，按当日0点至今累计数据进行预测  当日0点至今总价值系数  value2=0-500，总价值系数0-5000（value2=跨度+1，总价值系数+10），value2=501，总价值系数>5000 

**labelld：‘iaa_feature'** 在查询时，近30min数据预测

**labelld：‘iaa_feature_v2'** 在查询时，按当日0点至今累计数据进行预测

**前置条件：务必开通后才能调用接口！**

* 游戏已授权开通小游戏数据接口服务

|  |
| --- |
| 微信公众平台（MP） ——>游戏能力地图 ——>数据接口服务——>授权开通 |

## 1. 快速接入

1. 确认小游戏已开通「小游戏数据接口服务」权限（未开通会返回无权限错误）。
2. 在服务端获取接口调用凭证 access\_token。
3. 以用户在本小游戏下的 openid、label\_id 与 report\_data（必填）发起 POST 请求，解析返回体中的对应对象。

## 2. 调用方式

### HTTPS 调用

* 请求方式：POST
* 请求地址：https://api.weixin.qq.com/wxa/game/datacube/get\_user\_label?access\_token=ACCESS\_TOKEN
* 内容类型：application/json

### 云调用

暂不支持。

### 第三方调用

暂不支持。

## 3. 请求参数

### Query String 参数

|  |  |  |  |
| --- | --- | --- | --- |
| 参数名 | 类型 | 必填 | 说明 |
| access\_token | string | 是 | 接口调用凭证 |

### Request Payload

|  |  |  |  |
| --- | --- | --- | --- |
| 参数名 | 类型 | 必填 | 说明 |
| openid | string | 是 | 用户在该小游戏下的 openid，必须与 access\_token 对应的小游戏一致 |
| label\_id | string | 是 | 标签 ID，可选值见下表 |
| report\_data | string | 是 | 用户当日累计广告行为数据，需先 JSON 序列化为字符串（不要传 object），字段见下方「report\_data 字段」。未传或字段不全返回 -10000400 |

### label\_id 可选值

|  |  |
| --- | --- |
| 值 | 说明 |
| iaa\_feature | 用户潜力系数分档，按近 30 分钟数据计算 |
| iaa\_feature\_v2 | 用户潜力系数分档及总价值系数分档，按当日 0 点至今累计数据计算 |

### report\_data 字段

report\_data 的 4 个字段均为必填，缺任意一个都会直接返回参数错误（-10000400）。按广告位类型上报**用户当日累计值**：例如「复活」为一类，则上报用户当天所有复活类广告的点击次数与看完次数。

|  |  |  |  |
| --- | --- | --- | --- |
| 字段 | 类型 | 必填 | 说明 |
| gift\_scene | string | 是 | 广告触发场景，如玩法单局内、局外签到、局外数值养成等 |
| gift\_name | string | 是 | 广告设计点，如单局内的复活卡、刷新卡，单局外养成资源等 |
| gift\_value | number | 是 | 用户当日累计点击该广告位的次数（点击按钮即计 1 次，无论是否成功拉起广告） |
| gift\_value\_success | number | 是 | 用户当日累计成功看完广告的次数 |

序列化后示例：

|  |
| --- |
| **json**  "{\"gift\_scene\":\"复活\",\"gift\_name\":\"复活卡\",\"gift\_value\":5,\"gift\_value\_success\":2}" |

## 4. 返回参数

### Response Payload

|  |  |  |
| --- | --- | --- |
| 参数名 | 类型 | 说明 |
| errcode | number | 错误码，0 表示成功 |
| errmsg | string | 错误信息，成功时为 success |
| iaa\_feature | object | 当 label\_id 为 iaa\_feature 时返回 |
| iaa\_feature\_v2 | object | 当 label\_id 为 iaa\_feature\_v2 时返回 |

一次请求只会返回与本次 label\_id 对应的那一个对象，另一个不会出现。

### iaa\_feature 对象

|  |  |  |
| --- | --- | --- |
| 参数名 | 类型 | 说明 |
| value | number | 潜力系数分档，取值 0～30，越大表示预测用户潜力越高 |

### iaa\_feature\_v2 对象

|  |  |  |
| --- | --- | --- |
| 参数名 | 类型 | 说明 |
| value | number | 潜力系数分档，取值 0～501：0～500 每档对应潜力系数 +10，501 表示潜力系数 > 5000 |
| value2 | number | 总价值系数分档，取值 0～501：0～500 每档对应总价值系数 +10，501 表示总价值系数 > 5000 |

value 返回 0 有两种情况：① 用户潜力低，可在广告曝光积累后再查询；② 用户处于对照组，平台不下发 value 预测（此时 value2 仍正常返回）。

## 5. 代码示例

### 5.1 请求示例（iaa\_feature）

```json
{ 
  "openid": "OPENID",  
  "label_id": "iaa_feature", 
  "report_data": "{\"gift_scene\":\"复活\",\"gift_name\":\"复活卡
  \",\"gift_value\":5,\"gift_value_success\":2}"
}
```

### 5.2 返回示例（iaa\_feature）

```json
{ 
  "errcode": 0,
  "errmsg": "success",
  "iaa_feature": { 
    "value": 3
  }
}
```

### 5.3 请求示例（iaa\_feature\_v2）

```json
{
  "openid": "OPENID", 
  "label_id": "iaa_feature_v2",  
  "report_data": "{\"gift_scene\":\"复活\",\"gift_name\":\"复活卡
  \",\"gift_value\":5,\"gift_value_success\":2}"
}
```
### 5.4 返回示例（iaa\_feature\_v2）

```json
{ 
  "errcode": 0,
  "errmsg": "success", 
  "iaa_feature_v2": {
    "value": 3,   
    "value2": 128
  }
}
```

| 示例中的数值仅作格式示意，非真实数据。 |

### 5.5 cURL

```bash
curl -s -X POST \  
"https://api.weixin.qq.com/wxa/game/datacube/get_user_label?access_token=ACCESS_TOKEN" \ 
-H "Content-Type: application/json" \
-d '{"openid":"OPENID","label_id":"iaa_feature_v2","report_data":"{\"gift_scene\":\"复活\",\"gift_name\":\"复活卡\",\"gift_value\":5,\"gift_value_success\":2}"}'
```

### 5.6 Node.js

```javascript
const https = require('https');

// reportData: { gift_scene, gift_name, gift_value, gift_value_success }，四个字段均必填async function getUserLabel(accessToken, openid, reportData, labelId =
'iaa_feature_v2') {
// report_data 需序列化为字符串 
  const body = JSON.stringify({ openid, label_id: labelId, report_data: 
    JSON.stringify(reportData) });  
const url = 
  `https://api.weixin.qq.com/wxa/game/datacube/get_user_label?access_token=${accessToken}`;

  return new Promise((resolve, reject) => { 
    const req = https.request(url, {   
      method: 'POST',      
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },  
    }, (res) => {   
      let data = '';     
      res.on('data', (chunk) => { data += chunk; });     
      res.on('end', () => {    
        try { resolve(JSON.parse(data)); } catch (e) { reject(e); }     
      });
    });  
    req.on('error', reject); 
    req.write(body);
    req.end();
  });
}
// 使用：务必判断 errcode，不要只靠字段是否存在
const res = await getUserLabel(process.env.ACCESS_TOKEN, 'OPENID', {
  gift_scene: '复活', 
  gift_name: '复活卡', 
  gift_value: 5,
  gift_value_success: 2,
});
if (res.errcode !== 0) { 
  console.error('getUserLabel failed', res.errcode, res.errmsg);

} else { 
  const { value, value2 } = res.iaa_feature_v2;  
  console.log(value, value2);
}

```

### 5.7 Python

```python
import json
import os
import requests

def get_user_label(openid: str, report_data: dict, label_id: str = "iaa_feature_v2") -> dict:    # report_data 四个字段均必填：gift_scene / gift_name / gift_value / gift_value_success   
  url = "https://api.weixin.qq.com/wxa/game/datacube/get_user_label"
  params = {"access_token": os.environ["ACCESS_TOKEN"]}  
  payload = {    
    "openid": openid,     
    "label_id": label_id,      
    "report_data": json.dumps(report_data, ensure_ascii=False),  # 需序列化为字符串  
  }   
  resp = requests.post(url, params=params, json=payload, timeout=3)  
  resp.raise_for_status()   
  return resp.json()

  result = get_user_label("OPENID", { 
    "gift_scene": "复活", 
    "gift_name": "复活卡",    
    "gift_value": 5, 
    "gift_value_success": 2,
  })
  if result.get("errcode") != 0: 
    raise RuntimeError(f"{result.get('errcode')} {result.get('errmsg')}")
    print(result["iaa_feature_v2"])
```

## 6. 错误码

本接口相关错误码如下，其余可参考官方通用错误码。

|  |  |  |
| --- | --- | --- |
| 错误码 | 错误描述 | 解决方案 |
| 0 | success | 调用成功 |
| -10000400 | invalid params | 参数错误：openid 为空或无法解析；label\_id 不是 iaa\_feature / iaa\_feature\_v2；report\_data 未传、不是合法 JSON 字符串，或缺少 gift\_scene / gift\_name / gift\_value / gift\_value\_success 任一字段。更正后重试 |
| -10000401 | no privileges | 无权限：小游戏未开通「小游戏数据接口服务」，或 openid 不属于当前小游戏，请核对后重试 |
| -10232001 | rate limit | 调用频率超限：请降低调用频率，建议服务端加本地缓存与退避重试 |

## 7. 注意事项

1. 调用前需确保小游戏已开通「小游戏数据接口服务」权限，未开通将返回无权限错误。
2. 只能查询本小游戏的用户，传入其他游戏的 openid 将返回无权限错误。
3. 本接口有调用频率限制，超限返回 -10232001，请降低调用频率，建议服务端加本地缓存与退避重试。
4. report\_data 为必填且需回传真实的当日累计数据，用于保证模型预测效果；未传或字段不全直接返回 -10000400。

## 8. 适用范围

|  |  |
| --- | --- |
| 账号类型 | 是否可调用 |
| 小程序 | 否 |
| 小游戏 | 是 |

未在上表中明确声明可调用的账号类型，均不可调用本接口。
