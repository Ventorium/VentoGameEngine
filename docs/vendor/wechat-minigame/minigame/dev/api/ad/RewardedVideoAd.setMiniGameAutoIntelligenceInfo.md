# RewardedVideoAd.setMiniGameAutoIntelligenceInfo(Object info)

## 功能描述

设置小游戏智能托管关卡信息。须在 load() 前调用，下次广告请求会带上。

## 参数

### Object info

| 属性 | 类型 | 默认值 | 必填 | 说明 |
| ---- | ---- | ------ | -------- | ---- |
| curveIdStr | string |  | 否 | 当前用户所使用 5-15 关整体难度轨迹 |
| levelId | number |  | 否 | 当前所处的关卡 ID |
| durationMs | number |  | 否 | 本关实际游戏时间 |
| failCount | number |  | 否 | 本关内失误次数 |
| retryCount | number |  | 否 | 本关重试次数 |
| hintUsed | number |  | 否 | 本关消耗提示数 |
