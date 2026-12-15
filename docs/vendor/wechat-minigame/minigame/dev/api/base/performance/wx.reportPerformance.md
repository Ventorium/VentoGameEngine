# wx.reportPerformance(Number id, Number value, String|Array dimensions)

> 基础库 2.9.2 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __小程序插件__：支持，需要小程序基础库版本不低于 [2.9.3](/miniprogram/dev/framework/compatibility.md)
>
> __微信 鸿蒙 OS 版__：支持

> 相关文档: [小程序测速](/miniprogram/analysis/wedata/data/performancetest.md)

## 功能描述

小程序测速上报。使用前，需要在小程序管理后台配置。

## 参数

### Number id

指标 id

### Number value

需要上报的数值

### String|Array dimensions

自定义维度 (选填)

## 示例代码

```js
wx.reportPerformance(1101, 680)
wx.reportPerformance(1101, 680, 'custom')
```
