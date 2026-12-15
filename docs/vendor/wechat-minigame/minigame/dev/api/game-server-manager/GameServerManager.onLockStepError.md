# GameServerManager.onLockStepError(function listener)

> 基础库 2.11.2 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

## 功能描述

监听帧同步出错

## 参数

### function listener

的监听函数

#### 参数

##### Object res

| 属性 | 类型 | 说明 |
| ---- | ---- | ---- |
| errCode  | number | 错误码 |
| errMsg  | string | 错误原因 |
