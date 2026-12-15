# wx.onWindowResize(function listener)

> 基础库 2.3.0 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __小程序插件__：不支持
>
> __微信 Windows 版__：支持
>
> __微信 Mac 版__：支持
>
> __微信 鸿蒙 OS 版__：支持

## 功能描述

监听窗口尺寸变化事件

## 参数

### function listener

窗口尺寸变化事件的监听函数

#### 参数

##### Object res


```json
[
  {
    "属性": "size",
    "类型": "Object",
    "说明": "",
    "子项": [
      {
        "结构属性": "windowWidth",
        "类型": "number",
        "说明": "变化后的窗口宽度，单位 px"
      },
      {
        "结构属性": "windowHeight",
        "类型": "number",
        "说明": "变化后的窗口高度，单位 px"
      }
    ]
  }
]
```
