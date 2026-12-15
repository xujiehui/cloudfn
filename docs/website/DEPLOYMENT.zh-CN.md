# CloudFn Lite 交互官网部署说明（工作区版）

## 1. 这份源码部署什么

本版本采用第一版官网的首页和文档中心，保留方案 A Logo：首页包含首屏运行、Hello World／数据转换／输入校验三个固定示例、应用场景与控制台入口；文档中心包含八篇文章、搜索、章节导航和代码复制。产品、关于、隐私和 404 辅助页继续提供。

按本轮选择，首页默认为**真实云端运行**。浏览器把 JSON 输入发送到官网同源网关，网关使用服务端受限 API Key 调用平台已发布函数。可选的本地模式只在浏览器运行固定示例，页面明确区分两种执行方式。平台未配置或调用失败时，显示实际错误，不用本地结果代替真实调用。

官网完整部署需要 **Node.js 24 页面服务与调用网关 + 已部署的 CloudFn 平台**。平台可以使用 Node 自托管或 Workers 宿主。单独上传 `dist/` 仍可提供静态页面、本地示例与控制台入口；首页真实云调用还需要同源网关。

规范网站地址为 **https://www.cloudfn.cn**。源码采用该地址不表示 DNS、HTTPS、平台实例或备案申请已经完成。构建使用 Node.js 24 及以上版本、pnpm 11.25.0 和根锁文件；官网通过工作区包 `@cloudfn/brand` 读取品牌资源，前端和网关没有第三方运行依赖。

以下命令均在 `cloudfn/` 仓库根目录执行，除非单独说明。

## 2. 目录与发布边界

| 路径 | 用途 |
| --- | --- |
| `apps/website/site.config.json` | 官网域名、公开控制台地址、主体、联系方式和备案资料 |
| `apps/website/src/pages/` | 页面作者源 |
| `apps/website/src/assets/demo-functions.js` | 页面代码展示、本地运行、平台初始化共用的固定函数源码 |
| `apps/website/scripts/` | 生成、检查与预览脚本 |
| `apps/website/dist/` | 可公开访问的页面和资源 |
| `apps/website/server/index.mjs` | 静态页面服务与固定示例调用网关 |
| `apps/website/deployment/env.example` | 官网服务环境模板 |
| `apps/website/deployment/.env` | 本机或目标服务器的实际环境；包含调用凭据，不公开发布 |
| `apps/website/deployment/` | Nginx 与 HTTPS 示例 |
| `apps/website/Dockerfile`、`compose.yaml` | 官网 Node 服务镜像与单服务部署 |
| `tooling/init-website-demo.mjs` | 初始化演示工作空间、发布三个固定函数、创建受限调用密钥 |
| `tooling/deployment/compose.demo.yaml` | 平台、一次性初始化任务与官网的联合部署 |
| `packages/brand/assets/` | 方案 A 品牌资源唯一作者源 |

只有 `dist/` 内的页面和资源属于公开文件。服务端程序、环境文件和初始化凭据不放入 Web 根目录。页面资源从域名根路径加载；部署到子路径时，需要同步修改资源与 API 路径并重新检查。

## 3. 公开信息与正式构建

编辑 `apps/website/site.config.json`：

| 配置项 | 填写要求 |
| --- | --- |
| `site.name`、`title`、`description` | 与实际产品及申报信息一致的网站名称、标题与说明 |
| `site.url` | 已配置 `https://www.cloudfn.cn` |
| `site.updatedAt` | 公开说明的实际更新日期 |
| `platform.consoleUrl` | 用户打开的真实控制台根地址 |
| `operator.name` | 真实网站主办者全称；当前尚未提供 |
| `operator.email` | 可公开且能收信的联系邮箱；当前尚未提供 |
| `operator.phone`、`region` | 可选公开电话与地区 |
| `filing.icp.number`、`url` | 已取得的真实 ICP 备案号及查询链接，未取得时编号留空 |
| `filing.police.number`、`url`、`icon` | 取得公安备案材料后填写完整编号、查询链接和官方图标路径 |

默认控制台地址为 [https://console.cloudfn.cn](https://console.cloudfn.cn)。使用自己的平台时更新 `platform.consoleUrl` 并重新构建。它是公开链接，不应包含令牌或其他凭据。

公安备案三项未取得时均留空；开始填写后须完整配置。将官方图标放入 `apps/website/src/assets/beian/`，发布路径填写如 `assets/beian/police-badge.png`。主办者和已有备案信息直接生成到 HTML，不依赖 JavaScript 显示，不使用网站 Logo 替代官方图标。

从仓库根安装并正式构建：

```bash
pnpm install --frozen-lockfile
pnpm run release:website
```

严格构建要求真实域名、有效平台入口、主办者与公开邮箱；尚未核发的备案号可以留空。当前主办者和邮箱尚未提供，补齐后才能完成正式发布构建。

仅在本机查看模板和开发时使用：

```bash
pnpm run build:website
pnpm run check:website
```

普通构建允许未填写的主体资料，不能据此认为已经满足正式发布条件。官网依赖本地品牌工作区包，不要在子目录单独安装或创建第二份锁文件。修改页面或公开配置后重新构建；只上传 `site.config.json` 不会改变已生成的页面。

## 4. 准备真实平台与演示函数

### 4.1 三个地址分别配置

| 地址 | 配置位置 | 使用者 |
| --- | --- | --- |
| 官网公开地址 | `site.url`、`WEBSITE_PUBLIC_ORIGIN` | 浏览器与同源请求校验 |
| 平台公开控制台地址 | `platform.consoleUrl` | 点击官网入口的用户 |
| 网关访问的平台根地址 | `CLOUDFN_PLATFORM_URL` | 官网服务器 |

服务器使用的内部地址可以与控制台公开地址不同，例如容器网络地址。两者应指向预期的平台实例。平台须先按 [平台说明](../../apps/platform/README.md) 启动，并完成所需的数据、身份验证和公开地址配置。

### 4.2 初始化固定函数与受限凭据

`tooling/init-website-demo.mjs` 使用已有管理权限创建专用演示工作空间，创建并发布三个固定函数，再生成限制为 **`functions:invoke` 权限、`production` 环境、这三个 `functionIds`** 的 API Key。共享源码来自 `apps/website/src/assets/demo-functions.js`，保持页面显示、本地示例与云端函数一致。

先通过自己的 shell 或部署系统向初始化进程提供 `ADMIN_TOKEN`，然后执行：

```bash
pnpm demo:init --platform-url http://127.0.0.1:3000 --public-origin https://www.cloudfn.cn
```

`--platform-url` 应改为初始化进程实际可访问的平台地址。初始化器未指定官网来源时默认使用 `http://localhost:8080`；生产域名需像上例一样显式提供 `--public-origin https://www.cloudfn.cn`，本机联调则填写实际打开的本机来源。

默认将官网运行配置原子写入 `apps/website/deployment/.env`，元数据保留在同一文件的注释中；如需其他位置，使用 `--env-file`。工具写出的文件权限为 `600`，不会在终端打印调用密钥。

```bash
pnpm demo:init --platform-url http://127.0.0.1:3000 --public-origin https://www.cloudfn.cn --env-file apps/website/deployment/.env
```

初始化会在目标平台创建和发布资源，并实际调用三个函数核对结果后写入凭据。网站正常运行只需要生成的受限调用密钥，不需要管理员令牌。执行完成后核对生成文件中的平台地址、工作空间和官网来源适合目标部署。单独修改官网控制台链接不会创建这些函数。

正常重跑会验证并复用已有密钥，不会每次创建新凭据。密钥默认 90 天有效，`--key-days` 可设为 1–365 天；到期或需要轮换时，在原命令后加 `--rotate-key`。工具验证新密钥、更新私有文件并撤销本次初始化器管理的旧密钥后，重启官网以加载新值。原文件应完整保留，初始化元数据不是第二个需要公开发布的文件。

也可在平台中完成同等配置，再根据环境模板手动填入已有函数名与受限 API Key。未完成配置时，网关返回不可用状态，页面不会伪造云端结果。

### 4.3 官网服务环境

模板为 `apps/website/deployment/env.example`。仅选择手动配置已有函数时，才复制并限制权限：

```bash
cp apps/website/deployment/env.example apps/website/deployment/.env
chmod 600 apps/website/deployment/.env
```

准备使用自动初始化器时，不要先复制模板占用它的输出路径。已有初始化输出时保留完整文件，不要用模板覆盖；需要改动初始化器管理的来源或密钥时，用原命令和 `--rotate-key` 更新。

| 环境变量 | 含义与默认值 |
| --- | --- |
| `CLOUDFN_PLATFORM_URL` | 官网服务器可访问的平台 HTTP(S) origin，不含子路径、账号、查询参数或片段 |
| `CLOUDFN_DEMO_TENANT_SLUG` | 专用演示工作空间标识 |
| `CLOUDFN_DEMO_API_KEY` | 三个固定演示生产函数的受限调用密钥 |
| `CLOUDFN_DEMO_API_KEY_FILE` | 调用密钥文件路径，与 `CLOUDFN_DEMO_API_KEY` 二选一；联合 Compose 使用这一方式 |
| `CLOUDFN_DEMO_HELLO_FUNCTION` | 默认 `website-demo-hello` |
| `CLOUDFN_DEMO_TRANSFORM_FUNCTION` | 默认 `website-demo-transform` |
| `CLOUDFN_DEMO_VALIDATE_FUNCTION` | 默认 `website-demo-validate` |
| `WEBSITE_PUBLIC_ORIGIN` | 生产环境填写 `https://www.cloudfn.cn`；本机联调使用对应的本机来源 |
| `WEBSITE_HOST` | 默认 `127.0.0.1`；容器内部由 Compose 设置为 `0.0.0.0` |
| `WEBSITE_PORT` | 默认 `8080` |
| `WEBSITE_TRUSTED_PROXY_IPS` | 逗号分隔的具体可信代理 IP，默认留空；不接受网段或域名 |

凭据保留在服务器环境或密钥文件中，不写入 `site.config.json`、HTML、前端脚本、公开示例或镜像构建层。程序读取进程环境；Node 命令使用 `--env-file` 加载，Compose 使用对应环境文件。

## 5. 部署方式

### 5.1 Node 服务 + 已有 Nginx／宝塔

构建 `dist/` 并准备运行环境后，从仓库根启动：

```bash
node --env-file=apps/website/deployment/.env apps/website/server/index.mjs
```

默认监听 `127.0.0.1:8080`，同时提供静态页面与 `/api/playground/`。本机直接访问时，将 `WEBSITE_PUBLIC_ORIGIN` 设为 `http://127.0.0.1:8080`；生产环境通过域名访问时使用 `https://www.cloudfn.cn`。在目标服务器上用已有进程管理方式维护该进程，并将域名、HTTPS 与反向代理配置指向它。

已有 HTTPS `server` 中的代理核心配置：

```nginx
location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

应让页面与示例 API 保持同源。不要继续对整个站点设置“只允许 GET／HEAD”，否则会拦截固定调用入口的 POST。官网服务自行限制其他路径的方法与调用入口。

在宝塔中使用网站的反向代理配置连接上述 Node 服务；仅创建静态站点并上传文件，不能提供首页真实云调用。不要覆盖服务器现有域名、证书或其他站点配置。

### 5.2 只部署官网 Docker 服务

适合已经有可用平台和演示函数的情况。先准备真实配置与构建文件，再执行：

```bash
pnpm run release:website
docker compose --env-file apps/website/deployment/.env -f apps/website/compose.yaml up -d --build
docker compose --env-file apps/website/deployment/.env -f apps/website/compose.yaml ps
```

官网镜像使用 Node.js 24，复制生成的页面及网关源码，运行时无第三方依赖。构建上下文为仓库根；环境文件与调用凭据不复制进镜像。官网镜像不包含平台进程，也不会在启动时自动创建函数。

本节单服务 Compose 使用 `CLOUDFN_DEMO_API_KEY` 环境变量。密钥文件方式适用于原生 Node 或已正确挂载文件的容器；如自行增加挂载，应将 `CLOUDFN_DEMO_API_KEY_FILE` 指向容器内路径，并移除内联密钥配置。下一节的联合部署已配置密钥卷。

默认端口映射为 `127.0.0.1:8080`，容器内部服务端口为 `8080`。可用 `WEBSITE_PORT` 修改宿主机映射端口，前置代理应同步调整。官网容器访问的平台地址应在容器网络中可达；容器内的 `127.0.0.1` 指向官网容器自身，不能用它访问宿主机上的另一服务。

查看状态与日志：

```bash
docker compose --env-file apps/website/deployment/.env -f apps/website/compose.yaml ps
docker compose --env-file apps/website/deployment/.env -f apps/website/compose.yaml logs --tail=100 website
```

更新页面后重新执行正式构建与 `up -d --build`。变更调用凭据或环境时重新创建服务，使新配置生效。日志处理和留存应按实际部署维护。

### 5.3 平台、初始化与官网联合 Docker 部署

首次准备完整演示环境时，可以使用 `tooling/deployment/compose.demo.yaml`。此模板用于新安装；已有平台继续使用原数据目录、卷和项目名，只需运行独立初始化器并连接官网：

| 服务 | 职责 |
| --- | --- |
| `platform` | Node 自托管平台及持久数据 |
| `demo-init` | 一次性初始化工作空间、三个已发布函数和受限调用密钥 |
| `website` | 官网页面与固定调用网关 |

准备联合部署的配置：

```bash
cp tooling/deployment/env.example tooling/deployment/.env
chmod 600 tooling/deployment/.env
```

模板的 `PUBLIC_ORIGIN` 与 `WEBSITE_PUBLIC_ORIGIN` 默认是本机地址，适合本机验证。正式部署时改为实际平台来源和 `https://www.cloudfn.cn`，并同步修改公开的 `platform.consoleUrl`。按模板填写实际管理员凭据和其他参数，补齐官网公开资料并生成页面，再启动：

```bash
pnpm run release:website
docker compose --env-file tooling/deployment/.env -f tooling/deployment/compose.demo.yaml up --build -d
docker compose --env-file tooling/deployment/.env -f tooling/deployment/compose.demo.yaml ps
```

管理员令牌只提供给平台与初始化任务。初始化器使用 `--key-file /run/cloudfn-demo/api-key`，将受限密钥及初始化元数据原子写入同一个私有 JSON 文件。官网通过 `CLOUDFN_DEMO_API_KEY_FILE` 读取，只读挂载整个密钥卷，不需要管理员令牌。网关也支持仅含密钥的普通文件，但初始化器生成的文件应保留完整结构。

联合模板的密钥默认 90 天有效。需要轮换时运行初始化任务，再重启官网：

```bash
docker compose --env-file tooling/deployment/.env -f tooling/deployment/compose.demo.yaml run --rm demo-init --key-file /run/cloudfn-demo/api-key --rotate-key
docker compose --env-file tooling/deployment/.env -f tooling/deployment/compose.demo.yaml restart website
```

目标平台的数据位置、端口与卷按实际环境核对，避免把新演示实例误当作原平台。

此模板不会替你完成 DNS、签发证书或向外部托管服务发布代码。完整环境仍需通过下面的访问与真实函数调用检查。

### 5.4 仅静态托管

将 `apps/website/dist/` **内部全部文件**上传到静态站点根目录，可以提供首页、文档、辅助页、本地示例和控制台入口。网站根目录应直接包含 `index.html`、`docs.html`、`product.html`、`about.html`、`privacy.html`、`404.html` 和 `assets/`。

没有同源网关时，云端模式显示不可用，用户可显式切换本地模式。若静态页面由 CDN／Nginx 提供，同时希望使用真实运行，应把 `/api/playground/` 转到官网调用网关，并保持请求来源与公开官网一致。

文档文章使用 `docs.html?article=文章ID` 与章节锚点，仍访问同一个 HTML；不需要将未知路径改写为首页。不存在的页面应返回真实 HTTP 404。

## 6. HTTPS、接口与数据处理

### HTTPS 与前置代理

通过服务器面板或自己的证书管理流程为 `cloudfn.cn` 配置实际有效的证书。`apps/website/deployment/nginx.conf` 与 `nginx-https.conf.example` 是可选的宿主机 HTTP／HTTPS 示例，提供静态文件并把 `/api/playground/` 转给 `127.0.0.1:8080`。Node Docker 服务不读取这些 Nginx 配置。按实际网站目录、端口和证书位置修改，并保留已有服务配置。

在目标服务器应用 Nginx 配置前执行：

```bash
sudo nginx -t
sudo nginx -s reload
```

如果按客户端 IP 限流，`WEBSITE_TRUSTED_PROXY_IPS` 只填实际受控代理，并由代理正确重写转发头。公开官网来源与 `WEBSITE_PUBLIC_ORIGIN` 保持一致。

### 固定调用接口

| 路径 | 行为 |
| --- | --- |
| `GET /api/playground/status` | 返回 `configured` 和支持的三个示例标识；不返回密钥 |
| `POST /api/playground/hello` | 调用 Hello World 生产函数 |
| `POST /api/playground/transform` | 调用数据转换生产函数 |
| `POST /api/playground/validate` | 调用输入校验生产函数 |

请求采用以下固定结构：

```json
{
  "event": {
    "body": { "name": "CloudFn" },
    "query": {}
  }
}
```

`event` 只接受 `body` 和 `query`；`body` 为 JSON 数据，`query` 的值为字符串、数字或布尔值。浏览器不能提交源码、任意请求头、目标 URL 或其他执行参数。网关始终选择服务端配置的三个函数，调用平台生产环境。

网关限制请求体 16 KiB、响应体 128 KiB、调用超时 8 秒、并发 4、单 IP 每分钟 20 次以及单进程总计每分钟 120 次。这些计数保存在进程内；多实例部署时不自动合并为全局限额。达到限制、平台不可用或凭据不正确时应显示对应错误，不能静默改成本地执行。

### 页面行为与隐私说明

页面脚本通过同源 `fetch` 请求固定 API；CSP 的数据连接策略应允许本站连接。运行表单由脚本处理，仍可保留禁止原生表单提交的策略。前置层不能再沿用旧纯静态版本的 `connect-src 'none'` 或全站禁止 POST 规则。

主办者、联系方式及备案信息直接写入 HTML。首页运行、场景切换、移动导航、文档搜索与文章切换需要 JavaScript。云端模式输入会发送到官网服务，再交给配置的平台执行；平台可按实际配置产生执行记录。前置代理、服务端和接入服务商也可能处理必要访问日志，实际用途、留存和联系方式应反映在隐私说明中。

显式本地模式只在浏览器执行固定函数，不向调用网关提交输入。官网没有第三方统计、广告、远程字体或 CDN 样式库。后续增加登录、上传、统计或其他接口时，应同步修改页面说明与服务配置。

## 7. 发布后检查

以下是目标服务器上的验收要求，不是预先填写的通过结果：

| 检查项 | 预期 |
| --- | --- |
| `https://www.cloudfn.cn/` | 第一版首页、方案 A 品牌、默认云端模式正常显示 |
| `GET /api/playground/status` | 已配置后返回 `configured: true`；它本身不证明上游可用 |
| 三个示例的云端运行 | 实际访问平台已发布函数并返回结果，错误如实展示 |
| 本地模式 | 明确标为本地，不产生平台调用 |
| `docs.html` | 八篇文章、搜索、复制、文章参数与章节链接可用 |
| 控制台入口 | 指向实际 `platform.consoleUrl`，身份验证与权限按平台生效 |
| 关于与隐私 | 主办者、公开邮箱、输入与日志处理说明符合实际 |
| 不存在的路径 | HTTP 404 |
| 页脚 | 所有页面使用同一份已配置真实备案信息；未取得的编号不展示 |

可在自己的终端检查：

```bash
curl -I https://www.cloudfn.cn/
curl -I https://www.cloudfn.cn/does-not-exist-check
curl https://www.cloudfn.cn/api/playground/status
curl -i https://www.cloudfn.cn/api/playground/hello \
  -H 'Origin: https://www.cloudfn.cn' \
  -H 'Content-Type: application/json' \
  --data '{"event":{"body":{"name":"CloudFn"},"query":{}}}'
```

在浏览器中运行全部三个云端示例，并核对平台执行记录；测试非法 JSON、输入校验错误、切换本地、重置与复制。检查移动端输入和输出布局、文档导航与页脚。禁用 JavaScript 后核对主办者和备案信息仍可读取，不要求动态示例与搜索继续工作。

公网访问和真实平台调用必须以实际部署结果为准。单次构建通过、本地模式运行成功或状态接口显示已配置，均不能替代平台真实调用验证。

## 8. 公安联网备案展示说明

本源码提供真实网站内容及信息配置位置，申请需通过官方平台按实际情况办理。网站业务描述应包含真实函数调用体验与控制台入口，并与实际部署一致。

新乡市公安局的办事指南说明：按平台要求填写真实合法信息；审核完成后，从备案平台下载备案图标并复制备案编号 HTML，将代码放在网页底部，图标显示在编号之前。[1] 深圳市公安局说明网站名称应按照网站内容填写。[2]

未取得编号时保持相关配置为空，是据办理顺序与真实性要求采用的展示策略，不代表审核承诺。网站部署成功也不等于完成 ICP 或公安联网备案。

参考来源：

1. [新乡市公安局：全国互联网安全管理服务平台—网站备案办事指南](https://gaj.xinxiang.gov.cn/bsfw/bszn/wlaqgl/1309662.html)
2. [深圳市公安局：公安联网备案对备案网站的网站名称有什么要求吗？](https://ga.sz.gov.cn/ZT/HLWSYSQ/CJWT/content/post_11621205.html)
3. [深圳市公安局：如何下载公安联网备案图标及编号？](https://ga.sz.gov.cn/ZT/HLWSYSQ/CJWT/content/post_10705416.html)
4. [Nginx：代理模块](https://nginx.org/en/docs/http/ngx_http_proxy_module.html)

## 9. 验证记录与范围

恢复内容、运行模式及发布检查见 [第一版官网恢复说明](FIRST-VERSION-RESTORE.md)。当前源码和模板的检查结果应由本轮实际验证记录说明，不推定已完成公网部署、域名配置或外部平台修改。

[此前纯展示官网验证记录](VERIFICATION.zh-CN.md) 属于历史版本，其静态产物逐字节一致性结论不覆盖本轮页面交互、调用网关、初始化流程或真实平台调用。
