# 仅保留 @JavascriptInterface 桥方法（release 已启用 R8 / isShrinkResources），
# 防止反射调用被优化 / 改名；不再整类无条件 keep，避免掩盖未使用方法。
-keepclassmembers class com.ventogame.androidwebview.VentoBridge {
    @android.webkit.JavascriptInterface <methods>;
}
