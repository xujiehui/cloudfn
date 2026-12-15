# CloudFn

CloudFn 的 pnpm 工作区。平台、cloudfn.cn 可交互官网、公共协议、方案 A 品牌和上传 SDK 在同一份源码中维护，平台与官网分别构建和部署。官网采用第一版首页与文档中心，首页默认通过同源网关调用已发布的真实云函数，同时保留明确标注的本地示例模式和平台控制台入口。

## 目录与包

| 目录 | 包名 | 职责 |
| --- | --- | --- |
| `apps/platform` | `@cloudfn/platform` | 云函数平台及共享控制台；保留 Workers/Vinext 和 Node.js 自托管两种宿主 |
| `apps/website` | `@cloudfn/website` | cloudfn.cn 第一版交互官网、文档中心、平台入口与固定示例调用网关 |
| `apps/freessl` | `@cloudfn/freessl` | freessl.cloudfn.cn 独立证书网站、Go ACME 服务、加密托管与自动续期 |
| `packages/contracts` | `@cloudfn/contracts` | 浏览器和服务端可共享的协议、DTO、常量 |
| `packages/brand` | `@cloudfn/brand` | 方案 A Logo、favicon 与品牌规范的唯一作者源 |
| `packages/upload-client` | `@cloudfn/upload-client` | 独立 ESM 上传 SDK、类型声明与测试 |
| `docs` | — | 架构、平台、官网、部署与验证文档 |
| `tooling` | — | 资源同步、工作区边界检查等仓库工具 |

仓库根的 `pnpm-workspace.yaml` 定义所有包；根 `pnpm-lock.yaml` 统一锁定第三方依赖。应用中不再保留独立的 pnpm 锁文件。

## 开始开发

使用 Node.js 24 或以上版本，以及项目锁定的 pnpm 11.25.0。从本目录执行：

```bash
pnpm install --frozen-lockfile
pnpm run build:packages
```

没有安装 pnpm 时，可按自己的环境通过官方包管理器准备 11.25.0。例如已经使用 Corepack 的环境可运行 `corepack prepare pnpm@11.25.0 --activate`。

共享包的构建顺序为 contracts → upload-client → 生成平台的公共品牌和 SDK 文件。根目录的各平台构建/开发命令已包含这一步。

## 常用命令

全部在仓库根运行：

| 命令 | 结果 |
| --- | --- |
| `pnpm run dev` | 开发 Workers/Vinext 平台 |
| `pnpm run dev:website` | 构建并在本地预览官网 |
| `pnpm run dev:freessl` | 启动 FreeSSL 前端；需另行配置并启动 Go 服务 |
| `pnpm run build:freessl` | 构建 FreeSSL 前端与 Go 服务，需要 Go 1.26 |
| `pnpm run check:freessl` | FreeSSL 前端类型／构建检查和 Go race 测试 |
| `pnpm run start:website` | 使用已有 `dist/` 启动官网和调用网关；环境文件存在时加载官网 `deployment/.env` |
| `pnpm run build:hosted` | 构建平台的 Workers 宿主，输出在 `apps/platform/dist/` |
| `pnpm run build:selfhost` | 构建 Node 自托管控制台与沙箱，输出在 `apps/platform/selfhost-dist/`、`sandbox-dist/` |
| `pnpm run build:website` | 生成官网 `apps/website/dist/` |
| `pnpm run build` | 依次构建共享包、两种平台宿主和官网 |
| `pnpm run check` | 类型、原有测试、SDK 测试、官网、FreeSSL 及工作区边界检查，需要 Go 1.26 |
| `pnpm run check:website` | 官网构建、页面资源检查与调用网关测试 |
| `pnpm run test:http` | Node 自托管的隔离 HTTP 验证；先运行 `build:selfhost` |
| `pnpm run test:upload-cloudflare` | 使用本地 Workers 运行时验证上传协议 |
| `pnpm run release:website` | 补齐真实主办者与邮箱后的官网正式构建 |
| `pnpm demo:init` | 使用已提供的管理权限，初始化并发布官网三个固定演示函数及受限调用凭据 |

新增共享协议后重新运行 `pnpm run build:packages`。修改品牌资源后执行 `pnpm run assets:prepare`；官网下一次构建会自动取用同一份品牌资源。请不要直接编辑平台的 `public/brand/` 或 `public/cloudfn-upload.js`，它们是生成文件。

## Node.js 自托管

先构建平台，再按 [平台说明](apps/platform/README.md) 设置管理员凭据、公开地址、数据库与文件目录，然后运行：

```bash
pnpm run build:selfhost
pnpm run start:selfhost
```

Docker Compose 文件保留在平台目录，构建上下文已经改为仓库根：

```bash
cp apps/platform/deploy/env.example apps/platform/.env
# 编辑 apps/platform/.env 中的真实部署配置
docker compose --project-directory apps/platform -f apps/platform/compose.yaml up -d --build
```

完整 Node 宿主配置、备份与恢复流程见 [平台文档](apps/platform/README.md)。本次没有变更数据表和 SQL 迁移顺序。

**升级已有部署时保留原数据位置：** 将 `DB_PATH`、`FILES_DIR` 指向现有数据的绝对路径，或按原备份／恢复流程搬迁。源码的新默认目录是 `apps/platform/data/`，它不会自动包含旧工程的 `data/` 内容。

**已有 Docker 部署还应保留原 Compose 项目名：** 在 `apps/platform/.env` 设置原有 `COMPOSE_PROJECT_NAME`，或运行 Compose 时显式传入原 `--project-name`。Compose 的命名卷与项目名关联，直接按新目录名启动可能创建另一个空卷。首次部署可使用默认名称。

## Workers 托管

`apps/platform/app/`、`worker/`、Vite/Vinext 配置及宿主绑定仍保留。使用 `pnpm run build:hosted` 构建，发布工具必须能够获取整个工作区并从 `apps/platform` 执行应用构建。

不能只复制 `apps/platform` 目录去安装：它依赖工作区共享包。绑定既有托管项目时，需按该托管工具的 monorepo 支持方式设置构建目录与项目绑定。本次交付没有替换已上线项目或发布新版本。

## 官网单独部署

编辑 `apps/website/site.config.json`，官网域名 `site.url` 已配置为 `https://www.cloudfn.cn`；`platform.consoleUrl` 统一维护真实控制台根地址，指向 https://console.cloudfn.cn。使用自己的平台部署时，更新此字段并重新构建。

首页恢复首屏运行和三种固定示例。默认的云端模式向同源 `/api/playground/{hello,transform,validate}` 发起请求，由官网 Node 网关使用服务端凭据调用平台已发布函数；本地模式则只在浏览器执行同一份固定示例。页面区分两种结果，未配置云端服务时不会把本地运行显示为真实云端调用。进入控制台后可管理自己的函数。文档搜索、文章切换和代码复制等功能使用官网 JavaScript。

主办者名称、公开邮箱及尚未提供的真实备案信息仍保持原状态；已有真实编号时再配置。

```bash
pnpm run release:website
```

完整官网部署使用 `apps/website/server/index.mjs` 提供静态页面和固定示例网关，运行环境为 Node.js 24。配置 `CLOUDFN_PLATFORM_URL`、演示工作空间、三个已发布函数及受限调用凭据后启动官网服务。`tooling/init-website-demo.mjs` 用于初始化专用演示函数和调用密钥；具体参数、环境文件及 Docker 部署步骤见下面的官网文档。

平台仍按上述两种宿主之一独立运行。仅上传 `apps/website/dist/` 到静态托管时，可使用本地示例和控制台入口；首页真实云调用还需要同域的调用网关。管理员凭据和演示调用密钥不写入公开页面或 `site.config.json`。

配置及 Nginx/Docker 说明见 [官网说明](apps/website/README.md)、[第一版恢复说明](docs/website/FIRST-VERSION-RESTORE.md) 和 [部署文档](docs/website/DEPLOYMENT.zh-CN.md)。

## FreeSSL 证书服务

FreeSSL 使用独立数据库、密钥、队列、邮件和 Go 进程，通过同源 `/api` 提供证书服务。其构建与部署入口见 [FreeSSL 说明](apps/freessl/README.md)，实际检查及尚待外部配置的上线项目见 [验收记录](docs/freessl/VERIFICATION.zh-CN.md)。网站本身的 HTTPS 由 Caddy 管理；用户申请的证书由 FreeSSL 管理，续期后仍需用户下载安装。

## 共享包边界

- `contracts` 只放公共数据协议与纯常量，不放数据库连接、私钥、宿主对象或运行副作用。
- `upload-client` 独立提供上传会话与字节上传 API，保持平台的 `/cloudfn-upload.js` 浏览器入口。
- `brand` 保存权威资源，平台和官网在各自构建时复制到发布目录。
- `packages` 不反向依赖 `apps`；官网构建只消费品牌包，通过平台 HTTP 接口运行固定演示、通过控制台链接进入平台，不导入后端业务模块。

内部依赖显式使用 `workspace:*`，确保从本工作区解析。外部依赖延续原锁定版本与安装策略，目录整理不附带框架升级。

进一步说明见 [工作区架构与迁移记录](docs/architecture/monorepo.md)、[迁移阶段验证历史记录](docs/architecture/verification.md) 和 [文档索引](docs/README.md)。
