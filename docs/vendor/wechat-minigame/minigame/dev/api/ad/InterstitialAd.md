# InterstitialAd

插屏广告组件。插屏广告组件是一个原生组件，层级比普通组件高。插屏广告组件每次创建都会返回一个全新的实例（小程序端的插屏广告实例不允许跨页面使用），默认是隐藏的，需要调用 InterstitialAd.show() 将其显示。

## 方法

### [Promise InterstitialAd.show()](/minigame/dev/api/ad/InterstitialAd.show)

显示插屏广告。

### [Promise InterstitialAd.load()](/minigame/dev/api/ad/InterstitialAd.load)

加载插屏广告。

### [InterstitialAd.destroy()](/minigame/dev/api/ad/InterstitialAd.destroy)

销毁插屏广告实例。

### [InterstitialAd.onLoad(function listener)](/minigame/dev/api/ad/InterstitialAd.onLoad)

监听插屏广告加载事件。

### [InterstitialAd.offLoad(function listener)](/minigame/dev/api/ad/InterstitialAd.offLoad)

移除插屏广告加载事件的监听函数

### [InterstitialAd.onError(function listener)](/minigame/dev/api/ad/InterstitialAd.onError)

监听插屏错误事件。

### [InterstitialAd.offError(function listener)](/minigame/dev/api/ad/InterstitialAd.offError)

移除插屏错误事件的监听函数

### [InterstitialAd.onClose(function listener)](/minigame/dev/api/ad/InterstitialAd.onClose)

监听插屏广告关闭事件。

### [InterstitialAd.offClose(function listener)](/minigame/dev/api/ad/InterstitialAd.offClose)

移除插屏广告关闭事件的监听函数
