# 对象存储-公众号 H5

在微信公众号 H5 网页中操作微信云托管对象存储，使用是[WEB-SDK](/miniprogram/dev/wxcloudservice/wxcloud/guide/web/sdk.md)方法对象

[WEB-SDK](/miniprogram/dev/wxcloudservice/wxcloud/guide/web/sdk.md)同时适用于微信云开发、微信云托管。

由于链路不同，SDK 在支持微信云托管环境时会有一些调整，请以微信云托管文档为准，至于未明确提到的，可以按 SDK 文档使用。

需要注意，WEB-SDK 需要替换引用此 CDN 文件

``` bash
https://web-9gikcbug35bad3a8-1304825656.tcloudbaseapp.com/sdk/1.3.0/cloud.js
```

> **使用注意：**

> WEB-SDK 在未登录情况下操作对象存储，需要配置安全规则

> WEB-SDK 在登录时需要云开发云函数支持，具体参见[文档](/miniprogram/dev/wxcloudservice/wxcloud/basis/web.md)，所以 WEB-SDK 无法独立使用微信云托管环境完成有用户状态的运作，我们将尽快支持

下面为对象存储操作 API 的具体文档：

- [上传文件](upload)
- [下载文件](download)
- [获取文件临时地址](gettempurl)
- [删除文件](delete)
