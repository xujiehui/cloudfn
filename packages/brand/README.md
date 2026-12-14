# @cloudfn/brand

CloudFn Lite 已确认的方案 A 品牌资源。`assets/` 是 Logo、favicon 与配套规范的唯一作者源；平台和官网中的公开资源由构建流程复制生成。

本次迁移前已比对平台与官网原有的 13 个品牌文件，内容逐字节一致。迁移保留原文件与字体归属说明，没有重新绘制 Logo。

## 消费方式

应用在 `package.json` 中声明工作区依赖：

```json
{
  "dependencies": {
    "@cloudfn/brand": "workspace:*"
  }
}
```

Node.js 构建工具可读取资源目录或单个文件路径：

```js
import { brandAssetsDirectory, brandFiles, brandAsset } from '@cloudfn/brand';

const mark = brandAsset('cloudfn-mark.svg');
```

资源文件也通过 `@cloudfn/brand/assets/*` 导出，供支持静态资源导入的构建工具使用。`index.mjs` 是 Node.js 路径工具，不应直接加载到浏览器；浏览器使用各应用生成的 HTTP 资源路径。

| 应用 | 生成目录 | 浏览器路径 |
| --- | --- | --- |
| 平台 | `apps/platform/public/brand/` | `/brand/` |
| 官网 | `apps/website/dist/assets/brand/` | `/assets/brand/` |

平台资源由根目录 `tooling/prepare-assets.mjs` 准备；官网 `build` 直接复制共享资源到临时构建目录，再生成完整 `dist/`。修改品牌时只编辑本包，随后重新构建受影响的应用。

## 检查与规范

在仓库根目录执行：

```bash
pnpm --filter @cloudfn/brand check
```

资源列表发生变化时同步更新 `index.mjs` 中的 `brandFiles`。图形、颜色、留白和字体归属见 [品牌规范](assets/brand-guidelines.md) 与 [字体说明](assets/DejaVu-fonts-copyright.txt)。

本包无第三方依赖，无需额外编译。
