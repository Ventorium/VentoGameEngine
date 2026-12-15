# Promise GameServerManager.uploadFrame(object object)

> __以 [Promise 风格](/miniprogram/dev/framework/app-service/api.md#异步-API-返回-Promise) 调用__：不支持

## 功能描述

上传游戏帧

## 参数

### object object

| 属性 | 类型 | 默认值 | 必填 | 说明 |
| ---- | ---- | ------ | -------- | ---- |
| actionList | Array.<string>/Array.<ArrayBuffer> |  | 是 | 指令数组，每一项的类型必须与配置项 `lockStepOption.dataType` 一致 |
| success | function |  | 否 | 接口调用成功的回调函数 |
| fail | function |  | 否 | 接口调用失败的回调函数 |
| complete | function |  | 否 | 接口调用结束的回调函数（调用成功、失败都会执行） |

## 返回值

### Promise

调用结果返回的 Promise，resolve/reject 回调结果对应 success/fail。
