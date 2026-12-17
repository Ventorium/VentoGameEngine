// 仅使用 Android 平台 SDK API（android.app.Activity / android.webkit.WebView / org.json），
// 不引入 AndroidX 或任何第三方依赖。版本号仅声明，未在本机构建验证。
plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.ventogame.androidwebview"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.ventogame.androidwebview"
        minSdk = 26
        targetSdk = 35
        versionCode = 1
        versionName = "0.1.0"
    }

    buildTypes {
        debug {
            isMinifyEnabled = false
        }
        release {
            // 释放构建启用 R8 压缩 / 资源裁剪，保留 @JavascriptInterface 桥方法。
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }
}
