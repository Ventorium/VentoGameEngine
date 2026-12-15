# string wx.decode(Object object)

## 功能描述

将 ArrayBuffer 按照指定的编码格式解码成字符串

## 参数

### Object object


```json
[
  {
    "属性": "data",
    "类型": "ArrayBuffer",
    "默认值": "",
    "必填": "是",
    "说明": "要解码的 ArrayBuffer"
  },
  {
    "属性": "format",
    "类型": "string",
    "默认值": "utf8",
    "必填": "否",
    "说明": "编码的格式",
    "子项": [
      {
        "合法值": "utf8",
        "说明": ""
      },
      {
        "合法值": "utf-8",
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
        "合法值": "latin1",
        "说明": ""
      },
      {
        "合法值": "gbk",
        "说明": ""
      }
    ]
  }
]
```

## 返回值

### string

解码后的字符串

## 示例代码

```javascript

var str = '我爱 Beijing 天安门';

var ab = wx.encode({ data: str, format: 'utf8' });
var result = wx.decode({ data: ab, format: 'utf8' });

console.log(str === result)
// should be true

```
