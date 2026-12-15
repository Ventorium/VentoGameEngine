# wx.setDeviceOrientation(Object object)

> 基础库 2.26.0 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __以 [Promise 风格](/miniprogram/dev/framework/app-service/api.md#异步-API-返回-Promise) 调用__：不支持
>
> __微信 Windows 版__：支持
>
> __微信 Mac 版__：支持
>
> __微信 鸿蒙 OS 版__：支持

## 功能描述

切换横竖屏。接口调用成功后会触发 wx.onDeviceOrientationChange 事件

## 参数

### Object object


```json
[
  {
    "属性": "value",
    "类型": "string",
    "默认值": "",
    "必填": "是",
    "说明": "表示切换为横屏还是竖屏",
    "子项": [
      {
        "合法值": "landscape",
        "说明": "横屏"
      },
      {
        "合法值": "portrait",
        "说明": "竖屏"
      }
    ]
  },
  {
    "属性": "success",
    "类型": "function",
    "默认值": "",
    "必填": "否",
    "说明": "接口调用成功的回调函数"
  },
  {
    "属性": "fail",
    "类型": "function",
    "默认值": "",
    "必填": "否",
    "说明": "接口调用失败的回调函数"
  },
  {
    "属性": "complete",
    "类型": "function",
    "默认值": "",
    "必填": "否",
    "说明": "接口调用结束的回调函数（调用成功、失败都会执行）"
  }
]
```

## 注意

- PC小程序处于全屏时，无法切换横竖屏。
