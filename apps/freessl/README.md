# CloudFn FreeSSL

独立的公开证书申请应用，目标地址为 https://freessl.cloudfn.cn。React / TypeScript 前端、Go 1.26 后端、lego v5.10.3、SQLite WAL 与持久任务队列。现有 CloudFn 云函数运行时不参与证书签发。

支持邮箱验证码登录、腾讯云 DNSPod／阿里云 DNS／Cloudflare 授权、单域名／多域名／通配符、RSA-2048／ECDSA P-256、自动续期、PEM／ZIP 下载、全版本吊销、邮件通知、账户停用与管理员审计。**续期成功后，用户仍需安装新证书和配套私钥。**

也支持无需 API 密钥的**手动 DNS 验证**：首页入口或申请页选择验证方式，获取 TXT 后自行添加解析，再点击检查继续签发。手动模式适用于其他支持 TXT 的公开 DNS 平台；每次续期需要重新验证，平台提供临期提醒。

**CNAME 委托支持免用户 API 密钥的自动续期**：用户一次性添加 `_acme-challenge` CNAME，平台只在自有验证区维护临时 TXT。委托目标按账户与基础域名随机生成，根域名与对应通配符共用一条，其他子域名独立配置。同账户后续申请和续期复用原目标，撤销后的目标不再分配。每次签发、续期都会重新核验 CNAME 和新的 TXT 证明；续期完成后用户仍须下载并安装新证书。

## 本地运行

需要 Node.js 24.24.0、pnpm 11.25.0、Go 1.26.0。工作区只使用根 pnpm 锁文件；Go 依赖由本应用的 go.mod / go.sum 固定。

```bash
# 仓库根目录
pnpm install --filter @cloudfn/freessl --frozen-lockfile
pnpm --filter @cloudfn/freessl build
cd apps/freessl
go build -trimpath -o dist/freessl ./server
install -d -m 700 data/private
dist/freessl keygen data/private/keyring
```

按 [运行配置示例](deployment/runtime.env.example) 配置实际 SMTP 和联系邮箱。密码文件需要 0600，目录需要 0700；不要将密钥、环境文件或生成的证书放进仓库、dist 或公开目录。

```bash
export FREESSL_PUBLIC_ORIGIN=http://127.0.0.1:8090
export FREESSL_LISTEN=127.0.0.1:8090
export FREESSL_DB_PATH=data/freessl-staging.sqlite
export FREESSL_KEY_FILE=data/private/keyring
export FREESSL_ACME_ENV=staging
export FREESSL_CONTACT_EMAIL=你的运维邮箱
export FREESSL_ADMIN_EMAILS=你的管理员邮箱
export FREESSL_MAIL_FROM=实际发件邮箱
export FREESSL_SMTP_HOST=实际SMTP主机
export FREESSL_SMTP_PORT=587
export FREESSL_SMTP_USER=实际SMTP用户名
export FREESSL_SMTP_PASSWORD_FILE=data/private/smtp-password
dist/freessl
```

SMTP 强制使用经过 CA 验证的 STARTTLS 或 465 隐式 TLS。没有日志验证码、邮件旁路或内置测试账号。首次成功验证的邮箱创建独立账户；管理员权限仅由部署配置中的邮箱白名单决定。

开发前端可运行 `pnpm dev:freessl`，Vite 将 `/api` 代理到 127.0.0.1:8090；这时后端的 `FREESSL_PUBLIC_ORIGIN` 应设为实际 Vite 地址（例如 http://127.0.0.1:5173）。

## 接口与权限

写操作要求同源 Origin 和 `Content-Type: application/json`。Cookie 是 HttpOnly、SameSite=Strict，HTTPS 下使用 Secure 与 `__Host-` 前缀。会话 12 小时有效，涉及私钥下载、DNS 凭据变更、账户停用和吊销时要求最近 10 分钟内验证邮箱。OTP 为 8 位随机数、10 分钟有效、最多尝试 5 次，数据库只保存带密钥摘要。

| 接口 | 行为 |
| --- | --- |
| `POST /api/auth/code`、`verify`、`logout` | 发送验证码、验证登录、撤销会话 |
| `GET /api/auth/me`、`POST /api/auth/disable` | 当前身份、停用本人账户 |
| `GET/POST /api/dns-credentials` | 授权列表、新增加密凭据 |
| `PUT/DELETE /api/dns-credentials/{id}` | 更新凭据、停用授权；从不回显密钥 |
| `POST /api/dns-credentials/{id}/test` | 排队验证 DNS 写入与传播，完成后清理 |
| `GET/POST /api/certificates` | 列表、创建异步申请 |
| `GET/PATCH /api/certificates/{id}` | 详情、修改 `autoRenew` |
| `GET /api/certificates/{id}/dns-challenges` | 本人手动申请的 TXT 名称、类型、值、用途、有效期与任务状态 |
| `POST /api/certificates/{id}/dns-challenges/check` | 使用同一持久订单排队检查 TXT，成功后继续签发；不扣新签配额 |
| `GET /api/dns-delegations`、`POST /api/dns-delegations` | 本人 CNAME 委托列表；传入 `domain` 生成或复用专属目标，不接受自选目标或用户密钥 |
| `POST /api/dns-delegations/{id}/test` | 异步检查 CNAME、平台 TXT 写入／传播及准确清理，返回任务 ID，不消耗签发配额 |
| `DELETE /api/dns-delegations/{id}` | 近期邮箱验证后撤销委托，关闭关联证书的自动续期并停止相关任务；已有版本保留 |
| `POST /api/certificates/{id}/cname-delegations/check` | 配置 CNAME 后继续原等待任务，不重复创建订单或扣新签配额 |
| `POST /api/certificates/{id}/reissue`、`revoke` | 异步重签、吊销所有版本 |
| `GET /api/certificates/{id}/versions/{version}/download?file=...` | `bundle.zip`（默认）、`cert.pem`、`chain.pem`、`fullchain.pem`、`privkey.pem` |
| `GET /api/jobs`、`/api/jobs/{id}` | 本人任务列表和状态；列表可用 `certificateId` 按本人证书筛选 |
| `GET /api/admin/overview`、`POST /api/admin/users/{id}` | 管理员指标／审计、停用或恢复账户 |
| `POST /api/admin/jobs/{id}/retry` | 管理员近期验证后重新排队失败任务；保留原任务与审计 |
| `GET /internal/metrics` | 独立监控令牌保护的 Prometheus 指标，Caddy 公网入口拒绝此路径 |
| `GET /api/config`、`GET /healthz` | 公开非秘密配置、数据库存活检查 |

创建证书请求：

```json
{
  "name": "我的网站",
  "keyType": "rsa2048",
  "autoRenew": true,
  "bindings": [
    { "domain": "example.com", "credentialId": "已保存的授权ID" },
    { "domain": "*.example.com", "credentialId": "已保存的授权ID" }
  ]
}
```

异步接口返回 HTTP 202 和 `jobId`，创建证书额外返回 `id`。提交时携带 `Idempotency-Key` 可避免重复请求创建任务。域名逐项绑定本人 DNS 授权，不同区域可以使用不同平台。域名与其通配符共用 TXT 名称，必须使用同一项授权。仅接受公开 DNS 名称，不接受 IP、URL、保留域名或任意 CA 地址。

手动模式在上述创建请求中设置 `"validationMethod": "manual_dns"`，`bindings` 仅填写 `domain`，不提供 `credentialId`；无需预先保存 DNS 凭据。自动模式为 `dns_api`，省略时保持原自动行为。手动模式强制 `autoRenew=false`，后续开启自动续期会被拒绝。

### 手动 DNS 流程

1. 创建任务后后台生成并加密保存 ACME 订单、私钥和 CSR，然后将任务暂停为 `waiting_dns`，释放 worker 和锁。详情页显示全部 TXT，提供复制按钮；刷新页面、服务重启和数据库恢复后继续使用同一订单。
2. TXT 包含本次新生成的域名控制权证明及 CA 所需验证值；同一名称的多个值需并存。即使 CA 使用缓存授权，平台也会检查本次新的证明。页面只暴露公开 TXT 和有效期，不返回账户密钥、订单 URL、CSR 或私钥。
3. 用户添加解析后点击检查；缺少记录时继续等待，可重复检查。检查接口每用户每分钟最多 6 次，同一进行中任务重复点击返回原任务；核验成功后调用 CA，遵守 `Retry-After`。仅在初次创建 CA 订单时消耗平台 CA 预算。
4. 等待上限取本地 24 小时与 CA 订单／授权有效期的最早值。过期申请释放证书名额，重新签发时获取新 TXT；已签发版本始终保留。等待中的申请计入用户证书容量，防止绕过配额。
5. 平台不创建或删除手动 TXT。签发后保留本次记录清单供用户准确删除；私钥迁入加密证书版本后清除订单中的副本。临期提醒明确要求重新签发、添加新 TXT，并下载安装。

数据库自动将旧证书迁移为 `dns_api`；新增加密的 `manual_orders` 也纳入备份校验、恢复和密钥轮换。升级前仍须备份数据库，旧镜像无法处理手动任务，不应使用旧镜像管理已接受手动申请的数据。

### CNAME 委托流程与平台配置

创建证书时使用 `"validationMethod": "cname"`、`"autoRenew": true`，`bindings` 仅提供域名，方式与手动模式一致。返回的证书包含 `delegations`：`name`、`target`、`domain`、状态及最近验证时间。平台生成目标，用户不能提交别人的委托 ID 或自选目标。尚未配置 CNAME 时为 `waiting_dns`，释放 worker 并预占容量，24 小时后超时释放；未确认委托前不创建 CA 订单。确认操作限每用户每分钟 6 次，使用同一签发任务。

用户在 DNS 控制台添加类型为 CNAME 的解析，名称与目标均按页面展示；需要控制台自动补全时使用相对主机名。CNAME 不能与同名 TXT 或其他记录共存，Cloudflare 应选择“仅 DNS”。签发完成后持续保留该 CNAME，平台按原有 ARI／实际有效期调度自动续期。移除解析生效后，或在平台撤销委托，将阻止后续签发；已有证书需另行吊销才会失效。

运维需配置**平台自己的**验证区域与最小权限 DNS 凭据。将 `deployment/delegation.example.json` 填写并保存为 `/etc/cloudfn/freessl/delegation.json`（0600），通过可选 `deployment/delegation.compose.yaml` 只读挂载，设置 `FREESSL_DELEGATION_FILE=/run/secrets/delegation.json`。支持与用户授权相同的三家提供商；字段仍为其对应 `secrets`。`zone` 是提供商实际管理的区域，`delegationZone` 必须是其中的专用子域名，例如区域 `example.com` 下的 `acme.example.com`。也可独立托管验证子区并将 `zone` 配为实际子区。委托区域在已有账户使用后应保持稳定；更换区域需重新配置 CNAME。

平台密钥不通过用户 API 保存或返回，启动时在内存加密封装；实际写入使用加密持久日志保存当时凭据快照，以支持重启、密钥更换与源 CNAME 移除后的准确清理。写入仅允许数据库分配的随机目标；禁止目标继续指向外部 CNAME。没有配置平台验证区时，公开配置返回 `cnameDelegationAvailable=false`，原有 API／手动模式仍可用。平台配置文件须独立备份，不能将实际秘密加入镜像或 Git。

数据库迁移至 schema 3，新增公开的 `delegations`、`delegation_bindings` 和任务的 `delegation_id`；完整数据库备份会保存这些映射，原有秘密及日志的加密、恢复、轮换机制继续适用。

### DNS 凭据字段

| provider | secrets | 权限 |
| --- | --- | --- |
| `dnspod` | `secretId`、`secretKey` | 域名／区域查询、记录查询、新增和删除 |
| `alidns` | `accessKeyId`、`accessKeySecret` | 区域查询、记录查询、新增和删除 |
| `cloudflare` | `apiToken` | 限定 Zone 的 Zone:Read 和 DNS:Edit |

每项授权绑定明确的 `zone`，如 `example.com`。按云厂商实际支持的粒度限制权限；某些列表查询可能需要额外的只读权限。不要使用主账户密码或 Cloudflare Global API Key。

## 签发、续期和故障恢复

- 默认 100 个账户、1,000 张有效证书、每账户 10 张有效证书、每张最多 10 个域名、每账户滚动 24 小时内 3 次新签／手动重签。排队和运行中的签发预占证书名额；失败申请和已过期版本不占有效名额，重新签发时再次检查容量。自动续期单独排队、优先处理。
- 自动模式每次签发／续期都在每个实际验证名称写入随机 TXT 探针并验证传播，证明当前授权仍可用；不依赖 CA 缓存的域名授权。ACME 成功后主动停用对应授权缓存。手动模式要求用户添加本次新的 TXT 控制权证明。独立的“测试授权”任务使用区域内随机名称。
- 权限探针直接向全部当前权威 DNS 查询，要求响应具有权威标志并且都包含本次随机值，支持截断后的 TCP 重试。探针不读取递归 TXT 缓存，避免先缓存即将删除的探针值、再阻塞 CA 挑战；CA 的常规递归和权威传播检查继续执行。
- 全局并发为 2，同一 DNS 区域和实际 TXT 名称通过数据库锁串行处理，包括重叠区域与 CNAME 目标。任务保存重试时间与租约，启动时恢复被中断任务，先清理旧记录再重试。
- 在 DNS API 调用前加密记录写入日志，保存当时的授权快照；删除时匹配本次 TXT 值。Cloudflare 使用支持重启恢复的记录查询／删除适配；DNSPod 和阿里云清理包含准确名称过滤和分页。
- 每次续期生成新的私钥，保留历史版本；吊销会逐个吊销全部版本，成功后才更新最终状态。
- 优先使用 ARI 建议窗口，遵守 ARI 查询间隔；无可用 ARI 时，在实际证书生命周期约三分之二处续期。支持有效期缩短，不固定天数。
- 暂时错误最多自动重试 5 次，遵守 CA `Retry-After`；失败保留已有证书，通知用户。终止失败设置冷却期，避免调度器不断重新创建失败任务。更新 DNS 授权或手动切换续期开关可重新检查。
- 证书有效期与域名会出现在 CA 和公开 CT 日志中。平台的临期提醒针对受管理证书，不代表已经检测用户服务器实际安装的证书。
- 所有 vendor 错误均转换为固定、安全的错误信息，不向日志／浏览器暴露原始 API 请求、DNS 密钥或私钥。

## 密钥、备份与恢复

凭据、证书材料、ACME 账户密钥、待完成的手动订单及 DNS 操作日志使用 AES-256-GCM，AAD 绑定数据类型、用户或记录 ID。主密钥不在数据库中，丢失主密钥将无法恢复这些材料。

主密钥文件为 `key-id:base64-32-byte-key`，每行一把密钥，首行为当前加密密钥。文件权限必须为 0600（只读 0400 也可），拥有者为服务 UID。数据库与 keyring 分开备份。

维护操作均要求先停止服务，由同一数据库的 OS 文件锁防止与运行进程并发：

```bash
dist/freessl backup /data/freessl.sqlite /private-backups/freessl-20261215
dist/freessl restore /private-backups/freessl-20261215 /new-data/freessl.sqlite /private/keyring
dist/freessl rewrap /data/freessl.sqlite /private/new-keyring
```

备份通过 SQLite `VACUUM INTO` 生成一致性数据库，附带 SHA-256 清单及所需密钥 ID。恢复检查摘要和全部密文，拒绝覆盖已有目标。轮换时先在 keyring 首行添加新的随机密钥并保留旧行，运行 `rewrap`；确认全部材料能读取及备份已更新后，再移除旧密钥。轮换会撤销旧会话与未使用验证码。

## 部署与上线验收

1. CI 工作流 `.github/workflows/freessl.yml` 构建、测试并导出 Docker 镜像；生产服务器只加载／拉取审核后的镜像。后端以 UID 65532 运行，独立 SQLite 数据卷，0.5 CPU／512 MiB 限制。
2. 使用 `deployment/compose.yaml` 作为现有编排的合并片段，保持原项目名及私有网络；挂载主密钥、SMTP 密码和非秘密运行配置。私有文件须由 UID 65532 读取。
3. 测试环境使用独立数据库／卷。应用记录数据库的 ACME 环境，拒绝把 staging 数据库直接切换为 production。
4. 在三家 DNS 平台准备专用测试域名和限定权限凭据，完成 staging 的根域名、通配符及混合区域签发，检查 TXT 清理和失败恢复。
5. 增加 `freessl.cloudfn.cn` 到目标服务器的 DNS 解析，合并 `deployment/Caddyfile`。确认可信代理 IP 与实际 Caddy 地址一致，前置代理覆盖客户端转发头。
6. 在全新 production 数据卷完成至少一次真实签发，检查系统信任链、域名集合和私钥匹配；验证邮件投递与安装文档。
7. 小规模开放注册，监控管理员面板中的排队／失败任务、待清理 DNS、失败邮件和健康端点。对长期排队、清理记录及邮件失败设置外部告警。当前部署按运维选择使用管理员邮箱接收告警，邮件投递失败记录到 systemd 日志。
8. 验证原官网、控制台和真实云函数调用仍正常。回滚时仅切换新服务镜像和路由，保留其数据卷、密钥及原站点证书卷。

当前代码包含本地隔离测试；测试 CA／DNS 结果不能替代三家真实 DNS、SMTP、正式 CA 及公网验收。实际执行结果应记录在 `docs/freessl/VERIFICATION.zh-CN.md`。

### 监控与告警

在生产主机私有目录生成独立的随机监控令牌文件（至少 32 字符、0600、UID 65532 可读），用 `deployment/monitoring.compose.yaml` 作为第三个合并片段挂载。主密钥和 SMTP 密码不用于监控鉴权。默认不开启该接口。

本机监控代理访问 `http://127.0.0.1:8190/internal/metrics`，携带 `Authorization: Bearer ...`。令牌只存放在代理的私有凭据文件中。Prometheus 的抓取配置可使用：

```yaml
scrape_configs:
  - job_name: cloudfn-freessl
    metrics_path: /internal/metrics
    static_configs:
      - targets: ['127.0.0.1:8190']
    authorization:
      type: Bearer
      credentials_file: /private/freessl-metrics-token
rule_files:
  - /etc/prometheus/freessl-alerts.yaml
```

可将 `deployment/alerts.yaml` 安装到上述规则位置，并按运维选择配置 Alertmanager 接收渠道。指标覆盖排队时间、运行／失败任务、DNS 待清理、邮件失败和三天内到期的受管理证书，不含用户邮箱、域名或秘密。外部监控与接收人配置仍需部署者准备；代码仓库中的规则本身不会发送告警。

### 本机备份与管理员邮箱告警

生产环境必须提供 `FREESSL_OPERATOR_NAME`，服务条款与隐私页面显示该主办者。实际值从服务器私有 `operations.json` 读取后写入生产环境文件。

`deployment/backup.py` 安装为 `/usr/local/sbin/cloudfn-freessl-backup`，以 root 执行 `staging` 或 `production`。脚本读取 `operations.json` 的数据库／密钥备份目录，将私有文件分别保存到两个 0700 目录，短暂停止所选 FreeSSL 服务，使用相同服务 UID 的隔离容器运行一致性备份，再恢复服务。随后通过无网络的临时卷执行实际恢复，校验全部加密记录、各表数量与内容摘要；恢复数据的服务 UID，并且仅使用备份中的秘密文件启动隔离服务、确认健康。不会重启现有官网、控制台或 Caddy。配套 `cloudfn-freessl-backup.timer` 每天本地时间 03:30 后五分钟内运行。

手工恢复到新卷后，也须将恢复数据目录及 SQLite／锁文件的属主设为服务 UID 65532，再启动应用；备份原件保持 root 所有。

备份快照不自动删除；磁盘不足 1 GiB 或不足数据库四倍时拒绝新备份。备份报告记录实际恢复结果。当前用户选择的两个目录在同一系统盘，提供文件与权限分离，不代表异地或不同磁盘的灾难恢复。

`deployment/monitor.py` 安装为 `/usr/local/sbin/cloudfn-freessl-monitor`，由配套 timer 每分钟读取本机健康检查与令牌保护指标。覆盖不可达、长期排队、DNS 未清理、失败任务／邮件、临期、磁盘和备份过期。告警按持续时间触发，每四小时最多重复一次，恢复后发恢复通知。`--mode check` 只检查，`--mode test` 发送通道测试。

按部署者选择，`operations.json` 设置 `alertChannel=email`，`alertDestination` 为生产 `FREESSL_ADMIN_EMAILS` 中的邮箱，`alertCredentialFile=/etc/cloudfn/freessl/smtp-password`。主机监控进程独立于 FreeSSL 应用，使用实际 SMTP 配置发信，投递失败记录 systemd 日志。秘密与告警状态均仅保存在私有文件中。安装并验证四个 systemd 单元后启用两个 timer；生产卷和路由就绪后再执行首次生产备份及通道测试。

### 新版 UI 与交互预览

新版采用浅色 CloudFn 视觉、三步申请、证书详情独立页面和 Hash 路由；首页直接填写域名，默认推荐 CNAME 委托。支持草稿恢复、搜索筛选，以及邮箱复验后继续原下载。完整实现、验证边界及隔离预览运行方法见 [UI 重构记录](../../docs/freessl/UI-REDESIGN.zh-CN.md)。

### 浏览器验收

构建前端后，通过仅编译进测试程序的本地 fixture 运行真实网页与 API：

```bash
# 终端一，apps/freessl 下；Ctrl+C 停止
FREESSL_BROWSER_FIXTURE=1 go test -timeout 20m -run '^TestBrowserFixture$' -v ./server
# 终端二，同一目录；首次运行准备浏览器依赖
python3 -m pip install playwright==1.60.0
python3 -m playwright install chromium
python3 tests/browser.py
```

每次运行浏览器脚本前重启 fixture，确保测试邮箱和申请配额从空数据开始。脚本仅接受 127.0.0.1，使用测试邮件箱、内存 DNS 和测试签发器；这些入口和替身不会编译进生产二进制。覆盖 1440px 与 390px 的登录、三家授权、混合域名／通配符、响应中断后幂等重试、任务、ZIP、续期开关、运维审计与退出；另覆盖不保存 API 凭据的手动入口、TXT 复制、刷新恢复、缺失记录重试、签发与下载。截图和报告生成到根目录的 `outputs/freessl-browser/`（已忽略）。CI 同时运行此检查并保留截图。

单机方案的容量目标尚需实际运行指标确认。SQLite、keyring 与服务器任一项丢失都会影响服务；CA 已完成签发但进程尚未保存结果时中断，恢复可能重新创建订单，因此正式 CA 验收还需核对重试与限额记录。

## 检查

```bash
# 仓库根目录；Go 1.26 在 PATH 中
pnpm check:freessl
cd apps/freessl
go vet ./server/...
```

测试包括登录／OTP 限流、跨用户访问、混合 DNS 授权、私钥下载二次验证、配额与幂等、区域锁、动态续期和 ARI、CA 限流、DNS 日志恢复、备份／恢复／密钥轮换，以及通过本地 ACME 测试服务验证真实 lego 的 CSR、签发和吊销流程。没有向生产 CA 或用户域名发送测试请求。
