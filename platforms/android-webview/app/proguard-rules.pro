# 保留 @JavascriptInterface 桥方法，防止未来开启压缩 / 混淆后反射调用失效。
-keepclassmembers class com.ventogame.androidwebview.VentoBridge {
    @android.webkit.JavascriptInterface <methods>;
}
-keep class com.ventogame.androidwebview.VentoBridge { *; }
