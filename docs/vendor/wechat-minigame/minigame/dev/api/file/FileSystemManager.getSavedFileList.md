# FileSystemManager.getSavedFileList(Object object)

> __以 [Promise 风格](/miniprogram/dev/framework/app-service/api.md#异步-API-返回-Promise) 调用__：不支持
>
> __小程序插件__：不支持
>
> __微信 鸿蒙 OS 版__：支持

> 相关文档: [文件系统](/minigame/dev/guide/base-ability/file-system.md)

## 功能描述

获取该小程序下已保存的本地缓存文件列表

## 参数

### Object object

| 属性 | 类型 | 默认值 | 必填 | 说明 |
| ---- | ---- | ------ | -------- | ---- |
| success | function |  | 否 | 接口调用成功的回调函数 |
| fail | function |  | 否 | 接口调用失败的回调函数 |
| complete | function |  | 否 | 接口调用结束的回调函数（调用成功、失败都会执行） |

#### object.success 回调函数
##### 参数

###### Object res


```json
[
  {
    "属性": "fileList",
    "类型": "Array.<Object>",
    "说明": "文件数组",
    "子项": [
      {
        "结构属性": "filePath",
        "类型": "string",
        "说明": "文件路径 (本地路径)"
      },
      {
        "结构属性": "size",
        "类型": "number",
        "说明": "本地文件大小，以字节为单位"
      },
      {
        "结构属性": "createTime",
        "类型": "number",
        "说明": "文件保存时的时间戳，从1970/01/01 08:00:00 到当前时间的秒数"
      }
    ]
  }
]
```
