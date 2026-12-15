# VKCamera

> 基础库 2.20.0 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

相机对象

## 属性

### Float32Array transform

相机原始的Pose矩阵

### Float32Array viewMatrix

视图矩阵

### Float32Array intrinsics

> 基础库 2.22.0 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

相机内参，只有 v2 版本支持

## 方法

### [Float32Array VKCamera.getProjectionMatrix(number near, number far)](/minigame/dev/api/ai/visionkit/VKCamera.getProjectionMatrix)

获取投影矩阵
