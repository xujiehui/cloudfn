# @cloudfn/website

CloudFn Lite 的静态官网工作区，正式域名配置为 **https://cloudfn.cn**，使用已确认的方案 A Logo。它提供项目介绍、产品能力、技术文档、关于与联系、隐私说明及 404 页面。

最终部署内容仍是独立的 HTML / CSS / JavaScript 文件，不依赖平台后端、数据库、登录系统或 ChatGPT / Sites。主办者和备案信息在构建时写入 HTML，关闭 JavaScript 也可阅读。

## 在工作区中构建

以下命令从 `cloudfn/` 仓库根目录执行。整个仓库使用 Node.js 24 及以上版本和 pnpm 11.25.0，依赖由根锁文件统一管理：

```bash
pnpm install --frozen-lockfile
pnpm --filter @cloudfn/website build
pnpm --filter @cloudfn/website check
pnpm --filter @cloudfn/website preview
```

官网只依赖本地工作区包 `@cloudfn/brand`，没有第三方浏览器运行依赖。首次安装会建立工作区链接；不要在本目录另建锁文件或单独执行 npm install。

预览地址为 `http://127.0.0.1:8080`。也可运行 `pnpm --filter @cloudfn/website dev`，该命令先构建一次再启动预览；修改源码后重新构建并刷新浏览器。

补齐真实资料后正式生成发布文件：

```bash
pnpm --filter @cloudfn/website release
```

`release` 执行严格配置检查、静态构建与资源检查。输出在 **`apps/website/dist/`**，服务器只需提供静态文件，不需要 Node.js 或 pnpm。

## 公开信息与备案配置

统一编辑本应用的 [site.config.json](site.config.json)：

| 配置项 | 当前状态与填写方式 |
| --- | --- |
| `site.url` | 已设为 `https://cloudfn.cn` |
| `operator.name` | 尚未提供；填写真实网站主办者全称 |
| `operator.email` | 尚未提供；填写可公开、可收信的邮箱 |
| `operator.phone`、`operator.region` | 可选公开电话和地区 |
| `filing.icp.number` | 取得真实 ICP 备案号后填写，未取得留空 |
| `filing.police.number`、`url`、`icon` | 取得公安备案信息后按官方材料一起填写，未取得时三项均留空 |

普通 `build` 允许主体资料为空，页面明确显示待补充；`release` 会因缺少主办者或公开邮箱而退出。备案编号尚未取得可以留空，构建不会生成假编号或“已备案”状态。

官方公安图标放在 `apps/website/src/assets/beian/`，配置中的发布路径填写 `assets/beian/文件名.png`。它属于网站的备案资料，与产品 Logo 分开维护。修改配置后重新构建，单独上传配置文件不会更新线上 HTML。

## 源码与共享资源

| 路径（相对仓库根） | 职责 |
| --- | --- |
| `apps/website/site.config.json` | 域名、主体、联系方式与备案配置 |
| `apps/website/src/layout.html` | 公共导航和页脚 |
| `apps/website/src/pages/` | 六个页面的内容作者源 |
| `apps/website/src/assets/` | 官网样式、可选增强脚本及本网站的备案图标 |
| `packages/brand/assets/` | 方案 A 品牌资源唯一作者源 |
| `apps/website/scripts/` | 构建、检查与本地预览 |
| `apps/website/dist/` | 完整静态发布结果 |
| `apps/website/deployment/` | Nginx HTTP / HTTPS 配置示例 |
| `docs/website/` | 部署、备案配置和验证记录 |

官网构建通过 `@cloudfn/brand` 读取资源，再复制到 `dist/assets/brand/`。浏览器仍使用 `/assets/brand/`，公开 URL 保持不变。不要重新创建 `src/assets/brand/`，也不要直接编辑生成目录中的 Logo；品牌更新只编辑 `packages/brand/assets/`，随后重新构建应用。

## 部署

### 静态托管 / Nginx / 宝塔

将 **`apps/website/dist/` 内的文件**复制到网站根目录，绑定 `cloudfn.cn`，设置默认首页 `index.html`，并按实际 DNS 与证书情况启用 HTTPS。源码、配置、构建脚本和凭据不放入公开网站目录。

### Docker

同样在仓库根执行：

```bash
pnpm --filter @cloudfn/website release
docker compose -f apps/website/compose.yaml up -d --build
docker compose -f apps/website/compose.yaml ps
```

Docker 构建上下文为仓库根，`apps/website/Dockerfile.dockerignore` 仅放行官网生成结果和 Nginx 配置。容器中没有平台源码或平台进程；Dockerfile 不代替前面的正式构建步骤。

默认绑定 `127.0.0.1:8080`，通过已有反向代理提供 HTTPS。可用 `WEBSITE_PORT=8081` 修改官网本机映射端口。

## 说明文档

- [部署说明](../../docs/website/DEPLOYMENT.zh-CN.md)：静态目录、Nginx / 宝塔、Docker 与 HTTPS。
- [备案配置说明](../../docs/website/FILING-NOTES.zh-CN.md)：真实编号、官方图标、查询链接和办理参考。
- [验证记录](../../docs/website/VERIFICATION.zh-CN.md)：本次迁移与此前静态官网的验证边界。
- [品牌规范](../../packages/brand/assets/brand-guidelines.md)：方案 A 的资源、颜色、留白和字体归属。

网站没有注册、登录、留言、文件上传或真实云函数执行入口；文档示例仅供阅读和复制。没有第三方统计、广告、远程字体或 CDN 样式库。服务器与接入服务商仍可能处理必要访问日志，具体说明应随实际部署维护。

源码中的域名配置不代表 DNS、证书、服务器或备案申请已经完成。页面内容应持续反映实际项目与主办者信息。
