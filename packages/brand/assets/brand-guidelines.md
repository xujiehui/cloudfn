# CloudFn Lite · 方案 A 品牌资源

采用已确认的 CF 字母融合方案：圆弧 C 外轮廓与 F 的横杠、竖向结构组成一个紧凑标记。标记使用两段闭合路径；两个颜色版本、方形图标与横版标志共用完全相同的 CF 几何。

## 配色

| 用途 | 色值 |
| --- | --- |
| 品牌主色 | #6254DF |
| 浅底字标 | #202338 |
| 反白标记 | #FFFFFF |
| 可选淡紫背景 | #F0EDFF |

## 资源

- `cloudfn-mark.svg`：透明底紫色标记，适合白底导航和图形展示。
- `cloudfn-mark-white.svg`：透明底白色标记，用于深色或品牌色背景。
- `cloudfn-icon.svg`：紫色圆角方形图标，适合浏览器图标、应用头像和登录标记。
- `cloudfn-logo.svg`：完整横版标志；字标已转为路径，不依赖浏览器字体。

## 使用

- 原始 CF 标记使用 64 × 64 的 viewBox；方形图标使用 96 × 96 的 viewBox。均可无损缩放。
- 官网导航栏建议图标高 32–36px；控制台侧边栏建议 34–36px。独立浏览器图标可使用 16/32px 输出，不能用整条横版标志缩成 favicon。
- 横版标志适合白色或浅色背景，建议显示高度 36–44px。也可在 UI 中使用图标配 HTML 字标保持文字可访问。
- 外部安全留白建议不低于标记高度的 1/4；方形图标已包含内部安全留白。
- 保持等比缩放；不添加阴影、描边或渐变；不要单独移动横杠或压缩 C 的开口。
- SVG 不含图片嵌入、脚本、外链或字体依赖。正文产品名保持精确写法 `CloudFn Lite`。

横版字标依据已确认的粗细层次用 DejaVu Sans Bold / Regular 进行路径化排印，保证可移植显示。品牌图形按获选方案手工构造为矢量路径。


## 字体归属与浏览器导出

横版字标所用 DejaVu 字体的本地许可文本原样附在 `DejaVu-fonts-copyright.txt`，来源为 `/usr/share/doc/fonts-dejavu-core/copyright`。资源包只提供路径化的产品字标，不分发原始字体文件；CF 图形为按获选方案构造的原生路径。

同时提供由 `cloudfn-icon.svg` 导出的 `favicon-16.png`、`logo-icon-24.png`、`favicon-32.png`、`apple-touch-icon.png`（180px）、`icon-192.png`、`logo-icon-512.png` 和含 16/32/48px 的 `favicon.ico`。16、24、32px 导出均保留清晰的CF轮廓；16px有正常抗锯齿，最细内部留白接近1px。
