# VideoDecoder

> 基础库 2.11.0 开始支持，低版本需做[兼容处理](/miniprogram/dev/framework/compatibility.md)。

可通过 [wx.createVideoDecoder](/minigame/dev/api/media/video-decoder/wx.createVideoDecoder) 创建。

[VideoDecoder](/minigame/dev/api/media/video-decoder/VideoDecoder) 视频解码器，可以进行视频解码相关操作，逐帧获取解码数据

## 方法

### [Promise VideoDecoder.start(Object object)](/minigame/dev/api/media/video-decoder/VideoDecoder.start)

开始解码

### [Promise VideoDecoder.seek(number position)](/minigame/dev/api/media/video-decoder/VideoDecoder.seek)

跳到某个时间点解码

### [Promise VideoDecoder.stop()](/minigame/dev/api/media/video-decoder/VideoDecoder.stop)

停止解码

### [Promise VideoDecoder.remove()](/minigame/dev/api/media/video-decoder/VideoDecoder.remove)

移除解码器

### [Object VideoDecoder.getFrameData()](/minigame/dev/api/media/video-decoder/VideoDecoder.getFrameData)

获取下一帧的解码数据

### [VideoDecoder.on(string eventName, function callback)](/minigame/dev/api/media/video-decoder/VideoDecoder.on)

注册监听录制事件的回调函数。当对应事件触发时，回调函数会被执行

### [VideoDecoder.off(string eventName, function callback)](/minigame/dev/api/media/video-decoder/VideoDecoder.off)

取消监听录制事件。当对应事件触发时，该回调函数不再执行

## 完整示例

```js
// 创建 decoder
const videoDecoder = wx.createVideoDecoder()

// 开始解码
await decoder.start({
  source: 'http://...',
  abortAudio: true, // 不需要音频
})

// 循环将画面绘制到 canvas
let imageData
do {
  // 等待一个动画帧
  await new Promise(resolve => canvas.requestAnimationFrame(resolve))
  // 获取帧数据
  imageData = decoder.getFrameData()
  // 绘制到 canvas
  if (imageData) {
    canvas.putImageData(
      canvas.createImageData(imageData.data, imageData.width, imageData.height),
      0,
      0,
    )
  }
} while (imageData) // 循环直到无法获取帧

// 移除解码器
await decoder.remove()
```

## 示例代码

[在开发者工具中预览效果](https://developers.weixin.qq.com/s/dez7LZm57hIy)

## 低版本异步接口兼容

对基础库 2.16.1 版本前的 videoDecoder，所有的接口都没有返回 Promise 对象，若需要兼容低版本，则可采用如下方式的写法：
```javascript
// 启动 videoDecoder
await new Promise(resolve => {
  decoder.on('start', resolve)
  decoder.start({
    source: 'http://...',
    abortAudio: true, // 不需要音频
  })
})
```
