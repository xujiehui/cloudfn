# @cloudfn/website

CloudFn Lite 的官网工作区，采用第一版首页与文档中心，正式域名配置为 **https://www.cloudfn.cn**，使用已确认的方案 A Logo。首页默认支持运行已部署的真实云函数，并保留明确标注的本地示例模式。文档中心支持八篇文章的导航、搜索、章节链接及代码复制。

完整官网由静态页面和一个 Node.js 调用网关组成。浏览器将 JSON 输入发送到同源 `/api/playground/{hello,transform,validate}`；网关使用服务端受限 API Key 调用平台已经发布的函数。官网不接受任意源码或任意目标地址，密钥不会进入浏览器。进入控制台后，可以继续创建、调试和发布自己的函数。

## 页面与运行方式

| 页面或模式 | 内容与行为 |
| --- | --- |
| `index.html` | 第一版首页、首屏运行、三种固定函数示例、应用场景、上手流程和 FAQ |
| 云端模式（默认） | 通过官网网关调用平台中的 Hello World、数据转换、输入校验三个已发布函数 |
| 本地模式 | 用户显式选择后，在浏览器执行同一份固定示例；不产生平台执行记录 |
| `docs.html` | 快速开始、函数、数据、文件、工作空间、部署、限制、更新记录八篇文档 |
| “进入控制台”／“开始构建” | 打开 `platform.consoleUrl` 指向的平台；身份验证与运行权限由该平台处理 |
| `product.html` | 补充产品能力介绍 |
| `about.html`、`privacy.html` | 项目、主办者与联系方式，以及输入、运行和访问记录的处理说明 |
| `404.html` | 不存在页面的提示 |

未配置平台或云端请求失败时，页面显示实际错误，不会把本地结果冒充云端执行。首页示例只接受固定函数的 JSON 输入；需要编辑函数源码或查看执行日志时，使用控制台。

## 在工作区中构建

以下命令从 `cloudfn/` 仓库根目录执行。整个仓库使用 Node.js 24 及以上版本和 pnpm 11.25.0，依赖由根锁文件统一管理：

```bash
pnpm install --frozen-lockfile
pnpm --filter @cloudfn/website build
pnpm --filter @cloudfn/website check
```

官网只依赖本地工作区包 `@cloudfn/brand`，前端和调用网关均没有第三方运行依赖。首次安装会建立工作区链接；不要在本目录另建锁文件或单独执行 npm install。

本地查看界面可运行：

```bash
pnpm --filter @cloudfn/website dev
```

`dev` 先构建页面再启动服务；`start` 和 `preview` 直接使用已有 `dist/`。三个脚本都会在环境文件存在时加载 `deployment/.env`。如需真实云调用，先完成下节的服务端配置，再启动；修改源码或公开配置后重新构建并刷新浏览器。

根命令 `pnpm run check:website` 会重新构建、检查页面与资源并执行官网网关测试。它是源码检查，不代替目标服务器与真实平台的部署验收。

补齐真实主办者与公开邮箱后正式生成发布文件：

```bash
pnpm --filter @cloudfn/website release
```

`release` 执行严格配置检查、页面构建与资源检查，页面输出在 **`apps/website/dist/`**。完整云调用版本还需运行 `server/index.mjs`，并连接可用的平台服务；静态构建成功不代表云端已经连通。

## 公开信息与备案配置

统一编辑本应用的 [site.config.json](site.config.json)：

| 配置项 | 当前状态与填写方式 |
| --- | --- |
| `site.url` | 已设为 `https://www.cloudfn.cn` |
| `platform.consoleUrl` | 所有控制台入口统一使用的平台根地址，已配置为 https://console.cloudfn.cn |
| `operator.name` | 尚未提供；填写真实网站主办者全称 |
| `operator.email` | 尚未提供；填写可公开、可收信的邮箱 |
| `operator.phone`、`operator.region` | 可选公开电话和地区 |
| `filing.icp.number` | 取得真实 ICP 备案号后填写，未取得留空 |
| `filing.police.number`、`url`、`icon` | 取得公安备案信息后按官方材料一起填写，未取得时三项均留空 |

普通 `build` 允许主体资料为空，页面明确显示待补充；`release` 会因缺少主办者或公开邮箱而退出。备案编号尚未取得可以留空，构建不会生成假编号或“已备案”状态。

官方公安图标放在 `apps/website/src/assets/beian/`，配置中的发布路径填写 `assets/beian/文件名.png`。修改配置后重新构建，单独上传配置文件不会更新页面。主办者与已配置备案信息写入 HTML，关闭 JavaScript 仍可读取；运行示例、文档搜索等交互需要 JavaScript。

## 连接真实云函数平台

### 公开控制台入口

`platform.consoleUrl` 已配置为本站控制台地址：[https://console.cloudfn.cn](https://console.cloudfn.cn)。使用自己的部署时，把此字段改为实际可访问的控制台根地址并重新构建。

`site.url` 是官网公开地址；`platform.consoleUrl` 是用户打开的控制台地址；服务端 `CLOUDFN_PLATFORM_URL` 是网关访问的平台地址。服务器内部地址可以与公开控制台地址不同，但应指向预期的平台实例。管理员令牌、API Key 不写入公开配置或网页脚本。

### 服务端配置与初始化

平台按 [平台说明](../platform/README.md) 使用 Node 自托管或 Workers 宿主运行。网关需配置演示工作空间、三个已发布函数及仅允许调用这些生产函数的 API Key。

环境模板为 [deployment/env.example](deployment/env.example)。可以用下文的初始化器直接生成配置；**只有选择手动配置现有函数时**，才从模板准备环境文件：

```bash
cp apps/website/deployment/env.example apps/website/deployment/.env
chmod 600 apps/website/deployment/.env
```

自动初始化会管理带有初始化元数据的私有配置文件，不要先把模板复制到它准备写入的路径。若已手动配置文件，继续手动维护，或为初始化器指定新的输出路径。

主要字段：

| 环境变量 | 用途 |
| --- | --- |
| `CLOUDFN_PLATFORM_URL` | 官网服务器可访问的平台 HTTP(S) origin，不含路径、账号或查询参数 |
| `CLOUDFN_DEMO_TENANT_SLUG` | 专用演示工作空间标识 |
| `CLOUDFN_DEMO_API_KEY` | 限制为三个演示函数、生产环境及调用操作的 API Key |
| `CLOUDFN_DEMO_API_KEY_FILE` | 受限调用密钥文件路径，与 `CLOUDFN_DEMO_API_KEY` 二选一 |
| `CLOUDFN_DEMO_HELLO_FUNCTION` | Hello World 函数名，默认 `website-demo-hello` |
| `CLOUDFN_DEMO_TRANSFORM_FUNCTION` | 数据转换函数名，默认 `website-demo-transform` |
| `CLOUDFN_DEMO_VALIDATE_FUNCTION` | 输入校验函数名，默认 `website-demo-validate` |
| `WEBSITE_PUBLIC_ORIGIN` | 正式官网来源，生产环境使用 `https://www.cloudfn.cn` |
| `WEBSITE_HOST`、`WEBSITE_PORT` | Node 监听地址与端口，默认 `127.0.0.1:8080` |
| `WEBSITE_TRUSTED_PROXY_IPS` | 逗号分隔的实际可信代理 IP；默认不信任转发地址 |

`tooling/init-website-demo.mjs` 使用管理权限初始化和发布专用演示函数，再生成受限调用凭据并写入服务器环境文件。其函数源码与页面展示共用 `src/assets/demo-functions.js`。先向初始化进程提供实际 `ADMIN_TOKEN`，然后执行：

```bash
pnpm demo:init --platform-url http://127.0.0.1:3000 --public-origin https://www.cloudfn.cn
```

将平台地址替换为实际地址。本机联调时可把 `--public-origin` 改为 `http://127.0.0.1:8080`；未指定该参数时，初始化器默认使用 `http://localhost:8080`。正式部署 `www.cloudfn.cn` 时显式填写 `https://www.cloudfn.cn`。

工具默认原子写入 `apps/website/deployment/.env`，初始化元数据保留在同一文件的注释中，权限为 `600`，不在终端打印密钥。重复运行会验证并复用已有受限密钥；默认有效期为 90 天，可用 `--key-days` 指定 1–365 天。密钥到期、需要轮换或变更初始化器管理的官网来源时，使用相同命令加 `--rotate-key`，然后重启官网。保留初始化器生成的完整文件，不用模板覆盖。完整流程见 [部署说明](../../docs/website/DEPLOYMENT.zh-CN.md)。

配置完成后，在仓库根启动：

```bash
pnpm run start:website
```

直接运行 Node 时，使用 `node --env-file=apps/website/deployment/.env apps/website/server/index.mjs`。

默认监听 `http://127.0.0.1:8080`，浏览器使用的来源应与初始化时指定的 `WEBSITE_PUBLIC_ORIGIN` 一致；正式通过 HTTPS 域名访问时使用 `https://www.cloudfn.cn`。`GET /api/playground/status` 返回网关是否已配置；仍需实际运行三个示例确认目标平台、凭据和函数发布状态可用。

## 源码与共享资源

| 路径（相对仓库根） | 职责 |
| --- | --- |
| `apps/website/site.config.json` | 官网域名、控制台地址、主体、联系方式与备案配置 |
| `apps/website/src/pages/index.html`、`docs.html` | 第一版首页与文档中心的完整 HTML 模板 |
| `apps/website/src/layout.html` | 产品、关于、隐私与 404 辅助页的公共导航和页脚 |
| `apps/website/src/assets/demo-functions.js` | 页面展示、本地示例与平台初始化共用的固定函数源码 |
| `apps/website/src/assets/` | 首页与文档交互、样式及备案图标 |
| `apps/website/server/index.mjs` | 静态页面服务和三个固定入口的调用网关 |
| `apps/website/scripts/` | 构建、检查与本地预览 |
| `apps/website/deployment/` | 服务端环境模板与 Nginx 部署示例 |
| `apps/website/dist/` | 可公开访问的静态页面和资源 |
| `packages/brand/assets/` | 方案 A 品牌资源唯一作者源 |
| `tooling/init-website-demo.mjs` | 初始化专用演示工作空间、函数与受限调用凭据 |
| `docs/website/` | 部署、备案配置和验证记录 |

官网构建通过 `@cloudfn/brand` 读取资源，再复制到 `dist/assets/brand/`。浏览器仍使用 `/assets/brand/`，公开 URL 保持不变。品牌更新只编辑 `packages/brand/assets/`，随后重新构建应用；不要直接编辑生成目录中的 Logo。

## 部署

### Node / Docker（包含真实云调用）

Node 服务同时提供 `dist/` 和同源调用入口。已有 Nginx 或宝塔负责域名与 HTTPS，将请求代理到官网 Node 服务。平台可以单独部署在同服务器或其他可访问地址。

在仓库根执行：

```bash
pnpm --filter @cloudfn/website release
docker compose --env-file apps/website/deployment/.env -f apps/website/compose.yaml up -d --build
docker compose --env-file apps/website/deployment/.env -f apps/website/compose.yaml ps
```

官网镜像采用 Node.js 24，包含生成页面与调用网关，不包含平台运行进程。Docker 构建上下文是仓库根，服务器凭据通过环境注入，不复制进镜像。先构建官网，再构建镜像。

随附单服务 Compose 使用 `CLOUDFN_DEMO_API_KEY` 环境变量。若选择密钥文件，需要自行挂载文件并配置 `CLOUDFN_DEMO_API_KEY_FILE`，或使用下面的联合部署模板；只在 `.env` 中填宿主机文件路径不会自动将它挂入容器。

默认绑定 `127.0.0.1:8080`，通过前置服务提供 HTTPS。`WEBSITE_PORT` 可修改本机映射端口；前置代理应同步调整。单独官网 Compose 不会替你启动、初始化或发布平台函数。

首次部署整套环境，也可使用 `tooling/deployment/compose.demo.yaml` 同时启动平台、一次性演示初始化任务和官网。该方案用于新安装，通过只读密钥卷向官网提供受限调用密钥；管理员令牌仅用于平台与初始化任务。已有平台继续保留原数据卷并单独运行初始化器，详见部署文档。

### 静态托管（本地示例与控制台入口）

将 **`apps/website/dist/` 内的文件**上传到静态网站根目录，可以提供页面、文档、本地示例和控制台入口。没有同源网关时，默认云端调用会提示不可用；此时应显式选择本地模式。若要保留首页真实云调用，必须同时部署调用网关并将 `/api/playground/` 路由到它。

## 说明文档

- [部署说明](../../docs/website/DEPLOYMENT.zh-CN.md)：平台初始化、网关配置、Node / Docker、Nginx 与 HTTPS。
- [第一版官网恢复说明](../../docs/website/FIRST-VERSION-RESTORE.md)：恢复范围、云端与本地模式及发布前检查。
- [备案配置说明](../../docs/website/FILING-NOTES.zh-CN.md)：真实编号、官方图标、查询链接和办理参考。
- [历史静态版验证记录](../../docs/website/VERIFICATION.zh-CN.md)：此前纯展示版与工作区迁移的验证边界。
- [品牌规范](../../packages/brand/assets/brand-guidelines.md)：方案 A 的资源、颜色、留白和字体归属。

真实云端运行会将用户输入发送给官网服务及配置的平台；平台、网关和接入服务的访问或运行记录按实际部署处理。官网没有第三方统计、广告、远程字体或 CDN 样式库。隐私说明、公开联系方式及日志处理说明应与实际部署一致。

源码中的域名配置不代表 DNS、证书、服务器、云函数部署或备案申请已经完成。
