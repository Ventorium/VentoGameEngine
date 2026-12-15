# [OpenDataContext](/minigame/dev/api/open-api/context/OpenDataContext) wx.getOpenDataContext(Object object)

> 基础库 1.9.92 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __微信 鸿蒙 OS 版__：支持

## 功能描述

获取开放数据域

## 参数

### Object object


```json
[
  {
    "属性": "sharedCanvasMode",
    "类型": "String",
    "默认值": "offscreenCanvas",
    "必填": "否",
    "说明": "共享画布类型，有效值为 offscreenCanvas 和 screenCanvas，默认为 offscreenCanvas。区别： offscreenCanvas 模式下，sharedCanvas 绘制完后需要渲染到主屏；screenCanvas 模式下，sharedCanvas 为独立渲染，并且本身已经上屏。",
    "子项": [
      {
        "合法值": "offscreenCanvas",
        "说明": "sharedCanvas 绘制完后需要渲染到主屏"
      },
      {
        "合法值": "screenCanvas",
        "说明": "sharedCanvas 独立渲染，并且本身已经上屏"
      }
    ]
  }
]
```

## 返回值

### [OpenDataContext](/minigame/dev/api/open-api/context/OpenDataContext)
