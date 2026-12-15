# wx.getGameExptInfo(Object options)

> 基础库 3.8.8 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __以 [Promise 风格](/miniprogram/dev/framework/app-service/api.md#异步-API-返回-Promise) 调用__：不支持

## 功能描述

给定实验参数数组，获取对应的实验参数值

## 参数

### Object options

配置参数对象

| 属性 | 类型 | 默认值 | 必填 | 说明 |
| ---- | ---- | ------ | -------- | ---- |
| keyList | Array.<string> |  | 是 | 实验参数数组，不填则获取所有实验参数 |
| success | function |  | 否 | 接口调用成功的回调函数 |
| fail | function |  | 否 | 接口调用失败的回调函数 |
| complete | function |  | 否 | 接口调用结束的回调函数（调用成功、失败都会执行） |

#### options.success 回调函数
##### 参数

###### Object res


```json
[
  {
    "属性": "list",
    "类型": "Array.<Object>",
    "说明": "结果对象，各项为实验的相关信息",
    "子项": [
      {
        "结构属性": "expt_id",
        "类型": "number",
        "说明": "实验ID，标识实验"
      },
      {
        "结构属性": "param_name",
        "类型": "string",
        "说明": "参数名称"
      },
      {
        "结构属性": "param_value",
        "类型": "string",
        "说明": "参数值"
      }
    ]
  }
]
```

## 示例代码

```js
wx.getGameExptInfo({
  keyList: ['experiment_key1', 'experiment_key2'],
  success(res) {
    res.list.forEach((expParam) => {
      console.log('实验ID:', expParam.expt_id);
      console.log('参数名:', expParam.param_name);
      console.log('参数值:', expParam.param_value);
    })
  }
});
```
