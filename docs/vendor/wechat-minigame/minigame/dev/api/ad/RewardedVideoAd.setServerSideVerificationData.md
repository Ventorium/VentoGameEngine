# RewardedVideoAd.setServerSideVerificationData(Object object)

> 基础库 3.10.3 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

## 功能描述

设置激励广告服务端校验的自定义透传字段。需在 RewardedVideoAd.show() 之前调用。详细参考[激励广告服务端验证接入指引](/minigame/dev/guide/security/antiadcheat.md)。

## 参数

### Object object

自定义校验字段

| 属性 | 类型 | 默认值 | 必填 | 说明 |
| ---- | ---- | ------ | -------- | ---- |
| userId | string |  | 否 | 用户 id |
| rewardItem | string |  | 否 | 奖励品类 |
| rewardAmount | number |  | 否 | 奖励个数 |
| customData | string |  | 否 | 自定义数据 |

## 示例代码

```js
const videoAd = wx.createRewardedVideoAd({
  adUnitId: 'XXX'
})
if (videoAd.setServerSideVerificationData) {
  videoAd.setServerSideVerificationData({
    userId: 'XXX',
    rewardItem: '金币',
    rewardAmount: 10,
    customData: 'XXX'
  })
}
videoAd.show()
```
