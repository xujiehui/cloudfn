# CloudFn 工作区与代码迁移

整理日期：2026-12-14。平台行为版本沿用 v0.7.0；本次改变源码组织和依赖边界，不附带运行框架升级或数据库迁移。

## 1. 已落实的结构

| 位置 | 实际代码与职责 |
| --- | --- |
| `apps/platform/app` | Workers/Vinext 页面与 HTTP 路由，以及两种宿主共用的控制台 |
| `apps/platform/worker` | 托管 Worker 入口 |
| `apps/platform/deploy` | Node HTTP 入口、SQLite、文件存储、沙箱线程池、独立 React 启动入口及运维脚本 |
| `apps/platform/lib` | 平台业务服务、宿主适配、服务器能力与公共类型兼容入口 |
| `apps/platform/db`、`drizzle` | 原数据结构及完整 SQL 迁移链 |
| `apps/platform/tests` | 平台业务、宿主与 HTTP 集成验证 |
| `apps/website` | cloudfn.cn 第一版交互官网、文档中心、平台入口、固定示例调用网关与部署模板 |
| `packages/contracts` | JSON、文件、存储、租户、性能、沙箱响应与上传协议 |
| `packages/brand` | 方案 A 品牌资源、文件清单和构建时路径 API |
| `packages/upload-client` | 上传 SDK 作者源、公开声明、包构建和上传行为测试 |
| `docs/platform` | 平台版本、部署与历史基准资料 |
| `docs/website` | 官网部署、备案展示配置与原交付记录 |
| `tooling` | 共享资源生成与工作区依赖边界检查 |

平台内部继续保留框架要求的路由和两套宿主组装位置。没有为了顶层合仓而一次改写全部业务模块；两种宿主仍复用同一套业务服务与控制台。

## 2. 依赖关系

```mermaid
flowchart TD
  P["apps/platform"] --> C["packages/contracts"]
  P --> U["packages/upload-client"]
  P --> B["packages/brand"]
  U --> C
  W["apps/website"] --> B
```

平台可以消费三个共享包；官网构建只消费品牌包。官网调用网关通过 HTTP 访问已部署平台，控制台入口由公开地址配置生成，这两种关系不会引入平台源码依赖。SDK 的类型声明依赖公共协议，其浏览器发布文件没有裸包导入。共享包不导入应用代码。

内部依赖在各自 `package.json` 声明为 `workspace:*`。这种写法要求从本工作区解析对应包，缺少包时安装会失败；根 `pnpm-workspace.yaml` 使用 `apps/*` 和 `packages/*` 两个显式范围。参考：[pnpm Workspace 官方说明](https://pnpm.io/workspaces/)。

## 3. 迁移映射

| 原位置 | 新位置／处理 |
| --- | --- |
| 原平台根目录 | `apps/platform/`，保留 app、worker、deploy、db、drizzle、vendor 等实际代码 |
| 原官网工程 | `apps/website/`；当前首页与文档中心恢复第一版交互，保留 cloudfn.cn 和原备案配置状态 |
| 平台 `lib/file-types.ts` 中公共协议 | `packages/contracts/src/files.ts`，旧文件保留短 re-export |
| 平台 `lib/storage-types.ts` 中公共协议 | `packages/contracts/src/storage.ts`，可信作用域留在平台 |
| 平台 `lib/tenant-types.ts` 中公开 DTO | `packages/contracts/src/tenancy.ts`，服务器身份和授权上下文留在平台 |
| 平台 `lib/performance-types.ts` | `packages/contracts/src/performance.ts` |
| 平台 `lib/sandbox-types.ts` 中公共结果 | `packages/contracts/src/sandbox.ts`，能力回调和执行选项留在平台 |
| 平台 `public/cloudfn-upload.js` 作者源 | `packages/upload-client/src/cloudfn-upload.js` |
| 平台上传 SDK 行为测试 | `packages/upload-client/tests/`，平台保留模板及发布文件集成校验 |
| 平台与官网重复的品牌文件 | `packages/brand/assets/`，原应用公开路径改为构建生成 |
| 原平台 `docs/` | `docs/platform/` |
| 原官网 `docs/` | `docs/website/` |
| 原平台 pnpm 锁文件和策略 | 根 `pnpm-lock.yaml` 与 `pnpm-workspace.yaml`，保留既有依赖版本与安装策略 |

公共限额常量复用现有值。数据库端口 `SqlDatabase`、文件对象存储端口 `FileObjectStore`、可信身份、执行能力与宿主对象没有进入公共协议包。

## 4. 构建与生成文件

1. 在仓库根运行 `pnpm install --frozen-lockfile`。
2. contracts 编译出 ESM JavaScript 与 TypeScript 声明。
3. upload-client 生成浏览器 ESM 文件和公开声明。
4. `tooling/prepare-assets.mjs` 同步品牌、favicon 与 SDK 到平台 `public/`。
5. 平台分别构建 Workers 产物和 Node 自托管 UI／沙箱产物；官网直接读取共享品牌资源生成静态页面。

根脚本已经固定上述依赖顺序。官网不需要等待平台编译，可以单独执行 `build:website`。`release:website` 沿用真实主办者和公开邮箱的配置检查。

以下都是生成结果，不作为第二份作者源维护：

- `packages/contracts/dist/`
- `packages/upload-client/dist/`
- `apps/platform/public/brand/`、`public/favicon.svg`、`public/cloudfn-upload.js`
- `apps/platform/dist/`、`selfhost-dist/`、`sandbox-dist/`
- `apps/website/dist/`

这几类输出已进入根忽略规则；根锁文件属于必须保留的源码。不要运行各应用自己的安装来创建新的子锁文件。

## 5. 部署边界与兼容性

### Node 自托管

平台 Dockerfile 的上下文改为仓库根，构建过程中会取得共享包。镜像保留 pnpm 的根／应用／共享包路径关系，避免跨包链接在复制后失效。原数据库、文件卷、鉴权、OIDC、执行限制和沙箱池机制保留。

既有运维脚本仍位于 `apps/platform/deploy/`。直接运行脚本时，工作目录设为 `apps/platform`；根命令通过 pnpm filter 自动在应用目录执行。数据库、文件目录应继续使用现有 `DB_PATH` 和 `FILES_DIR` 的绝对路径，不能因源码目录变动而指向新的空数据路径。

Docker Compose 的默认项目名也可能随目录变更。升级已有容器时，用 `COMPOSE_PROJECT_NAME` 或 `--project-name` 保持原项目名，从而继续使用原命名卷；或者经过核对后显式绑定原卷。不要把新项目自动创建的空卷当成既有业务数据。

### Workers 托管

Worker/Vinext 构建配置保留在平台应用内，构建时可以解析工作区包。原宿主绑定文件保留在应用内，没有被合并成官网与平台共用的根绑定。

发布工具需要获取完整工作区。若托管工具仅接受独立应用目录，应先补齐它的 monorepo 构建支持或使用完整工作区构建后的产物，不可省略共享包后直接复制子目录。本次整理没有向已有 Sites 或外部服务器发布。

### 官网与平台入口

官网恢复第一版首页和文档中心：首屏运行、三种固定示例、场景切换、文章搜索与导航。按本轮选择，首页默认为真实云端模式；浏览器向同源 `/api/playground/{hello,transform,validate}` 提交输入，`apps/website/server/index.mjs` 再使用服务端凭据调用平台已发布函数。函数执行仍由平台运行时承担，官网网关不执行用户提交的任意源码。

`apps/website/site.config.json` 的 `site.url` 保留官网地址，`platform.consoleUrl` 统一生成控制台入口。公开配置不包含平台凭据。网关单独通过 `CLOUDFN_PLATFORM_URL`、演示工作空间和受限 API Key 连接平台。初始化工具使用管理权限创建并发布三个固定函数，再创建限制为这三个函数、生产环境和调用操作的 API Key；密钥只写入服务器环境文件。

示例源码由 `apps/website/src/assets/demo-functions.js` 统一维护，首页展示、本地模式与平台初始化使用同一来源。显式选择本地模式时在浏览器执行固定函数，不请求云端，也不生成平台执行记录。默认云端调用失败不会被标记为本地成功。

构建仍输出 `apps/website/dist/`，完整服务部署由 Node.js 24 提供静态文件和网关；官网 Docker 镜像使用同一入口。平台服务按自身宿主单独运行。只部署静态产物可保留页面、本地示例与控制台入口，不能据此宣称首页真实云调用可用。Nginx 可作为 HTTPS 前置代理，将网站与 `/api/playground/` 一并转给官网服务。官网运行时没有新增第三方依赖，也不反向导入平台业务模块。

主办者和备案页脚直接写入 HTML；动态示例、搜索和文章切换需要 JavaScript。真实模式的输入经官网服务发送给配置的平台，隐私说明与实际日志策略应反映这一处理范围。方案 A 品牌和真实备案信息配置继续保留。此前“纯展示静态官网产物完全一致”的记录仅适用于恢复前的版本。本轮恢复范围见 [第一版官网恢复说明](../website/FIRST-VERSION-RESTORE.md)。

### 上传 SDK

包消费者使用 `@cloudfn/upload-client`。已有网页仍可从 `/cloudfn-upload.js` 导入同一实现，避免目录迁移破坏已发布示例。工作区包可打包为 tgz；本次没有向 npm 发布，外部消费者需要同时获得对应的 contracts 包。

## 6. 维护规则

- 业务功能与宿主实现进入 `apps/platform`；官网内容进入 `apps/website`。
- 前后端共同返回字段、请求和纯常量进入 contracts；服务端连接和能力实现留在平台。
- 品牌文件只修改 `packages/brand/assets`，不修改发布副本。
- SDK 的行为与声明只修改 `packages/upload-client/src`，并运行该包测试。
- 平台历史性能报告保留其原始版本与测量口径。`benchmark:performance` 是旧版本比较脚本，需要相应 Git 历史；当前并发验证使用 `benchmark:concurrency`。

目录迁移阶段的验证结果见 [迁移验证历史记录](verification.md)，不代替后续官网真实调用链的检查。全部命令及入口见 [仓库 README](../../README.md)。

Docker Compose 项目名、`COMPOSE_PROJECT_NAME` 与 `--project-name` 的官方说明：[Specify a project name](https://docs.docker.com/compose/how-tos/project-name/)。
