# RankManager.abort(Object params)

> 基础库 3.14.2 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __以 [Promise 风格](/miniprogram/dev/framework/app-service/api.md#异步-API-返回-Promise) 调用__：不支持

## 功能描述

中途退出擂台赛。若擂台赛进行中则关闭所有相关组件。

## 参数

### Object params

入参对象（可选）

| 属性 | 类型 | 默认值 | 必填 | 说明 |
| ---- | ---- | ------ | -------- | ---- |
| success | function |  | 否 | 接口调用成功的回调函数 |
| fail | function |  | 否 | 接口调用失败的回调函数 |
| complete | function |  | 否 | 接口调用结束的回调函数（调用成功、失败都会执行） |

## 示例代码

```js
const rankManager = wx.getRankManager()
rankManager.abort({
  success: () => {
    console.log('已退出游戏')
  }
})
```
