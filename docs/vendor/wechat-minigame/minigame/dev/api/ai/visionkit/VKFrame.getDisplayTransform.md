# Float32Array VKFrame.getDisplayTransform()

> 基础库 2.20.0 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __小程序插件__：支持，需要小程序基础库版本不低于 [2.20.0](/miniprogram/dev/framework/compatibility.md)

## 功能描述

获取纹理调整矩阵。默认获取到的纹理是未经裁剪调整的纹理，此矩阵可用于在着色器中根据帧对象尺寸对纹理进行裁剪。

## 返回值

### Float32Array

纹理调整矩阵
