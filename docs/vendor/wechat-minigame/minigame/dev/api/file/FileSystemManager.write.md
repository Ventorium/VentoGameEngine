# FileSystemManager.write(Object object)

> 基础库 2.16.1 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __以 [Promise 风格](/miniprogram/dev/framework/app-service/api.md#异步-API-返回-Promise) 调用__：不支持
>
> __小程序插件__：支持，需要小程序基础库版本不低于 [2.19.2](/miniprogram/dev/framework/compatibility.md)
>
> __微信 鸿蒙 OS 版__：支持

> 相关文档: [文件系统](/minigame/dev/guide/base-ability/file-system.md)

## 功能描述

写入文件

## 参数

### Object object


```json
[
  {
    "属性": "fd",
    "类型": "string",
    "默认值": "",
    "必填": "是",
    "说明": "文件描述符。fd 通过 [FileSystemManager.open](/minigame/dev/api/file/FileSystemManager.open) 或 [FileSystemManager.openSync](/minigame/dev/api/file/FileSystemManager.openSync) 接口获得"
  },
  {
    "属性": "data",
    "类型": "string/ArrayBuffer",
    "默认值": "",
    "必填": "是",
    "说明": "写入的内容，类型为 String 或 ArrayBuffer"
  },
  {
    "属性": "offset",
    "类型": "number",
    "默认值": "0",
    "必填": "否",
    "说明": "只在 data 类型是 ArrayBuffer 时有效，决定 ArrayBuffer 中要被写入的部位，即 ArrayBuffer 中的索引，默认0"
  },
  {
    "属性": "length",
    "类型": "number",
    "默认值": "",
    "必填": "否",
    "说明": "只在 data 类型是 ArrayBuffer 时有效，指定要写入的字节数，默认为 ArrayBuffer 从0开始偏移 offset 个字节后剩余的字节数"
  },
  {
    "属性": "encoding",
    "类型": "string",
    "默认值": "utf8",
    "必填": "否",
    "说明": "只在 data 类型是 String 时有效，指定写入文件的字符编码，默认为 utf8",
    "子项": [
      {
        "合法值": "ascii",
        "说明": ""
      },
      {
        "合法值": "base64",
        "说明": ""
      },
      {
        "合法值": "binary",
        "说明": ""
      },
      {
        "合法值": "hex",
        "说明": ""
      },
      {
        "合法值": "ucs2",
        "说明": "以小端序读取"
      },
      {
        "合法值": "ucs-2",
        "说明": "以小端序读取"
      },
      {
        "合法值": "utf16le",
        "说明": "以小端序读取"
      },
      {
        "合法值": "utf-16le",
        "说明": "以小端序读取"
      },
      {
        "合法值": "utf-8",
        "说明": ""
      },
      {
        "合法值": "utf8",
        "说明": ""
      },
      {
        "合法值": "latin1",
        "说明": ""
      }
    ]
  },
  {
    "属性": "position",
    "类型": "number",
    "默认值": "",
    "必填": "否",
    "说明": "指定文件开头的偏移量，即数据要被写入的位置。当 position 不传或者传入非 Number 类型的值时，数据会被写入当前指针所在位置。"
  },
  {
    "属性": "success",
    "类型": "function",
    "默认值": "",
    "必填": "否",
    "说明": "接口调用成功的回调函数"
  },
  {
    "属性": "fail",
    "类型": "function",
    "默认值": "",
    "必填": "否",
    "说明": "接口调用失败的回调函数"
  },
  {
    "属性": "complete",
    "类型": "function",
    "默认值": "",
    "必填": "否",
    "说明": "接口调用结束的回调函数（调用成功、失败都会执行）"
  }
]
```

#### object.success 回调函数
##### 参数

###### Object res

| 属性 | 类型 | 说明 |
| ---- | ---- | ---- |
| bytesWritten  | number | 实际被写入到文件中的字节数（注意，被写入的字节数不一定与被写入的字符串字符数相同） |

## 错误
| 错误码 | 错误信息 | 说明 |
| -- | ---- | --- |
| 1300001 | operation not permitted | 操作不被允许（例如，filePath 预期传入一个文件而实际传入一个目录） |
| 1300002 | no such file or directory ${path} | 文件/目录不存在，或者目标文件路径的上层目录不存在 |
| 1300005 | Input/output error | 输入输出流不可用 |
| 1300009 | bad file descriptor | 无效的文件描述符 |
| 1300013 | permission denied | 权限错误，文件是只读或只写 |
| 1300014 | Path permission denied | 传入的路径没有权限 |
| 1300020 | not a directory | dirPath 指定路径不是目录，常见于指定的写入路径的上级路径为一个文件的情况 |
| 1300021 | Is a directory | 指定路径是一个目录 |
| 1300022 | Invalid argument | 无效参数，可以检查length或offset是否越界 |
| 1300036 | File name too long | 文件名过长 |
| 1300066 | directory not empty | 目录不为空 |
| 1300201 | system error | 系统接口调用失败 |
| 1300202 | the maximum size of the file storage limit is exceeded | 存储空间不足，或文件大小超出上限（上限100M） |
| 1300203 | base64 encode error | 字符编码转换失败（例如 base64 格式错误） |
| 1300300 | sdcard not mounted | android sdcard 挂载失败 |
| 1300301 | unable to open as fileType | 无法以fileType打开文件 |
| 1301000 | permission denied, cannot access file path | 目标路径无访问权限（usr目录） |
| 1301002 | data to write is empty | 写入数据为空 |
| 1301003 | illegal operation on a directory | 不可对目录进行此操作（例如，指定的 filePath 是一个已经存在的目录） |
| 1301004 | illegal operation on a package directory | 不可对代码包目录进行此操作 |
| 1301005 | file already exists ${dirPath} | 已有同名文件或目录 |
| 1301006 | value of length is out of range | 传入的 length 不合法 |
| 1301007 | value of offset is out of range | 传入的 offset 不合法 |
| 1301009 | value of position is out of range | position值越界 |
| 1301100 | store directory is empty | store目录为空 |
| 1301102 | unzip open file fail | 压缩文件打开失败 |
| 1301103 | unzip entry fail | 解压单个文件失败 |
| 1301104 | unzip fail | 解压失败 |
| 1301111 | brotli decompress fail | brotli解压失败（例如，指定的 compressionAlgorithm 与文件实际压缩格式不符） |
| 1301112 | tempFilePath file not exist | 指定的 tempFilePath 找不到文件 |
| 1302001 | fail permission denied | 指定的 fd 路径没有读权限/没有写权限 |
| 1302002 | excced max concurrent fd limit | fd数量已达上限 |
| 1302003 | invalid flag | 无效的flag |
| 1302004 | permission denied when open using flag | 无法使用flag标志打开文件 |
| 1302005 | array buffer does not exist | 未传入arrayBuffer |
| 1302100 | array buffer is readonly | arrayBuffer只读 |

## 示例代码

```js
const fs = wx.getFileSystemManager()
// 打开文件
fs.open({
  filePath: `${wx.env.USER_DATA_PATH}/hello.txt`,
  flag: 'a+',
  success(res) {
    // 写入文件
    fs.write({
      fd: res.fd,
      data: 'some text',
      success(res) {
        console.log(res.bytesWritten)
      }
    })
  }
})
```
