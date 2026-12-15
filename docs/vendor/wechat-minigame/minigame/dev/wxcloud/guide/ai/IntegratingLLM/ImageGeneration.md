# 图片生成

云开发 AI 提供基于混元大模型的文生图与图生图能力，通过文本描述与参考图即可生成高质量图片。图片生成支持小程序端与云函数端两种调用方式。

> **注意：** 小程序端从基础库 `3.17.4` 起支持直接调用，使用 `wx.cloud.extend.AI.createModel()`；云函数端使用 `cloud.ai().createImageModel()`。小程序端的完整参数说明见 [wx.cloud.extend.AI](/minigame/dev/wxcloud/reference-sdk-api/extend/ai/client)。

## 支持的模型

| 模型名称 | 说明 | 可用状态 |
|---|---|---|
| `hy-image-v3.5-preview` | 混元生图 v3.5，以 Chat/Messages 协议提交请求，支持多模态输入与多轮编辑，最高支持 4096x4096 输出 | 可用 |

`HY-Image-3.0-Plus-4090-Tob-v1.0`（文生图）与 `HY-Image-v3.0-I2I-ToB-v1.0.1`（图生图）已于 **2026 年 12 月 1 日**下线，调用会返回错误。请按 [《关于混元生图 3.0 模型下线的通知》](https://docs.cloudbase.net/ai/ai-inspire-plan-image-3.0-offline)迁移到 `hy-image-v3.5-preview`。

## 支持的尺寸

`hy-image-v3.5-preview` 不再限定固定的尺寸表。用 `size` 指定宽高，或用 `generate_max_pixels` 指定面积档位：

| 参数 | 取值 | 说明 |
|---|---|---|
| `size` | 宽高各 256 ~ 8192，面积不超过 4096x4096 | 传入即强制按该尺寸出图，需要 4K 输出时用这种方式 |
| `generate_max_pixels` | `1048576`（1K）、`2359296`（1.5K，默认）、`4194304`（2K） | 仅在未传 `size` 时生效 |

两者都不传时，模型基于 prompt 语义自主决定尺寸，默认 1.5K 档。

## 参数说明

| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `model` | string | 是 | 固定为 `hy-image-v3.5-preview`，传入其他值 SDK 会直接报错 |
| `messages` | `Array<object>` | 是 | 多轮会话内容，从旧到新排列。服务端取最后一条 `role=user` 的消息作为本轮生图指令 |
| `size` | string | 否 | 生成尺寸，格式为 `${宽}x${高}` |
| `seed` | integer | 否 | 生成种子，范围 [0, 2^63-1]。固定 `seed`、prompt 与 `size` 可复现结果 |
| `generate_max_pixels` | integer | 否 | 目标面积档位，仅在未传 `size` 时生效 |
| `resize_max_pixels` | integer | 否 | 输入参考图的面积上限，默认 `1048576`，超过时等比缩放后再送入模型 |
| `session` | string | 否 | 会话 ID，多轮编辑时保持同值 |
| `footnote` | string | 否 | 自定义水印内容，最长 16 字符，生成在图片右下角 |
| `use_search_tool` | `{ value: boolean }` | 否 | 外部搜索增强开关，默认关闭 |

`messages` 中每条消息的 `content` 为数组，元素支持两种类型：

| 类型 | 字段 | 说明 |
|---|---|---|
| `text` | `text` | 文本内容，即本轮的图片描述 |
| `image_url` | `image_url.url` | 参考图，支持公网 URL 或 Base64（`data:image/...;base64,...`）。单图不超过 20MB，最多 20 张 |

## 使用方式

### 小程序端直接调用

小程序端从基础库 `3.17.4` 起支持直接调用生图模型，无需经过云函数中转：

```js
// 基础库 3.17.4 及以上
wx.cloud.init({
    env: "<你的环境ID>",
});

const model = wx.cloud.extend.AI.createModel({
    modelName: "hy-image-v3.5-preview",
    modelPath: "cloudbase/wand/hunyuan-image/v35-generation",
    extractPath: "choices.0.delta.image",
});

const res = await model.generateText({
    model: "hy-image-v3.5-preview",
    messages: [
        {
            role: "user",
            content: [{type: "text", text: "一只胖胖的橘猫坐在窗台上打盹，水彩风格，温暖色调"}],
        },
    ],
});

// 最终交付图片，URL 12 小时内有效
const image = res.choices[0].delta.image;
console.log(image.url, image.width, image.height);
```

`modelPath` 是模型实际调用的后端子路径，`extractPath` 指定从响应体中取出图片的字段。

参考图生图在 `content` 中混排 `image_url` 类型的内容块即可，不再使用 `image_urls` / `images` 参数：

```js
const res = await model.generateText({
    model: "hy-image-v3.5-preview",
    messages: [
        {
            role: "user",
            content: [
                {type: "text", text: "参考这张图的风格，画一只油画风格的猫"},
                {type: "image_url", image_url: {url: "https://example.com/reference.jpg"}},
            ],
        },
    ],
});

console.log(res.choices[0].delta.image.url);
```

完整示例见 [wx.cloud.extend.AI](/minigame/dev/wxcloud/reference-sdk-api/extend/ai/client)。

### 云函数端调用

**第 1 步：创建云函数**

在云函数中使用 `wx-server-sdk` 调用生图模型：

```js
// 云函数 generateImage/index.js
const cloud = require("wx-server-sdk");

cloud.init({
    env: cloud.DYNAMIC_CURRENT_ENV,
    timeout: 150000, // HTTP 请求超时 150s，覆盖默认的 ~15s
});

exports.main = async (event, context) => {
    const prompt = (event.prompt || "").trim();
    if (!prompt) {
        return {error: "请输入提示词"};
    }

    const imageModel = cloud.ai().createImageModel("cloudbase");
    const res = await imageModel.generateImage({
        model: "hy-image-v3.5-preview",
        size: event.size,
        footnote: event.footnote,
        messages: [
            {role: "user", content: [{type: "text", text: prompt}]},
        ],
    });

    const image = res.choices[0].delta.image;

    return {
        url: image.url, // 图片 URL，12 小时有效
        width: image.width,
        height: image.height,
    };
};
```

> 云函数的 `package.json` 中需要指定 `wx-server-sdk` 版本 ≥ **4.0.2**，并保证子依赖 `@cloudbase/ai` ≥ **2.32.0**。

**第 2 步：在小程序中调用**

```js
Page({
    data: {
        imageUrl: "",
        isLoading: false,
    },

    async generateImage() {
        this.setData({isLoading: true, imageUrl: ""});

        try {
            const res = await wx.cloud.callFunction({
                name: "generateImage",
                data: {
                    prompt: "一只胖胖的橘猫坐在窗台上打盹，水彩风格，温暖色调",
                    size: "1024x1024",
                },
            });

            if (res.result.error) {
                wx.showToast({title: res.result.error, icon: "none"});
                return;
            }

            this.setData({imageUrl: res.result.url});
        } catch (error) {
            console.error("生成失败:", error);
            wx.showToast({title: "生成失败", icon: "error"});
        } finally {
            this.setData({isLoading: false});
        }
    },
});
```

对应的 WXML：

```xml
<view class="container">
    <image wx:if="{{imageUrl}}" src="{{imageUrl}}" mode="aspectFit" class="result-image"/>
    <button bindtap="generateImage" disabled="{{isLoading}}">
        {{isLoading ? '生成中...' : '生成图片'}}
    </button>
</view>
```

## 保存图片到云存储

生成的图片 URL **12 小时后失效**。如需永久保存，可在云函数中直接下载并上传到云存储：

```js
const https = require("https");
const cloud = require("wx-server-sdk");

cloud.init({
    env: cloud.DYNAMIC_CURRENT_ENV,
    timeout: 150000,
});

exports.main = async (event, context) => {
    const prompt = (event.prompt || "").trim();

    const imageModel = cloud.ai().createImageModel("cloudbase");
    const res = await imageModel.generateImage({
        model: "hy-image-v3.5-preview",
        messages: [
            {role: "user", content: [{type: "text", text: prompt}]},
        ],
    });

    const image = res.choices[0].delta.image;

    // 下载图片并上传到云存储
    const imageBuffer = await downloadImage(image.url);
    const uploadRes = await cloud.uploadFile({
        cloudPath: `ai-images/${Date.now()}.jpg`,
        fileContent: imageBuffer,
    });

    return {
        fileID: uploadRes.fileID, // 永久有效的云存储链接
        width: image.width,
        height: image.height,
    };
};

function downloadImage(url) {
    return new Promise((resolve, reject) => {
        https.get(url, (response) => {
            const chunks = [];
            response.on("data", (chunk) => chunks.push(chunk));
            response.on("end", () => resolve(Buffer.concat(chunks)));
            response.on("error", reject);
        });
    });
}
```

## 使用限制

- 小程序端直接调用需基础库 `3.17.4` 及以上；低于该版本时，需通过 `wx.cloud.callFunction()` 调用云函数中转
- 生成的图片 URL **12 小时后失效**，如需永久保存请上传至云存储
- 参考图单图不超过 20MB，最多 20 张
- 建议将云函数超时时间设置为 **900 秒**，4K 输出耗时更久

## 提升生图质量

- 编写详细的 prompt：包含风格、色调、构图、光线等具体描述
- 指定 `size` 或 `generate_max_pixels`：画面信息量与尺寸相关，需要细节时用更大的尺寸
- 多轮编辑：保持同一个 `session`，把上一轮的 `assembled_history` 追加到 `messages` 中继续调整
- 固定 `seed`：需要复现同一张图时，固定 `seed`、prompt 与 `size`
