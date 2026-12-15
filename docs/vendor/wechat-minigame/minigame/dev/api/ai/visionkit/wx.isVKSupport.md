# boolean wx.isVKSupport(string version)

> 基础库 2.22.0 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __小程序插件__：支持，需要小程序基础库版本不低于 [2.22.0](/miniprogram/dev/framework/compatibility.md)

## 功能描述

判断支持版本

## 参数

### string version

**version 的合法值**

| 值 | 说明 | 最低版本 |
| -- | ---- | ---- |
| v1 | 旧版本 |  |
| v2 | v2 版本，目前只有 iOS 基础库 2.22.0 以上支持 |  |

## 返回值

### boolean

是否支持对应版本的 vision kit

## 示例代码

```js
const isSupportV2 = wx.isVKSupport('v2')
```
