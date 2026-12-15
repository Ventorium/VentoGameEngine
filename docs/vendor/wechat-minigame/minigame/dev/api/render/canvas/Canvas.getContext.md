# [RenderingContext](/minigame/dev/api/render/canvas/RenderingContext) Canvas.getContext(string contextType)

> 基础库 2.7.0 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __小程序插件__：支持

> 相关文档: [画布指南](/miniprogram/dev/framework/ability/canvas.md)、[canvas 组件介绍](/miniprogram/dev/component/canvas.md)

## 功能描述

该方法返回 Canvas 的绘图上下文

## 参数

### string contextType

上下文类型

**contextType 的合法值**

| 值 | 说明 | 最低版本 |
| -- | ---- | ---- |
| 2d | 2d 绘图上下文 |  |
| webgl | webgl 绘图上下文 |  |
| webgl2 | webgl2 绘图上下文 | [2.24.0](/miniprogram/dev/framework/compatibility.md) |

## 返回值

### [RenderingContext](/minigame/dev/api/render/canvas/RenderingContext)

支持获取 2D 和 WebGL 绘图上下文
