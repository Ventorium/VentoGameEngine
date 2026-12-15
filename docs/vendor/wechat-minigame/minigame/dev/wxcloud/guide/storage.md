# 存储

云存储提供高可用、高稳定、强安全的云端存储服务，支持任意数量和形式的非结构化数据存储，如视频和图片，并在控制台进行可视化管理。云存储包含以下功能：

- 存储管理：支持文件夹，方便文件归类。支持文件的上传、删除、移动、下载、搜索等，并可以查看文件的详情信息
- 权限设置：支持基础权限设置和高级[安全规则](storage/security-rules)权限控制
- 上传管理：在这里可以查看文件上传历史、进度及状态
- 文件搜索：支持文件前缀名称及子目录文件的搜索
- 组件支持：支持在 `image`、`audio` 等组件中传入云文件 ID

> 环境下的数据库为 PostgreSQL 类型时，云存储有两处使用差异：
>
> - **使用前必须先创建存储桶（Bucket）**，例如创建名为 `default` 的桶；环境不会自动创建，未创建时上传会直接失败；
> - **权限由数据库行级安全策略（RLS）控制**，不再使用简易权限设置与[安全规则](storage/security-rules)，文件元数据存放在数据库的 `storage` schema 中。
>
> 详见 [PostgreSQL 云存储](https://docs.cloudbase.net/storage/pg/introduce)。

接下来，我们看看云文件管理提供了哪些 API、及如何在控制台中管理云文件：

- [存储 API](storage/api)
- [安全规则](storage/security-rules)
- [控制台中管理文件](storage/console)
- [文件名命名限制](storage/naming)
