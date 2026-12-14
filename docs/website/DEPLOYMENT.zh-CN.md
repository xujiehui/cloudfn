# CloudFn Lite 静态官网部署说明（工作区版）

## 1. 这份源码部署什么

本项目部署一个独立的静态产品官网，包括首页、产品介绍、使用文档、关于与联系、隐私说明和 404 页面。页面使用已确认的方案 A Logo。

网站域名按本次提供的信息配置为 **cloudfn.cn**，规范地址为 **https://cloudfn.cn**。这只表示源码采用该地址，不表示域名已经解析、取得 HTTPS 证书或完成备案。

服务器只需提供 HTML、CSS、JavaScript、图片等静态文件。服务器上不需要 Node.js、PHP、数据库、CloudFn 后端或 ChatGPT 登录。整个仓库使用 Node.js 24 及以上版本和 pnpm 11.25.0；官网构建通过工作区依赖使用 `@cloudfn/brand`，生成结果没有第三方浏览器运行依赖。

以下命令默认在 `cloudfn/` 仓库根目录执行，依赖通过根 `pnpm-lock.yaml` 安装，不在官网目录创建独立锁文件。

## 2. 目录与发布边界

| 路径（相对仓库根） | 用途 |
| --- | --- |
| `apps/website/site.config.json` | 网站及主办者公开信息 |
| `apps/website/src/` | 页面、样式与脚本作者源 |
| `apps/website/scripts/` | 生成、检查及预览脚本 |
| `apps/website/dist/` | 最终可公开访问的静态文件 |
| `apps/website/deployment/` | HTTP / HTTPS Nginx 示例 |
| `apps/website/Dockerfile` | 静态镜像定义 |
| `apps/website/Dockerfile.dockerignore` | 官网镜像构建上下文的文件白名单 |
| `apps/website/compose.yaml` | 官网容器配置 |
| `packages/brand/assets/` | 方案 A 品牌资源唯一作者源 |
| `docs/website/` | 本说明、备案配置与验证记录 |

**上传到网站根目录的是 apps/website/dist/ 内的内容。** 不要将整个源码目录设成 Web 根目录。网站根目录应能直接找到 index.html、product.html、docs.html、about.html、privacy.html、404.html 和 assets/。

页面资源从域名根路径加载，推荐将网站部署到 https://cloudfn.cn/。若需要部署到子路径，应同步修改页面和资源路径并重新检查，不要直接嵌套上传。

## 3. 先填写真实公开信息

编辑 `apps/website/site.config.json`。

| 配置项 | 本次配置或填写要求 |
| --- | --- |
| site.name | 网站名称，默认 CloudFn Lite；应与真实网站内容和申报信息一致 |
| site.title | 页面使用的网站标题 |
| site.description | 真实的网站内容说明 |
| site.url | https://cloudfn.cn |
| site.updatedAt | 页面公开说明的更新日期 |
| operator.name | 填真实的网站主办者名称；当前尚未提供 |
| operator.email | 填可对外公开、实际可联系的邮箱；当前尚未提供 |
| operator.phone | 可选公开电话；没有公开需要可留空 |
| operator.region | 可选公开地区说明 |
| filing.icp.number | 已获核发的 ICP 备案号；尚未取得时留空 |
| filing.icp.url | 工信部备案查询链接，默认 https://beian.miit.gov.cn/ |
| filing.police.number | 已获核发的公安联网备案号 |
| filing.police.url | 平台提供的该网站备案查询链接 |
| filing.police.icon | 官方图标在发布目录中的路径，例如 assets/beian/police-badge.png |

网站源码不需要身份证号、身份证照片、后台密码、服务器密钥等信息。主办者字段和联系方式会出现在公开网页中，只填写适合公开展示的信息。

### 公安备案信息怎样配置

未取得备案号时，公安备案的 number、url、icon 三项均保持空白，页面不会生成该备案展示项。

取得核发信息后：

1. 从备案平台下载官方备案图标，复制该网站的备案编号与查询链接。
2. 将官方图标放入 apps/website/src/assets/beian/police-badge.png。
3. 配置 filing.police.number、filing.police.url 和 filing.police.icon。
4. 重新构建，将新的 `apps/website/dist/` 发布到服务器。

这三个字段只要填写任意一个，就应全部正确填写。不要使用自行编造的编号，也不要把网站 Logo 当作公安备案图标。备案链接和图标在构建时写入 HTML，页面不需要执行 JavaScript 才能显示。

### 生成发布文件

~~~bash
cd cloudfn
pnpm install --frozen-lockfile
pnpm --filter @cloudfn/website release
~~~

也可以直接执行严格构建及检查：

~~~bash
node apps/website/scripts/build.mjs --strict
pnpm --filter @cloudfn/website check
~~~

严格构建会要求真实网站域名、主办者名称和联系邮箱。未填主办者或邮箱时出现错误，是为了避免将未配置的资料直接发布；补齐后重新运行即可。尚未获核发的备案号可以留空。

仅在本机查看模板时，可运行普通构建：

~~~bash
pnpm --filter @cloudfn/website build
~~~

普通构建输出不代表已经补齐申报资料。修改 `apps/website/src/` 或 `apps/website/site.config.json` 后，都需要重新构建并更新 `apps/website/dist/`。

## 4. 方式一：宝塔或已有 Nginx 直接部署

适合已经有服务器、网站管理面板或现有 Nginx 的情况。

### 4.1 配置域名和网站目录

1. 将 cloudfn.cn 的域名解析指向实际提供网站服务的服务器。
2. 在网站面板中新增站点，域名填写 cloudfn.cn。
3. 网站类型选择静态；不需要添加 PHP、Node 项目或数据库。
4. 网站目录可使用 /var/www/cloudfn；面板已有目录也可使用。
5. 将构建后的 `apps/website/dist/` **内部全部文件**上传到这个网站目录。
6. 默认文档设为 index.html，不启用单页应用的全部路径回退规则。

预期目录如下：

| 网站根目录内的文件 | 用途 |
| --- | --- |
| `index.html` | 默认首页 |
| `product.html`、`docs.html` | 产品与文档 |
| `about.html`、`privacy.html` | 关于、联系与隐私说明 |
| `404.html` | 缺失页面提示 |
| `assets/` | 样式、脚本、品牌和已配置备案图标 |
| `robots.txt`、`sitemap.xml` | 搜索抓取与页面索引 |

首次部署可以创建新的专用目录：

~~~bash
sudo install -d -m 755 /var/www/cloudfn
~~~

然后通过 SFTP、面板或自己的发布工具复制 `apps/website/dist/` 内容。更新已有网站前保留旧发布目录，确认新版本正常后再处理旧版本。

### 4.2 配置 Nginx

已有面板时，把需要的规则加入 cloudfn.cn 对应站点，不要直接覆盖整台服务器的 nginx.conf。面板原有 HTTPS 或证书管理规则也应保留。

静态路由的核心规则是：

~~~nginx
root /var/www/cloudfn;
index index.html;
autoindex off;

error_page 404 /404.html;

location / {
    try_files $uri $uri/ =404;
}
~~~

不存在的页面应返回 HTTP 404，不能把所有路径都改写成首页的 HTTP 200。

完整 HTTP 模板位于 apps/website/deployment/nginx.conf。直接在宿主机使用时，将其中 root 改为实际网站目录，并注意一台服务器同一监听地址只能有一个 default_server。

### 4.3 开启 HTTPS

通过服务器面板或自己的证书管理流程为 cloudfn.cn 配置有效证书。

apps/website/deployment/nginx-https.conf.example 已使用以下示例路径：

~~~text
网站目录：/var/www/cloudfn
证书文件：/etc/nginx/ssl/cloudfn.cn/fullchain.pem
私钥文件：/etc/nginx/ssl/cloudfn.cn/privkey.pem
~~~

证书文件必须真实存在并与域名匹配，再启用此配置。证书路径不同则修改配置，私钥不进入网站公开目录。

HTTPS 示例包含 HTTP 到 HTTPS 的跳转，以及可选的 ACME 文件验证路径。证书申请采用其他方式时，按照证书工具的实际要求管理验证路径。

若使用独立 Nginx，可将示例作为 cloudfn.cn 的 server 配置加入 conf.d，避免与已有同域名配置重复。随后在服务器执行：

~~~bash
sudo nginx -t
sudo nginx -s reload
~~~

这里的命令用于目标服务器；本源码交付没有操作你的域名、证书或服务器。

## 5. 方式二：Docker 部署

适合服务器已安装 Docker 与 Compose 的情况。

先在本机补齐配置并生成 `apps/website/dist/`，再将仓库源码或保持相同目录层级的 Docker 所需文件传到服务器：

~~~bash
pnpm --filter @cloudfn/website release
docker compose -f apps/website/compose.yaml up -d --build
docker compose -f apps/website/compose.yaml ps
~~~

`apps/website/Dockerfile` 使用官方 nginx:stable-alpine 镜像，仅复制生成的 `apps/website/dist/` 和 Nginx 静态服务配置。默认没有后端进程。

Compose 的构建上下文是仓库根目录，`apps/website/Dockerfile.dockerignore` 只放行官网发布结果与所需 Nginx 配置，并覆盖根目录对 dist 的常规忽略规则。先执行官网 `release`，再构建镜像。单独执行 Docker 不会自动生成页面。

`apps/website/compose.yaml` 默认将容器端口绑定到：

~~~text
127.0.0.1:8080
~~~

这个地址仅供服务器本机访问，适合由已有 Nginx、宝塔或其他前置服务为 cloudfn.cn 提供 HTTPS，并反向代理到 127.0.0.1:8080。

可以通过 WEBSITE_PORT 调整本机端口：

~~~bash
WEBSITE_PORT=8081 docker compose -f apps/website/compose.yaml up -d --build
~~~

此时前置服务应指向 127.0.0.1:8081。

### 前置 Nginx 代理示例

在已配置好 cloudfn.cn 证书的 HTTPS server 中，可使用：

~~~nginx
location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
}
~~~

这是宿主机的前置代理配置，不要添加到容器的静态 nginx.conf 内。容器内仍只提供静态文件，不代理 CloudFn API 或其他后端。

### 若要直接公开 HTTP 端口

在没有其他进程占用 80 端口、并且确实需要直接提供 HTTP 时，可将 compose 的 ports 修改为：

~~~yaml
ports:
  - "80:80"
~~~

这个修改会将服务暴露到外部网络。正式域名访问仍应按实际方案配置 HTTPS；默认 Compose 模板本身不申请证书，也不自动开放服务器网络规则。

### 日志和更新

查看容器状态与日志：

~~~bash
docker compose -f apps/website/compose.yaml ps
docker compose -f apps/website/compose.yaml logs --tail=100 website
~~~

更改网站信息或页面后，先重新构建 `apps/website/dist/`，再重新构建并启动镜像：

~~~bash
pnpm --filter @cloudfn/website release
docker compose -f apps/website/compose.yaml up -d --build
~~~

Compose 示例按日志文件大小轮转，避免日志无界增长。这不是按天数执行的留存策略，也不保证满足任何特定留存期限；主办者应依据实际运维与适用要求配置日志采集、保存、访问和清理。

如需锁定镜像以便重复部署，可在验证后将 Dockerfile 中的镜像标签固定到选定版本或 digest，并按自己的更新流程维护。

## 6. 缓存、访问与前端行为

随附 Nginx 配置提供：

- HTML 和其他文档每次使用前重新验证缓存。
- CSS、JavaScript 和图片缓存 1 小时；文件未使用内容哈希，因此不设置 immutable。
- 只接受 GET、HEAD；其他方法返回 405。
- 不提供目录列表，不启用 PHP、API 或服务器端执行。
- 未知路径返回 404 页面，保留 404 状态。
- 拒绝常见源配置路径和隐藏文件；为 .well-known 留出验证路径。
- 全局输出基础内容类型、引用策略、禁止嵌入和 CSP 响应头。
- 浏览器只加载本站脚本、样式和图片；CSP 禁止脚本建立数据连接和提交表单。

这些规则与本静态网站的实际功能对应。若后续添加统计服务、外部资源、登录、在线执行或上传，应一并调整功能说明、隐私说明和服务配置，并按照实际变更处理相关事项。

所有主要产品、文档、主办者与备案信息均存在于 HTML 中；JavaScript 仅增强代码复制等浏览体验。移动导航和 FAQ 使用 HTML 原生 details 元素。不要将备案展示改成必须等待远程脚本才能生成的内容。

## 7. 发布后检查

在实际服务器完成部署后，检查以下页面：

| 地址 | 预期 |
| --- | --- |
| https://cloudfn.cn/ | 首页正常加载 |
| https://cloudfn.cn/product.html | 产品介绍完整 |
| https://cloudfn.cn/docs.html | 文档与代码可阅读 |
| https://cloudfn.cn/about.html | 主办者、域名、邮箱为真实资料 |
| https://cloudfn.cn/privacy.html | 与实际网站功能及日志处理一致 |
| 一个确定不存在的路径 | HTTP 404，而不是首页 200 |
| 所有页面底部 | 已配置的真实备案信息和链接一致 |

可在自己的终端检查响应：

~~~bash
curl -I https://cloudfn.cn/
curl -I https://cloudfn.cn/does-not-exist-check
curl -I https://cloudfn.cn/assets/brand/cloudfn-mark.svg
curl -X POST -i https://cloudfn.cn/
~~~

分别检查正常页面与图标、404、405，以及安全和缓存响应头。手机上检查导航、长文和页脚排版；禁用 JavaScript 后仍应能阅读核心页面和主办者、备案信息。

如果更新后仍看到旧页面，先核对实际 Web 根目录是否为新 `apps/website/dist/` 内容，再检查浏览器和前置 CDN 缓存。不要把源码根目录上传后又靠地址重写掩盖目录错误。

## 8. 公安联网备案展示说明

本源码提供真实网站内容及信息配置位置，备案申请仍需通过官方平台按实际情况办理。

新乡市公安局的办事指南说明：按平台要求填写真实合法信息；审核完成后，从备案平台下载备案图标并复制备案编号 HTML，将代码放在网页底部，图标显示在编号之前。[1]

深圳市公安局说明网站名称应按照网站内容填写。[2] 因此，网站名称、产品介绍、主办者、域名和联系方式应与实际情况及提交资料一致。

未取得编号时保持相关配置为空，是基于上述办理顺序及真实性要求的实现方式，不是“显示空白即可通过”的审核承诺。静态源码部署成功也不等于完成 ICP 或公安联网备案。

参考来源：

1. [新乡市公安局：全国互联网安全管理服务平台—网站备案办事指南](https://gaj.xinxiang.gov.cn/bsfw/bszn/wlaqgl/1309662.html)
2. [深圳市公安局：公安联网备案对备案网站的网站名称有什么要求吗？](https://ga.sz.gov.cn/ZT/HLWSYSQ/CJWT/content/post_11621205.html)
3. [深圳市公安局：如何下载公安联网备案图标及编号？](https://ga.sz.gov.cn/ZT/HLWSYSQ/CJWT/content/post_10705416.html)
4. [Nginx：静态路由与 try_files](https://nginx.org/en/docs/http/ngx_http_core_module.html#try_files)
5. [Nginx：响应头与继承规则](https://nginx.org/en/docs/http/ngx_http_headers_module.html#add_header)

## 9. 交付与验证边界

本交付提供源码、可部署静态页面和配置模板，没有直接修改现有 CloudFn 服务、官网部署、域名解析或备案记录。

部署模板已按静态站点规则整理。本次开发环境未提供 nginx 或 docker 可执行文件，因此没有在此环境执行 Nginx 配置加载或容器启动验证。部署到实际服务器后，应执行 nginx -t 或 docker compose 的配置和运行检查，再进行上面的访问验证。

