# wx.getExtConfig(Object object)

> 基础库 1.1.0 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __以 [Promise 风格](/miniprogram/dev/framework/app-service/api.md#异步-API-返回-Promise) 调用__：支持
>
> __小程序插件__：不支持
>
> __微信 Windows 版__：支持
>
> __微信 Mac 版__：支持

## 功能描述

获取[第三方平台](/minigame/dev/devtools/ext.md)自定义的数据字段。

## 参数

### Object object

| 属性 | 类型 | 默认值 | 必填 | 说明 |
| ---- | ---- | ------ | -------- | ---- |
| success | function |  | 否 | 接口调用成功的回调函数 |
| fail | function |  | 否 | 接口调用失败的回调函数 |
| complete | function |  | 否 | 接口调用结束的回调函数（调用成功、失败都会执行） |

#### object.success 回调函数
##### 参数

###### Object res

| 属性 | 类型 | 说明 |
| ---- | ---- | ---- |
| extConfig  | Object | 第三方平台自定义的数据 |

## Tips

1. 本接口暂时无法通过 [wx.canIUse](/miniprogram/dev/api/base/wx.canIUse.md) 判断是否兼容，开发者需要自行判断 [wx.getExtConfig](/minigame/dev/api/ext/wx.getExtConfig) 是否存在来兼容

```js
if (wx.getExtConfig) {
  wx.getExtConfig({
    success (res) {
      console.log(res.extConfig)
    }
  })
}
```
