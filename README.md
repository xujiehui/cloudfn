# CloudFn

CloudFn 的 pnpm 工作区。平台、cloudfn.cn 静态官网、公共协议、方案 A 品牌和上传 SDK 在同一份源码中维护，平台与官网分别构建和部署。

## 目录与包

| 目录 | 包名 | 职责 |
| --- | --- | --- |
| `apps/platform` | `@cloudfn/platform` | 云函数平台及共享控制台；保留 Workers/Vinext 和 Node.js 自托管两种宿主 |
| `apps/website` | `@cloudfn/website` | cloudfn.cn 静态官网，输出纯 HTML/CSS/JS |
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
| `pnpm run build:hosted` | 构建平台的 Workers 宿主，输出在 `apps/platform/dist/` |
| `pnpm run build:selfhost` | 构建 Node 自托管控制台与沙箱，输出在 `apps/platform/selfhost-dist/`、`sandbox-dist/` |
| `pnpm run build:website` | 生成官网 `apps/website/dist/` |
| `pnpm run build` | 依次构建共享包、两种平台宿主和官网 |
| `pnpm run check` | 类型、原有测试、SDK 测试、官网检查及工作区边界检查 |
| `pnpm run test:http` | Node 自托管的隔离 HTTP 验证；先运行 `build:selfhost` |
| `pnpm run test:upload-cloudflare` | 使用本地 Workers 运行时验证上传协议 |
| `pnpm run release:website` | 补齐真实主办者与邮箱后的官网正式构建 |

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

编辑 `apps/website/site.config.json`，域名已配置为 `https://cloudfn.cn`。主办者名称、公开邮箱及尚未提供的真实备案信息仍保持原状态；已有真实编号时再配置。

```bash
pnpm run release:website
```

将 `apps/website/dist/` **内部内容**上传到静态网站根目录。官网发布产物不需要 pnpm、Node.js、数据库或平台服务，构建输出也不包含平台业务代码。

配置及 Nginx/Docker 说明见 [官网说明](apps/website/README.md) 和 [部署文档](docs/website/DEPLOYMENT.zh-CN.md)。

## 共享包边界

- `contracts` 只放公共数据协议与纯常量，不放数据库连接、私钥、宿主对象或运行副作用。
- `upload-client` 独立提供上传会话与字节上传 API，保持平台的 `/cloudfn-upload.js` 浏览器入口。
- `brand` 保存权威资源，平台和官网在各自构建时复制到发布目录。
- `packages` 不反向依赖 `apps`；官网不依赖平台业务服务。

内部依赖显式使用 `workspace:*`，确保从本工作区解析。外部依赖延续原锁定版本与安装策略，目录整理不附带框架升级。

进一步说明见 [工作区架构与迁移记录](docs/architecture/monorepo.md)、[验证记录](docs/architecture/verification.md) 和 [文档索引](docs/README.md)。
