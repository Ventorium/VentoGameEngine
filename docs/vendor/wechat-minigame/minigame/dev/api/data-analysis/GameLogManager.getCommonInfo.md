# Object GameLogManager.getCommonInfo()

> 基础库 3.7.4 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __微信 Windows 版__：支持
>
> __微信 Mac 版__：支持

## 功能描述

读取当前 logger 的全局 commonInfo 对象。

## 返回值

### Object

当前 logger 的全局 commonInfo 对象。

## 示例代码

```js
const logger = wx.getGameLogManager({
  commonInfo: { env: 'production' }
})
logger.getCommonInfo() // { env: 'production' }
```
