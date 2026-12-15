# Unity云测试评测标准
## 游戏类型说明

```json
[
  {
    "**分类**": "重度",
    "**定义**": "玩法较复杂，通常包含较多游戏场景或支持多人在线游戏（eg: MMO、SLG品类等）"
  },
  {
    "**分类**": "中度",
    "**定义**": "包含一定养成玩法、内置内购商城等（eg: 模拟经营、卡牌等）"
  },
  {
    "**分类**": "轻度",
    "**定义**": "仅包含简单操作、无养成体系、无内购，以休闲娱乐为主（eg: 棋牌等）"
  }
]
```

## 指标

```json
[
  {
    "**指标**": "首资源包下载耗时",
    "**定义**": "游戏首个data资源文件下载的耗时",
    "**说明**": "首资源包位于导出目录/webgl/md5.webgl.data.unityweb.bin.txt, CDN使用gzip压缩"
  },
  {
    "**指标**": "WASM代码下载耗时",
    "**定义**": "游戏代码压缩包下载的耗时",
    "**说明**": "WASM代码位于导出目录/minigame/wasmcode/md5.webgl.wasm.code.unityweb.wasm.br, CDN使用gzip压缩"
  },
  {
    "**指标**": "WASM代码编译耗时",
    "**定义**": "游戏代码压缩包编译的耗时",
    "**说明**": "WASM代码位于导出目录/minigame/wasmcode/md5.webgl.wasm.code.unityweb.wasm.br, CDN使用gzip压缩"
  },
  {
    "**指标**": "CALLMAIN耗时",
    "**定义**": "引擎和首场景(Loading)初始化的耗时",
    "**说明**": "引擎和首场景(Loading)初始化的耗时"
  },
  {
    "**指标**": "游戏初始化完成耗时",
    "**定义**": "引擎和首场景完成，出现首个业务场景的耗时",
    "**说明**": "引擎和首场景完成，出现首个业务场景的耗时"
  }
]
```

## 代码与资源体积

```json
[
  {
    "**能力**": "首资源包(gzip压缩后)",
    "**下载量**": "<5MB"
  },
  {
    "**能力**": "WASM代码(br压缩后)",
    "**下载量**": "<5MB"
  },
  {
    "**能力**": "核心玩法资源",
    "**下载量**": "<30MB"
  }
]
```

[//]: # (评测标准更新时间：2025-06-16)
## iOS性能评测标准
### 启动性能
![](https://res8.wxqcloud.qq.com.cn/wxdoc/b7f42509-1dc8-42b4-a952-68af7ffffdaa.png)

### 运行性能
![](https://res8.wxqcloud.qq.com.cn/wxdoc/f196312e-33f5-4bbb-beba-efce0f8df7a0.png)

## Android性能评测标准
### 启动性能
![](https://res8.wxqcloud.qq.com.cn/wxdoc/d4e8424f-f79b-44fb-8e3e-ad69c0e2425a.png)

### 运行性能
![](https://res8.wxqcloud.qq.com.cn/wxdoc/a60be6a9-e0a4-46f2-bd0e-c5c6a8b4218a.png)
