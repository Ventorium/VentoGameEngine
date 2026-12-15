# wx.chooseImage(Object object)

从基础库 [2.21.0](/miniprogram/dev/framework/compatibility.md) 开始，本接口停止维护，请使用 [wx.chooseMedia](/minigame/dev/api/media/video/wx.chooseMedia) 代替

> __以 [Promise 风格](/miniprogram/dev/framework/app-service/api.md#异步-API-返回-Promise) 调用__：支持
>
> __小程序插件__：支持，需要小程序基础库版本不低于 [1.9.6](/miniprogram/dev/framework/compatibility.md)
>
> __微信 Windows 版__：支持
>
> __微信 Mac 版__：支持
>
> __微信 鸿蒙 OS 版__：支持

## 功能描述

从本地相册选择图片或使用相机拍照。

## 参数

### Object object


```json
[
  {
    "属性": "count",
    "类型": "number",
    "默认值": "9",
    "必填": "否",
    "说明": "最多可以选择的图片张数"
  },
  {
    "属性": "sizeType",
    "类型": "Array.<string>",
    "默认值": "['original', 'compressed']",
    "必填": "否",
    "说明": "所选的图片的尺寸",
    "子项": [
      {
        "合法值": "original",
        "说明": "原图"
      },
      {
        "合法值": "compressed",
        "说明": "压缩图"
      }
    ]
  },
  {
    "属性": "sourceType",
    "类型": "Array.<string>",
    "默认值": "['album', 'camera']",
    "必填": "否",
    "说明": "选择图片的来源",
    "子项": [
      {
        "合法值": "album",
        "说明": "从相册选图"
      },
      {
        "合法值": "camera",
        "说明": "使用相机"
      }
    ]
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


```json
[
  {
    "属性": "tempFilePaths",
    "类型": "Array.<string>",
    "说明": "图片的本地临时文件路径列表 (本地路径)",
    "最低版本": ""
  },
  {
    "属性": "tempFiles",
    "类型": "Array.<Object>",
    "说明": "图片的本地临时文件列表",
    "最低版本": "[1.2.0](/miniprogram/dev/framework/compatibility.md)",
    "子项": [
      {
        "结构属性": "path",
        "类型": "string",
        "说明": "本地临时文件路径 (本地路径)"
      },
      {
        "结构属性": "size",
        "类型": "number",
        "说明": "本地临时文件大小，单位 B"
      }
    ]
  }
]
```

```js
wx.chooseImage({
  count: 1,
  sizeType: ['original', 'compressed'],
  sourceType: ['album', 'camera'],
  success (res) {
    // tempFilePath可以作为img标签的src属性显示图片
    const tempFilePaths = res.tempFilePaths
  }
})
```
