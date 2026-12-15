# 红包近期更新与常见问题

## 一、近期更新
1.支持返回用户邀请明细  （12.3上线）
2.自定义入口返回更多错误码（11.10上线）
3.支持获取单个用户解锁进度明细 （11.10上线）
4.订阅消息自动发送：活动未参与、奖励可领取提醒（11.2上线）

## 二、平台配套资源
当游戏有进行中的活动，且消耗＞100 元时（初期试运行，后续会调整），以下场景会出现游戏入口
| 场景| 如何触发 | 示意图|
| - | - | - |
| 全场景| 游戏自带红包标识|![](https://res8.wxqcloud.qq.com.cn/wxdoc/0902dcdc-7dcb-49fa-bf75-c2ee0cba60d1.png) |
| 下拉-搜索| 搜索“领红包小游戏”| ![](https://res8.wxqcloud.qq.com.cn/wxdoc/a0519abc-44a2-4f08-a400-3080a9f97059.jpg)|
| 下拉-搜索| 页面 2x2 热词有几率出现“领红包小游戏”| ![](https://res8.wxqcloud.qq.com.cn/wxdoc/03897f6b-1bf1-474b-8951-0eefca840cf2.png)|
| 发现-小程序| 顶部专题|![](https://res8.wxqcloud.qq.com.cn/wxdoc/ab5592c9-47b7-427d-b6d8-55dbb7619330.png) ![](https://res8.wxqcloud.qq.com.cn/wxdoc/52f7d2eb-f460-4c68-af31-634f608ff153.jpg)|
| 发现-小程序-更多游戏| 顶部有几率出现“领红包”分类|![](https://res8.wxqcloud.qq.com.cn/wxdoc/6fcdb957-1013-465a-a32a-b0ab1d26a2f4.jpg)|
| 游戏中心| 发现-游戏-找游戏-分类 & 标识外显| ![](https://res8.wxqcloud.qq.com.cn/wxdoc/295b86ed-9ed0-4e0f-a200-e6d45bb55b32.png)|
| 游戏中心| 公众号&首页专题| ![](https://res8.wxqcloud.qq.com.cn/wxdoc/f634a766-cc9b-4979-9a68-56c9cdbf62fb.png)

## 三、 数据归因

**【1】数据接口抓取**

**① 获取红包启动用户：**  在用户启动时，调用 [[Object wx.getLaunchOptionsSync()](/minigame/dev/api/base/app/life-cycle/wx.getLaunchOptionsSync.md)](Object wx.getLaunchOptionsSync())或 [Object wx.getEnterOptionsSync()](/minigame/dev/api/base/app/life-cycle/wx.getEnterOptionsSync.md) 方法，解析 **JSON.parse（query）  或 JSON.parse(query.query)** ，若有wxgame_platform_act_template_id ：66，则代表用户是通过红包活动启动的用户

② **返回用户解锁进度：** 帮助游戏进行更详细的数据归因，可获取“用户具体解锁节点”与“邀请了哪些用户”，这些数据还可帮助游戏融入到游戏本身的任务系统，比如“解锁红包第一个节点”，牵引用户更多地参与红包活动

![](https://res8.wxqcloud.qq.com.cn/wxdoc/d712d4de-34cc-4926-9c67-13ebef7f0002.png)

**【返回用户解锁进度与邀请明细】**
```
1、基本信息
请求地址: 
https://api.weixin.qq.com/wxa/game/activity/get_social_redpacket_user_status
请求方式: POST
鉴权方式: access_token 放在 URL query 参数
Content-Type: application/json 

2、URL 参数
access_token  string  必填  应用级凭证

3、Body 参数 (JSON)
openid            string  必填  用户在该 appid 下的 openid 
act_id            string  必填  红包活动 ID (平台活动 act_id)
appid             string  必填  小游戏 appid (与 access_token 归属一致)
skip_unlock_node  bool    选填  是否跳过解锁节点（unlock_node）的查询与返回，默认 false，见下方字段说明

字段说明（skip_unlock_node）：
- 不传 / false：保持原有行为，照常返回 data.unlock_node
- true：不返回 data.unlock_node（字段缺省），同时跳过里程碑进度计算
- 影响范围：仅影响 unlock_node；user_type / assist_user_type / invite_list 不受影响，照常返回
- 取值处理：按布尔值处理，缺省视为 false
- 兼容性：新增可选参数，老调用方不传时行为与之前完全一致

4、返回说明
errcode           0 成功
data.openid       回显 openid
data.user_type    0 未参与 / 1 主动参与 / 2 被邀请
data.unlock_node  0 未解锁 / 1~4（仅当 skip_unlock_node 不传或为 false 时返回；为 true 时该字段缺省，不序列化）
data.assist_user_type   1注册，2活跃，3回流（仅被邀请用户有效）
data.invite_list  array  邀请明细列表（仅列出本人邀请的有效助力）
  ├─ openid            string  被邀请人 openid（与入参同 appid 归属；固定返回该 appid 下的游戏 openid）
  ├─ assist_user_type  int     该被邀请人的助力类型：1注册 / 2活跃 / 3回流（枚举含义与 data.assist_user_type 一致）
  └─ invite_time       int     助力发生时间（unix 秒）

字段说明（unlock_node）：
- 未参与用户（user_type=0）：固定返回 0
- 参与用户：返回已解锁的里程碑节点数
- 客户端处理：skip_unlock_node=true 时字段缺省，不应把缺省当作 0 使用；需要解锁节点数时不要传 skip_unlock_node=true

字段说明（invite_list）：
- 返回范围：参与用户均返回（主动参与 user_type=1、被邀请 user_type=2）；被邀请人若自己也发起过邀请，
  同样返回其邀请明细；未参与（user_type=0）或无有效邀请记录时为空数组（字段缺省时按空数组处理）
- 有效助力口径：仅返回计入解锁进度/邀请价值的助力记录
- 排序与上限：按 invite_time 倒序；单次最多返回 200 条，超出部分截断不返回（无分页）
- 去重：不去重，同一被邀请人如存在多条有效助力记录将逐条返回
- 时效：实时查询

5、请求示例
curl -X POST "https://api.weixin.qq.com/wxa/game/activity/get_social_redpacket_user_status?access_token=<ACCESS_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{
    "openid": "xxx",
    "act_id": "xxx",
    "appid": "xxx"
  }'

  ```

**【仅返回用户邀请明细】**

```
curl -X POST "https://api.weixin.qq.com/wxa/game/activity/get_social_redpacket_user_status?access_token=" \
  -H "Content-Type: application/json" \
  -d '{
    "openid": "xxx",
    "act_id": "xxx",
    "appid": "xxx",
    "skip_unlock_node": true
  }'

6、返回示例 
{
  "errcode": 0,
  "data": {
    "openid": "邀请人openid",
    "user_type": 1,
    "unlock_node": 2,
    "assist_user_type": 0,
    "invite_list": [
      { "openid": "openid1", "assist_user_type": 1, "invite_time": 1795762159 },
      { "openid": "openid2", "assist_user_type": 2, "invite_time": 1795426817 },
      { "openid": "openid3", "assist_user_type": 3, "invite_time": 1795404827 }
    ]
  }
}

skip_unlock_node=true 时（无 unlock_node 字段）：
{
  "errcode": 0,
  "data": {
    "openid": "邀请人openid",
    "user_type": 1,
    "assist_user_type": 0,
    "invite_list": [
      { "openid": "openid1", "assist_user_type": 1, "invite_time": 1795762159 },
      { "openid": "openid2", "assist_user_type": 2, "invite_time": 1795426817 },
      { "openid": "openid3", "assist_user_type": 3, "invite_time": 1795404827 }
    ]
  }
}
```

请注意：用户有可能出现在别人的邀请列表中，但是自己没有参与活动，主要是时机不同，见下图

![](https://res8.wxqcloud.qq.com.cn/wxdoc/c8ccc416-bef0-440c-8e31-a377aca9b3b2.png)

**【2】其他数据归因**

**①红包金额不等于实际支出**：看板的红包金额为用户可领取的红包金额奖励（非实际领取金额），会存在部分用户没有领取，实际现金成本以账号余额为准，约为红包金额的85%

**②实际邀请数更高**：部分用户会有同时参与的上限，或机型系统不支持参与活动，这部分用户不会在看板展示，因此实际邀请用户数可能更多，可以自行通过启动参数进行归因

**③其他口径**：回流用户为30天没玩过；回收流水只统计用户进入游戏后 90 天；内购流水只统计官方支付方式；若游戏会统计更长的周期或有多种流水方式，最后 roi 可按需自行归因
![](https://res8.wxqcloud.qq.com.cn/wxdoc/f73867bc-12a9-46e8-b91d-fbce65bca59a.png)
- 用户已领取总价值：已领取礼包价值+红包金额
- 自定义任务完成人数：若游戏配了充值与广告任务，则游戏内的用户完成充值与广告任务的人数（可通过下载用户参与明细查看具体的用户）
- 回收流水：仅统计邀请来的注册+回流用户，来到游戏后产生的分成前流水金额（与前面的充值与广告行为无关）
- 回收比例：回收流水/红包金额

**【3】如何优化效果**

**① 触达率**：游戏内应该重点做***自定义入口或弹窗*** 等活动提醒，若仅靠平台自动出入口比较谨慎，覆盖面有限（约 10%）

**② 分享发出率**：首奖的金额决定了用户的分享意愿，游戏可以摸索最高出价，数据显示***若首奖≥1 元***，动力会比较大，且开发者可以通过配置游戏内的核心道具去***分摊后续节点成本***

**③ 转化率**：分享图片支持自定义，可以优化触卡片表达

**④ 和游戏结合的深度**：平台给到数据接口，可以查用户现在解锁到了哪个节点，除了归因外，可以与游戏自己的任务系统抢劫和，如做一个 ***“解锁红包第一个节点获得 xxx，去完成>”*** ，和游戏有更深度的结合

**④ 降低人头成本**：红包金额越高，用户参与意愿效果越好，开发者可以从中找到平衡，此外还可可通过「道具奖励平摊成本」或「设门槛（如邀请 2 个人后还差0.1%）来协同降低成本，如果游戏配置了广告或充值任务，此部分虽然新增了「现金成本」，但效果主要用于游戏促活，需要开发者自行剥离进行分析

## 四、 FAQ
**Q1：是否支持活跃时长，或者游戏自定义任务**

A1：白名单测试中，可联系运营开通

**Q2：支持同时进行几个活动**

A2： 线上只支持同时进行 1 个活动，若有生效中或待生效的活动，新创建的活动只能是草稿，无法发布 / 活动进行中无法停用，若有紧急情况，可联系平台

**Q3：平台有什么风控措施避免刷量**

A3：①平台安全风控识别 ②羊毛党拦截 ③单用户每天贡献进度有上限 ④单用户一段时间内为单游戏只能贡献1次进度

**Q4： 奖励库存消耗完了会怎么样**

A4：①任一奖励库存为0时，无法再有新用户能参与活动 / ②存量用户还可见活动，但会看到奖励已发完 / ③开发者可随时补充库存，在「运营功能管理-现金红包配置」进行配置，因此可以自行控制奖品发放节奏
![](https://res8.wxqcloud.qq.com.cn/wxdoc/9e9074a3-09cb-4cf4-a254-62c5957627d0.png)

**Q5：个人开发者能否接入**

A5：个体户已支持，可前往尝试

**Q6：用户领奖时提示不满足领奖条件**

A6： 此情况一般是命中了平台黑灰产羊毛党风控策略，如果是真实用户，可以提示他观察一段时间等等领奖
