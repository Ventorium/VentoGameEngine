# GameServerManager.onStateUpdate(function listener)

> 基础库 2.9.4 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __微信 鸿蒙 OS 版__：支持

## 功能描述

监听好友在线状态变更（该接口需要在开放数据域使用）

## 参数

### function listener

的监听函数

#### 参数

##### Object res


```json
[
  {
    "属性": "res",
    "类型": "Object",
    "说明": "",
    "子项": [
      {
        "结构属性": "userState",
        "类型": "string",
        "说明": "该玩家的自定义状态信息"
      },
      {
        "结构属性": "sysState",
        "类型": "number",
        "说明": "系统状态，0 掉线 1 在线"
      },
      {
        "结构属性": "openId",
        "类型": "string",
        "说明": "好友 openId"
      }
    ]
  }
]
```
