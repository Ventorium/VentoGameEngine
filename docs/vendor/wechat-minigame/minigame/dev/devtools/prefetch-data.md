# 功能概述
为了方便调试数据预拉取，工具提供了下面的调试能力给到开发者

### 工具触发数据预拉取
目前在新版开发者工具（1.06.2307192 `启用数据预拉取`, 设置后开发者工具会在小程序运行时向用户配置的预拉取数据下载地址请求数据，如下图所示：
![](https://res8.wxqcloud.qq.com.cn/wxdoc/4288b49c-89bb-4113-9d71-158931bed5af.png)

### 工具清除预拉取数据
如果需要清除工具缓存的预拉取数据，可以通过点击工具栏的 `清除数据缓存` 或者 `全部清除` 来进行清除。
### 常规错误情况
#### 没有设置 TOKEN
当出现 ` token not set, maybe you should setBackgroundFetchToken first` 错误信息，表示当前小程序没有主动去设置预拉取数据所需要的 TOKEN 信息。这边可以查看下面文档[周期性数据调试](../framework/ability/pre-fetch.md)。

#### -10007 no permission
当出现该情况标识没有拉取的权限，可以查看下面文档[周期性数据调试](../framework/ability/background-fetch.md) 来配置数据周期性更新的能力。
