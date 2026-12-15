# 优化建议
## 启动性能

```json
[
  {
    "**指标名称**": "代码包下载耗时",
    "**指标释义**": "从启动开始到代码包下载完成阶段的耗时，即主包下载耗时",
    "**优化建议**": "● **精简首包资源**：① 使用资源压缩、文件合并（小文件合并，图集等）的方式降低资源占用量 ② 减少不必要的资源，通常只保留首屏依赖的少量资源**\n\n● [分包加载](/minigame/dev/guide/base-ability/subPackage/useSubPackage.md) :减少启动时需要下载的内容（普通资源或代码）\n\n\n● [引擎插件能力](/minigame/dev/guide/base-ability/game-engine-plugin.md)：当小游戏首次启动时，如果本地已经存在同类别游戏引擎插件，可直接复用或可通过增量下载的方式快速下载（平台侧将引擎代码在客户端缓存，让不同的小游戏能够共用）\n\n\n● 微信开发者工具开启\"将 JS 代码编译成 ES5\"**：上传代码时工具会压缩和混淆 JS 代码，减小代码包体积，某些场景不适用，具体参考[代码编译](/miniprogram/dev/devtools/codecompile.md#es6-%E8%BD%AC-es5)"
  },
  {
    "**指标名称**": "游戏代码注入耗时",
    "**指标释义**": "game.js注入的耗时",
    "**优化建议**": "● **减少初始代码大小**"
  },
  {
    "**指标名称**": "首屏渲染耗时",
    "**指标释义**": "从游戏代码注入完成到首帧开始渲染的耗时，首屏渲染准备阶段主要包含文件下载、文件处理两个部分",
    "**优化建议**": "● **降低首屏渲染所需要资源**：降低首屏的初始业务代码逻辑与资源（初始画面的资源不建议从远程CDN获取），尽量将资源置于首包内**\n \n● 尽快渲染**：缩短业务代码注入完成到首屏渲染指令的时间 ①减少初始代码大小，降低代码注入时间 ②简化首屏逻辑，如不依赖第三方引擎进行轻量渲染\n\n\n● [封面图插件](/minigame/dev/guide/performance/perf-action-start-loading-plugin.md)：游戏首包仅绘制一张最简单的静态图，玩家能够在最短的时间内看到游戏元素进而提升游戏的启动留存"
  },
  {
    "**指标名称**": "游戏可交互耗时",
    "**指标释义**": "从首帧开始渲染到开发者调用wx.reportScene({sceneId: 7})的总耗时，可参考[启动场景上报分析](/minigame/dev/guide/performance/perf-action-start-reportScene.md)",
    "**优化建议**": "● [并行下载能力](/minigame/dev/guide/performance/perf-action-start-parallel-download.md)：对于使用了代码分包能力的小游戏，可以考虑在启动流程中使用网络I/O去提前下载游戏所需要的代码分包资源，仅限 **正式版** 小游戏"
  },
  {
    "**指标名称**": "总启动耗时",
    "**指标释义**": "从启动游戏到首帧开始渲染的总耗时",
    "**优化建议**": "● **参考上述优化建议**"
  }
]
```

## 运行性能

```json
[
  {
    "**指标名称**": "CPU",
    "**指标释义**": "小游戏运行程序占用的CPU资源",
    "**优化建议**": "● GPU分担：在CPU出现瓶颈而GPU较为空闲时，可以采用GPU进行分担，比如GPU骨骼动画、GPU粒子等**\n\n● 图集合并**：合成图集时可以一定程度上减少整体游戏包体，并且有利于引擎进行批次优化，降低CPU处理时间**\n\n● 定位内存泄漏**：如果存在持续过度的增长，游戏有可能存在内存泄漏的情况，可以通过运行的截图定位具体哪个场景疑似存在着内存泄漏**\n\n● CpuProfile分析**：提交云测试时勾选日志选项\"导出CPU Profile\"，在\"详细报告\"->\"运行性能\"->\"CPU图表\"->\"展开详细数据\"，找到具体耗时过长的函数，并进行优化**\n\n● CPU图表定位**：通过截图查看整个CPU占用峰值所在场景，通过优化处理逻辑减少CPU占用"
  },
  {
    "**指标名称**": "内存",
    "**指标释义**": "小游戏进程所占总内存",
    "**优化建议**": "● [纹理压缩](/minigame/dev/guide/performance/perf-action-texture-compression.md)：专为在计算机图形渲染系统中存储纹理而使用的图像压缩技术**\n\n● 减少垃圾回收**：减少对象的临时创建，垃圾回收本身也会对CPU造成压力**\n\n● 使用**[work](/miniprogram/dev/framework/workers.md)：一些异步处理的任务，可以放置于work中运行，待运行结束后，再把结果返回到小程序主线程**\n\n● 内存图表定位**：通过截图查看整个内存占用峰值所在场景，通过优化处理逻辑减少内存占用**\n\n● 内存快照**：能够查看到js内存"
  },
  {
    "**指标名称**": "FPS",
    "**指标释义**": "每秒渲染帧数",
    "**优化建议**": "● **限制帧率**：FPS游戏可用[wx.setPreferredFramesPerSecond](/minigame/dev/api/render/frame/wx.setPreferredFramesPerSecond.md)限制帧率避免设备发烫问题**\n                 \n● FPS图表定位**：根据关键帧对应时间点的截图，定位对应游戏场景以及DrawCall次数、顶点数和三角形面数，通过优化该场景的代码减少该场景掉帧情况的发生"
  },
  {
    "**指标名称**": "Stutter",
    "**指标释义**": "卡顿率，测试过程中卡顿时长的占比",
    "**优化建议**": ""
  },
  {
    "**指标名称**": "DrawCall",
    "**指标释义**": "调用图形绘制接口的次数",
    "**优化建议**": "● **渲染合批**：将一些使用相同材质的物体模型合并成一个模型，或游戏引擎工具在处理渲染队列时进行渲染批次优化，降低DrawCall的数量"
  },
  {
    "**指标名称**": "其他",
    "**指标释义**": "",
    "**优化建议**": "● **降低模型复杂度**：评测不同机型能处理的模型定点数、面数的上限，使用LOD技术或在低端设备降低模型精度来提升游戏流畅程度**\n\n● 混合渲染**：开放数据域请使用[混合渲染模式](/minigame/dev/guide/performance/perf-action-render-bind.md)加快渲染效率**\n\n● 垃圾回收**：通过调用[wx.triggerGC()](/minigame/dev/api/base/performance/wx.triggerGC.md)方法，可以加快触发回收JavaScript中没有引用的Canvas、Image，释放对应的实际纹理储存\n\n\n● [高性能模式](/minigame/dev/guide/performance/perf-high-performance.md)：在高性能模式下， 性能提升显著"
  }
]
```

## 网络性能

```json
[
  {
    "**指标名称**": "wx.downloadFile失败率",
    "**异常原因**": "● **失败定位**：可在\"详细报告\"->\"网络性能\"中查看具体的失败请求详情**\n\n● 日志定位**：可在\"详细报告\"中下载\"Console日志\"查看具体原因",
    "**优化建议**": "● 在微信公众平台中\"开发\"->\"开发管理\"->\"开发设置\"->\"服务器域名\"加上对应的 dowloadFile/requests/uploadFile/socket 合法域名"
  },
  {
    "**指标名称**": "wx.request失败率",
    "**异常原因**": "",
    "**优化建议**": ""
  },
  {
    "**指标名称**": "wx.uploadFile失败率",
    "**异常原因**": "",
    "**优化建议**": ""
  },
  {
    "**指标名称**": "wx.sendSocketMessage失败率",
    "**异常原因**": "",
    "**优化建议**": ""
  }
]
```

## 兼容性

```json
[
  {
    "主要问题": "游戏出现黑屏",
    "异常原因": "● **黑屏定位**：可在\"详细报告\"->\"兼容性\"中查看具体的黑屏截图信息**\n\n● 内存异常****\n                 \n● CPU异常**",
    "优化建议": "● 可参考内存/CPU优化建议"
  },
  {
    "主要问题": "游戏出现JSError",
    "异常原因": "● **JSError定位**：可在\"详细报告\"->\"兼容性\"中查看具体的JSError详情",
    "优化建议": "● 如果开发者使用引擎工具生成[SourceMap](/miniprogram/dev/framework/usability/sourceMap.md)，并在开发者工具上传，则可直接定位到源文件报错位置"
  },
  {
    "主要问题": "小游戏打开失败",
    "异常原因": "● 未设置体验版\n\n\n● 跑云测试过程中切换或取消体验版版本",
    "优化建议": "● 设置体验版\n\n\n● 如果使用体验版跑测，请确保跑测过程中未操作取消体验版或切换体验版；如果使用开发版跑测，请确保跑测过程中未更新开发版"
  }
]
```

## 其他

```json
[
  {
    "主要问题": "用例执行失败",
    "异常原因": "● 自定义脚本代码有误\n\n\n● 可在\"详细报告\"中下载\"Console日志\"查看具体原因",
    "优化建议": "● 根据Console日志的报错信息，修改自定义脚本"
  },
  {
    "主要问题": "用例执行超时",
    "异常原因": "● 自定义脚本用例过长，用例还未执行结束，但云测试已达到最大执行时长",
    "优化建议": "● 提交测试时，测试时长选择完整模式\n\n\n● 精简用例内容"
  },
  {
    "主要问题": "小游戏卡Unity Loading页",
    "异常原因": "● Loading页提示\"资源下载失败\"\n\n\n● Loading页长时间未加载完\n\n                 \n● 可在\"详细报告\"中下载\"Console日志\"查看具体原因\n\n                 \n● 极少可能是设备问题（设备网络问题/设备性能问题）",
    "优化建议": "● MP后台\"开发\"->\"开发管理\"->\"开发设置\"->\"服务器域名\"->\"downloadFile合法域名\"中加上资源域名，微信开发者工具\"详情\"->\"本地设置\"中设置取消勾选\"不校验合法域名\"，然后重新上传体验版\n\n\n● 如果只有个别设备出现此问题，可能是设备问题，需云测试服务人员关注"
  },
  {
    "主要问题": "设备异常",
    "异常原因": "● 设备原因",
    "优化建议": "● 无需开发者修改，云测试服务人员关注"
  },
  {
    "主要问题": "服务异常",
    "异常原因": "● 体验版问题\n\n          \n● 为授权给第三方的小程序\n\n          \n● 服务问题",
    "优化建议": "● 如果使用体验版跑测，请确保跑测过程中未操作取消体验版或切换体验版；如果使用开发版跑测，请确保跑测过程中未更新开发版\n\n          \n● 如果是授权给第三方的小程序，需先解除授权后，才可正常使用体验版。扫码登录微信公众平台，记录顶部URL中的token，替换 [解除授权链接](https://mp.weixin.qq.com/wxamp/basicprofile/thirdauth?token=1413504049&lang=zh_CN) 中的token，在第三方平台授权管理中解除授权。\n\n         \n● 如果非以上两点问题，请联系客服反馈"
  }
]
```

# Unity优化建议

## Unity-启动性能

```json
[
  [
    "首资源包下载耗时",
    "游戏首个data资源文件下载的耗时",
    "● **首资源包压缩**：转换面板勾选“压缩首资源包” 或 CDN管理后端针对首资源包(后缀.txt)“开启gzip/br压缩”**\n\n● 自定义字体处理**：中文显示需要自定义字体，打包在首资源包或Bundle，尽量使用2~3MB以内的精简字体"
  ],
  [
    "WASM代码下载/编译耗时",
    "游戏代码压缩包下载/编译的耗时",
    "● **勾选\"Strip Engine Code\"并设置\"Managed Stripping Level\"为High****\n\n● 代码分包**：使用代码[分包工具](https://gitee.com/wechat-minigame/minigame-transform/blob/main/Design/WasmSplit.md)将代码包减少到原始尺寸的到1/3"
  ],
  [
    "CALLMAIN耗时",
    "引擎和首场景(Loading)初始化的耗时",
    "● **精简首场景物件**：尽快渲染让玩家看到游戏首画面**\n\n● 减少代码包体**：剔除不必要的插件"
  ],
  [
    "游戏初始化完成耗时",
    "引擎和首场景完成，出现首个业务场景的耗时",
    "● **编译选项中仅勾选首场景****\n\n● 减少初始化与首帧逻辑**：首场景Awake/Start/首次Update不要包含过重逻辑**\n\n● 资源按需加载**：可使用[Addressable](https://gitee.com/wechat-minigame/minigame-transform/blob/main/Design/UsingAddressable.md)或[AssetBundle](https://gitee.com/wechat-minigame/minigame-transform/blob/main/Design/UsingAssetBundle.md)进行资源按需加载；单个包体最好不超过2MB；资源请求并发数不超过20个**\n\n● [使用预下载功能](https://gitee.com/wechat-minigame/minigame-transform/blob/main/Design/UsingPreload.md)**：提前通过网络下载资源并缓存到本地，下次使用时从本地缓存中读取文件，以此提高资源加载速度"
  ]
]
```

## Unity-运行性能

```json
[
  {
    "**指标名称**": "CPU",
    "**指标释义**": "小游戏运行程序占用的CPU资源",
    "**优化建议**": "● **[Unity Profiler性能调优](https://gitee.com/wechat-minigame/minigame-transform/blob/main/Design/UnityProfiler.md)****\n\n● [Android CPU Profiler性能调优](https://gitee.com/wechat-minigame/minigame-transform/blob/main/Design/AndroidProfile.md)**"
  },
  {
    "**指标名称**": "内存",
    "**指标释义**": "小游戏进程所占总内存",
    "**优化建议**": "● **降低WASM代码编译内存**：WASM代码编译所占用内存占用非常大（如在iOS系统，30MB未压缩代码需300MB运行时编译内存）1、使用代码分包工具； 2、手动删除多余插件，减少不必要的Unity模块引入(如物理、Unity数据统计等)**\n\n● 降低GPU内存**：1、[压缩纹理优化](https://gitee.com/wechat-minigame/minigame-transform/blob/main/Design/CompressedTexture.md)能最大程度地减少内存与解压开销；2、升级引擎至2021使用ASTC压缩纹理；3、关闭HDR，标准渲染管线在\"GraphicsSetting-tier2\"（WebGL使用tier2）取消勾选\"Use HDR\";URP管线通过renderer配置取消；4、使用[高性能模式](/minigame/dev/guide/performance/perf-high-performance.md)或[高性能+模式](/minigame/dev/guide/performance/perf-high-performance-plus.md)将显著降低GPU内存**\n\n● 降低UnityHeap**：1、转换面板设置合理的“UnityHeap预留内存”，切忌超出使用；2、避免场景/AssetBundle过大导致瞬间峰值；3、避免单帧内分配过多的对象, 切忌产生跳跃峰值**\n\n● 降低首资源包与AssetBundle内存**：1、减少首资源包大小，此部分始终占用内存无法释放, 使用AssetBundle；2、AssetBundle按需加载，及时释放以节省内存；3、AssetBundle使用时被解压占用Unity Native内存，应减少AssetBundle大小；4、避免使用Unity自带的文件缓存机制， 首资源包和AssetBundle都不应使用文件Cache**\n\n● 降低音频内存**：1、不要使用fmod播放长音频，如游戏BGM；2、控制音效数量，同时存在的音频数不应该超过20个；3、尽量强制使用单声道音频，双声道会产生2倍内存消耗**\n\n● [Unity WebGL的内存优化](https://gitee.com/wechat-minigame/minigame-transform/blob/main/Design/OptimizationMemory.md)**"
  }
]
```
