## Perfstream 的小游戏分析能力

Perfstream 的小游戏连接可以帮助你获取到更多小游戏平台数据、引擎数据，并支持进行更多平台调试功能

## 如何配置小游戏连接

可以使用一键解决连接配置问题的脚本，如下：

```python3
python3 ./apply_plugin.py <minigame目录路径>
```

[为项目引入小游戏插件的python脚本-链接](https://res.wx.qq.com/op_res/vBhb3S0cFsHGp6HK1RCm82oZgboBkzscF9c2Wqi14B3rJFlTd8zZIRDxKqqtyvtqmOkd34kX6XpsdqFbmCrw3g)

```node
node ./apply_plugin.mjs <minigame目录路径>
```

[为项目引入小游戏插件的node脚本-链接](https://res.wx.qq.com/op_res/mTK1RYwYMKaeZAr5g8y7CwWmb7h_0R62_STIX4Ei7oAZIMdDnO7z4VlRUS9PK1QOzbB46e34bUjJFO1vS4C_pw)

该脚本会为小游戏项目引入额外的调试插件，修改项目JS代码，建议只在开发调试环境使用，应用后重新出包、运行即可

注：进行小游戏连接依然需要设备和Perfstream应用处于同一网络环境下（公司内网可能存在拦截，建议使用个人热点）

注：由于会修改JS代码，请在使用前先备份工程

## 小游戏平台数据（部分）

| 指标类别          | 指标内容                                                                      | 描述               |
| ----------------- | ----------------------------------------------------------------------------- | ------------------ |
| WASM内存          | totalHeapMemory, dynamicMemory, unAllocatedMemory                             | -                  |
| Unity内存         | monoHeapReserved, monoHeapUsed, nativeReserved, nativeAllocated, nativeUnused | Mono与Native内存   |
| Unity渲染         | setPassCalls, drawCalls, vertices, trianglesCount                             | 场景渲染调用与面数 |
| Unity Assetbundle | numberInMemory, numberOnDisk, sizeInMemory, sizeOnDisk                        | AB包               |

## 平台调试能力

| 能力            | 说明                      | 相关链接                                                                                                                       |
| --------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| CPUProfile 采集 | 可展示主线程CPU侧逻辑堆栈 | [CPU Profile 支持](/minigame/dev/devtools/profile.md)                                                                                                    |
| 截帧            | 截帧后保存.rdc文件在设备  | [截帧版客户端（会覆盖手机的微信应用）](https://developers.weixin.qq.com/community/minihome/doc/000a42661b8740c06d5555a6466c01) |
| 内存快照        | -                         | -                                                                                                                              |

## 想配置更丰富的调试能力？

如果你希望尝试更多JS小游戏调试功能，可以使用本脚本，在该脚本的目录执行：

```node
node ./apply_fulldebug.mjs <小游戏目录> --full-stack
```

[小游戏调试-node脚本-链接](https://res.wx.qq.com/op_res/mTK1RYwYMKaeZAr5g8y7Cws_Ql57YAWO6IWmMOLp-5SPsF4WmZqLFNBwbLxA0DV4hwXbBJs6q8PfprHz1M9BvA)

该功能可以支持：

1. 查看到更多 unity native内存信息

![](https://res8.wxqcloud.qq.com.cn/wxdoc/d4b5c290-2aae-4935-aed7-a093014985d3.png)

2. 小游戏连接功能中的 内存快照 功能，支持查看到unity native 分配的完整堆栈

![](https://res8.wxqcloud.qq.com.cn/wxdoc/46b04ba3-991e-4045-a9dc-4b432dcc5fb0.png)
![](https://res8.wxqcloud.qq.com.cn/wxdoc/e178965e-6074-4a3b-b6ff-4cccc5faf632.png)

该功能本质是修改JS小游戏代码包，注入调试功能，功能会在后续不断丰富

注：使用前记得先备份工程
