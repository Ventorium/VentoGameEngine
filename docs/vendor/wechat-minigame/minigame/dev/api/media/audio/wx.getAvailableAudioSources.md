# wx.getAvailableAudioSources(Object object)

> 基础库 2.1.0 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

> __以 [Promise 风格](/miniprogram/dev/framework/app-service/api.md#异步-API-返回-Promise) 调用__：支持
>
> __小程序插件__：支持，需要小程序基础库版本不低于 [2.15.0](/miniprogram/dev/framework/compatibility.md)

## 功能描述

获取当前支持的音频输入源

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
    "属性": "audioSources",
    "类型": "Array.<string>",
    "说明": "支持的音频输入源列表，可在 [RecorderManager.start()](/minigame/dev/api/media/recorder/RecorderManager.start) 接口中使用。返回值定义参考 https://developer.android.com/reference/kotlin/android/media/MediaRecorder.AudioSource",
    "子项": [
      {
        "合法值": "auto",
        "说明": "自动设置，默认使用手机麦克风，插上耳麦后自动切换使用耳机麦克风，所有平台适用"
      },
      {
        "合法值": "buildInMic",
        "说明": "手机麦克风，仅限 iOS"
      },
      {
        "合法值": "headsetMic",
        "说明": "耳机麦克风，仅限 iOS"
      },
      {
        "合法值": "mic",
        "说明": "麦克风（没插耳麦时是手机麦克风，插耳麦时是耳机麦克风），仅限 Android"
      },
      {
        "合法值": "camcorder",
        "说明": "同 mic，适用于录制音视频内容，仅限 Android"
      },
      {
        "合法值": "voice_communication",
        "说明": "同 mic，适用于实时沟通，仅限 Android"
      },
      {
        "合法值": "voice_recognition",
        "说明": "同 mic，适用于语音识别，仅限 Android"
      }
    ]
  }
]
```
