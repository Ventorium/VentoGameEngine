# MediaAudioPlayer

MediaAudioPlayer 实例，可通过 [wx.createMediaAudioPlayer](/minigame/dev/api/media/audio/wx.createMediaAudioPlayer) 接口获取实例。

## 属性

### number volume

音量。范围 0~1。默认为 1

## 方法

### [Promise MediaAudioPlayer.start()](/minigame/dev/api/media/audio/MediaAudioPlayer.start)

启动播放器

### [Promise MediaAudioPlayer.addAudioSource(VideoDecoder source)](/minigame/dev/api/media/audio/MediaAudioPlayer.addAudioSource)

添加音频源

### [Promise MediaAudioPlayer.removeAudioSource(VideoDecoder source)](/minigame/dev/api/media/audio/MediaAudioPlayer.removeAudioSource)

移除音频源

### [Promise MediaAudioPlayer.stop()](/minigame/dev/api/media/audio/MediaAudioPlayer.stop)

停止播放器

### [Promise MediaAudioPlayer.destroy()](/minigame/dev/api/media/audio/MediaAudioPlayer.destroy)

销毁播放器
