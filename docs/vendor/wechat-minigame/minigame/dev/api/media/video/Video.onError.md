# Video.onError(function listener)

> __微信 鸿蒙 OS 版__：支持

## 功能描述

监听视频错误事件

## 参数

### function listener

视频错误事件的监听函数

#### 参数

##### Object res


```json
[
  {
    "属性": "errMsg",
    "类型": "string",
    "说明": "错误信息",
    "子项": [
      {
        "合法值": "MEDIA_ERR_NETWORK",
        "说明": "当下载时发生错误"
      },
      {
        "合法值": "MEDIA_ERR_DECODE",
        "说明": "当解码时发生错误"
      },
      {
        "合法值": "MEDIA_ERR_SRC_NOT_SUPPORTED",
        "说明": "video 的 src 属性是不支持的资源类型"
      }
    ]
  }
]
```
