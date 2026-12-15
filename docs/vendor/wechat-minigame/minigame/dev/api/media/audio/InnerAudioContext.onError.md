# InnerAudioContext.onError(function listener)

> __小程序插件__：支持

## 功能描述

监听音频播放错误事件

## 参数

### function listener

音频播放错误事件的监听函数

#### 参数

##### Object res


```json
[
  {
    "属性": "errMsg",
    "类型": "string",
    "说明": ""
  },
  {
    "属性": "errCode",
    "类型": "number",
    "说明": "",
    "子项": [
      {
        "合法值": "10001",
        "说明": "系统错误"
      },
      {
        "合法值": "10002",
        "说明": "网络错误"
      },
      {
        "合法值": "10003",
        "说明": "文件错误"
      },
      {
        "合法值": "10004",
        "说明": "格式错误"
      },
      {
        "合法值": "-1",
        "说明": "未知错误"
      }
    ]
  }
]
```

## Tips

1. errCode=100001 时，如若 errMsg 中有 INNERCODE -11828 ，请先检查 response header 是否缺少 Content-Length
2. errCode=100001 时，如若 errMsg 中有 systemErrCode:200333420，请检查文件编码格式和 fileExtension 是否一致
