本文将指导开发者如何使用录制回放测试模式。

## 录制回放模式简介
录制回放模式可以比智能探索模式更进一步地指定测试场景。开发者可以将测试操作提前录制好，然后通过执行录制脚本来实现测试过程的回放。

## 使用流程

![](https://res8.wxqcloud.qq.com.cn/wxdoc/102f73fb-321f-4c86-b770-6a28f907632c.png)

## 使用方法

### 安装录制插件

1. 打开微信开发者工具，检查公共库版本是否在2.0.9及以上

2. 在菜单栏选择“设置-通用设置-扩展-模拟器插件”，进入插件页面

3. 添加录制插件

4. 重启微信开发者工具

### 录制测试脚本

1. 将开发者工具切换到"脚本录制小游戏模式"

![](https://res8.wxqcloud.qq.com.cn/wxdoc/48992769-5451-4709-8d91-f646f73cbf3c.png)

2. 点击"开始录制"按钮，进入录制状态

![](https://res8.wxqcloud.qq.com.cn/wxdoc/c9579f81-c3a2-4586-8631-e4832102f0c3.png)

![](https://res8.wxqcloud.qq.com.cn/wxdoc/b7685014-2245-47d8-837d-8bdede3cae2a.png)

3. 在模拟器中对游戏进行操作，所有的点击、拖动等操作都会被录制下来
> 注意：单个case操作数量最好在60步之内；对原生元素的操作无法录制，云环境中回放时会自动对原生弹框等进行处理

![](https://res8.wxqcloud.qq.com.cn/wxdoc/3df2ee7a-4d03-46a5-bc6f-32cf4abed98e.png)

4. 操作结束后，点击"结束录制"按钮

![](https://res8.wxqcloud.qq.com.cn/wxdoc/3865cb14-fc61-42f2-b42d-6c003daa7bf8.png)

5. 点击"导出录制数据"按钮，将录制数据保存为zip包

![](https://res8.wxqcloud.qq.com.cn/wxdoc/39b444da-f4a0-4b64-933a-ca72221f30d2.png)

![](https://res8.wxqcloud.qq.com.cn/wxdoc/d82b35fe-e02a-4575-aeb8-b3f624c3d1c1.png)

### 执行测试并查看结果

1. 选择“云测试服务”-->“自定义测试”，上传zip包
2. 提交测试任务
3. 查看测试结果

下图即为录制脚本在不同设备上回放的结果：

![](https://res8.wxqcloud.qq.com.cn/wxdoc/8df65cf5-d4da-4e31-a46f-0cb8b2354741.png)

### 演示视频

![](https://res.wx.qq.com/wxdoc/dist/assets/img/record_video2.5dd6311f.gif)
