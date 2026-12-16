# FreeSSL 实施与验收记录

日期：2026-12-16。代码位于 `apps/freessl`。生产公网 https://freessl.cloudfn.cn 已启用，公开部署与本轮生产验收完成。

## 当前部署状态

| 项目 | 最终结果 |
| --- | --- |
| 生产镜像 | `cloudfn-freessl:4a190f65c9f79b9a8ce928eb021021056169f832`；[CI 49760855032](https://github.com/xujiehui/cloudfn/actions/runs/49760855032) 全部通过 |
| 新版 UI | 三步申请、搜索筛选、独立证书详情和手机适配已上线；真实公网及既有登录会话验收通过，详见 [UI 发布记录](UI-REDESIGN.zh-CN.md) |
| 真实签发 | Let's Encrypt 正式环境签发根域名及通配符 ECDSA P-256 证书；一个版本、一次 CA 下单额度事件，用户 DNS 凭据为零 |
| 下载与安装 | 真实邮箱近期验证、ZIP 下载及审计、系统信任链、SAN、私钥匹配、本机安装后 TLS 1.3 请求全部通过；临时私钥文件已删除 |
| CNAME 与续期 | 生产 CNAME 保留、自动续期已开启、实际 ARI 调度已应用；自动续期完整协议已通过本地 CA 测试，尚未经过真实生产续期窗口 |
| 缓存修复 | 真实递归缓存仍持有已删除 TXT 时，生产委托检查 9.1 秒完成；无关 TXT 保留，临时记录准确清理；未创建新的 CA 订单 |
| 运维 | 每日 03:30 后五分钟内执行本地备份，每分钟监控并通过管理员邮箱告警；正式证书及独立密钥备份恢复、恢复服务启动均通过 |
| 公网与原服务 | 网站 HTTPS、安全入口、桌面及手机浏览器通过；既有官网、控制台与 Caddy 健康 |
| 验收边界 | 按部署者要求，阿里云与 Cloudflare 真实验收不作为上线门槛，未声称实测通过；数据库与秘密备份在同一系统盘，未完成异地备份 |

以下按实施时间保留过程记录；早期“待完成”描述表示当时状态，以本节和文末最终验收为准。用户仍须将每次续期的新证书和配套私钥安装到自己的服务器。

## 已完成的实现

独立 React／TypeScript 网站、Go 1.26／lego v5.10.3 服务、SQLite WAL、加密存储、三家 DNS 授权、持久异步任务、ARI／实际有效期续期、邮件登录与通知、版本下载、全部版本吊销、账户停用、管理员失败任务重试、审计、监控接口、告警规则、离线备份／恢复／密钥轮换。首页、详情、安装教程和通知明确续期后需要用户安装新证书与新私钥。

## 本地实际验证

| 项目 | 实际结果与边界 |
| --- | --- |
| 前端 | `pnpm --filter @cloudfn/freessl build` 通过，包含 TypeScript 检查和生产构建 |
| Go | `go test -race -count=1 ./server` 与 `go vet ./server/...` 通过；生产二进制已以 `CGO_ENABLED=0` 本地构建，并在隔离 staging 数据目录完成启动、健康检查、静态资源、未登录 API 拒绝及无测试邮件箱入口检查；未连接外部 SMTP／CA |
| 真实 lego 协议 | 本地 TLS ACME 测试 CA 校验 JWS、DNS 证明、CSR 签名，返回证书链和 ARI；RSA／ECDSA、根域名／通配符、混合三平台、续期及全版本吊销通过。这里的 DNS 平台和 CA 是本地测试服务 |
| 密码与隔离 | OTP 尝试／频率限制、邮件失败、用户隔离、近期验证、ZIP 私钥权限、账户停用与管理员权限检查通过 |
| 任务与失败 | 并发提交配额、排队预占名额、失败／过期释放名额、幂等、重叠区域与 TXT 名称锁、凭据更新中断与重试、重启恢复、DNS 权限失效阻止联系 CA、保留已有版本、CA 限流与动态续期通过 |
| DNS 清理 | 加密写入日志恢复、保留用户其他 TXT、Cloudflare 分页与无进程内状态清理、DNSPod 后续分页记录清理、供应商限流脱敏通过；阿里云包含准确 RR 与分页实现，真实 SDK 交互待验证 |
| 备份 | 数据库与 keyring 分开备份后恢复、错误密钥拒绝、轮换后解密及会话撤销通过；数据是隔离测试数据 |
| 浏览器 | Playwright Chromium：1440px 桌面（6 个域名、三平台）和 390px 手机（2 个域名）通过登录、DNS 授权测试、申请、下载、续期开关、指南与退出；桌面另覆盖运维审计，以及服务端已接受申请但响应损坏后的重试（复用请求 ID，未重复创建证书）。无脚本／CSP 错误，无页面横向溢出 |
| 监控 | 独立令牌保护、未配置时关闭、无邮箱／秘密输出通过；告警规则已提供，尚未接入实际监控接收渠道 |
| Compose | 用非秘密示例配置替代尚不存在的生产 runtime.env 后，成功合并现有 cloudfn 项目；新增服务和独立卷，保留原三服务／网络 |
| Caddy | 在现有 Caddy 镜像中执行 `caddy adapt` 成功；仅解析配置，未改线上配置、未重载、未申请本站 HTTPS 证书 |

浏览器截图和 JSON 报告位于仓库根 `outputs/freessl-browser/`，属于本地忽略的验收产物。测试代码、fixture 和复现方法随源码保存。远端 [CI 49536696513](https://github.com/xujiehui/cloudfn/actions/runs/49536696513) 已成功，源码提交 `1ff25fcac7f158d1799d96a551daaddf8571e144`。前端生产构建、Go 竞态测试／vet、桌面与手机版浏览器验收、Docker 构建和镜像发布均通过。浏览器验收使用 Ubuntu 24.04 runner 预装的 Chrome，失败日志会以 CI annotation 保留；所有命令使用 Bash pipefail，防止日志管道覆盖错误。

[CI 发布镜像](https://github.com/xujiehui/cloudfn/releases/tag/freessl-1ff25fcac7f158d1799d96a551daaddf8571e144) 标签为 `cloudfn-freessl:1ff25fcac7f158d1799d96a551daaddf8571e144`，压缩归档为 7,118,224 字节，并附带 SHA-256 清单。服务器已下载并加载该镜像，归档 SHA-256 为 `832542fbda7bb0b2cf27b14af8e7648590707598e8b432f2baabe0aa38ea9f37`，与 GitHub 官方发布清单一致。资产 CDN 直连多次中断，镜像文件最终经 ghfast.top 下载；校验清单直接从 GitHub 获取，未通过校验的文件不加载。尚未启用公网路由。

实际 CI 镜像在生产主机使用临时 keyring、独立一次性数据卷和 loopback 8191 端口完成隔离验收：非 root（UID 65532）、只读根文件系统、0.5 CPU／512 MiB 限制、健康检查、静态资源与安全头、未登录 API 拒绝、测试入口及私密文件不可访问、监控令牌鉴权、数据库 0600／SQLite WAL、重启持久化、正常停止和数据库完整性均通过。该检查未发信、未签发证书，也未创建用户或任务；测试容器与卷已清理。报告及复现脚本保存在 `/opt/cloudfn/freessl-releases/1ff25fcac7f1/container-smoke.json` 和 `container-smoke.py`。

## 现有应用回归

- `pnpm run typecheck` 通过。
- `pnpm run check:workspace` 通过，识别 6 个应用／共享包。
- `pnpm run check:website` 通过，包括 22 个官网测试。
- 上传 SDK 的 15 个测试通过。
- 平台完整测试最终复核：310／310 通过。较早一次运行及单独复核曾在不同排队测试中出现 500ms 超时；随后完整复核通过。此文件及调度器未在本次实现中修改，保留这一计时敏感性记录。
- 现网只读核查：官网 HTTPS 首页返回 200，示例网关状态为 configured；控制台未登录 GET 返回 303 并跳转 `/auth/login`，HEAD 返回鉴权 401。未执行带账户的线上控制台和云函数调用回归。

## 上线前必须补齐与实测

1. 实际 SMTP／管理员邮箱的 STARTTLS、认证、OTP 投递与真实登录已通过，部署者已确认收到失败通知；签发成功通知已提交 SMTP。仍需检查其投递，以及实际续期／临期通知。发件使用 iCloud 邮箱，不声称已验证自有发件域名 SPF／DKIM／DMARC。
2. 分别准备 DNSPod、阿里云和 Cloudflare 的专用测试区域、最小权限凭据。使用独立 staging 数据卷，执行根域名、子域名、通配符、同记录并发、混合平台签发；核对实际 TXT 创建和清理。
3. 在真实 DNS／ACME staging 中验证错误密钥、云端授权撤销、传播超时、CAA、429／Retry-After、API 故障及中断后的清理。已有本地模拟测试不能替代这些步骤。
4. 准备并分开保存主密钥、数据库备份和监控令牌，指定独立备份位置；使用实际卷执行恢复演练，接入运维告警与接收人。
5. CI 构建及镜像隔离验收已完成，生产配置仍待启用。已清理本次开发产生的 Go 构建缓存，镜像加载后磁盘可用约 3.3 GiB；未清理现网镜像或数据卷。正式运行后需持续监控磁盘与备份余量。
6. `freessl.cloudfn.cn` DNS 解析已添加；Caddy 私网地址已核对。仍需将候选路由加入现有配置；本站 HTTPS 由 Caddy 负责。
7. 新建 production 数据卷，切换正式 CA 后完成至少一张真实证书签发。以 OpenSSL 或系统 X.509 工具验证信任链、SAN、有效期、私钥公钥匹配，再测试真实文件安装与续期提醒。
8. 先开放小规模试用，记录签发耗时、队列、内存、邮件投递、磁盘增长与失败原因；完成带账户的原官网／控制台／云函数回归，再扩大至容量目标。

截至 2026-12-15 已取得并验收 CI 镜像；当时未取得实际 SMTP／测试 DNS 凭据及独立备份位置，未执行真实签发、发信、DNS 修改、Caddy 重载或公开服务部署。后续 DNS 进展见下方 2026-12-16 记录。服务条款和隐私说明已有页面，主办者和服务联系信息需要部署者按真实资料核定。

## 公网部署准备进度（2026-12-15）

- 部署源码在独立分支 `codex/freessl-deploy-20261215`，首次实现提交为 `9ccb8eeb56d625f1dd889c18abac6a6c0f1c9c35`。原工作区的备案资料修改保留，未混入部署提交。
- 已推送 GitHub，修复浏览器环境后，[完整 CI](https://github.com/xujiehui/cloudfn/actions/runs/49536696513) 及镜像发布成功。公开的预发布只包含镜像与摘要，不含实际部署配置或秘密。
- 现网 Compose 和 Caddy 配置已备份到 `/opt/cloudfn/deployment-backups/before-freessl-20261215/`。候选配置仅增加 FreeSSL 服务和数据卷；逐项核对现有服务、卷及网络保持一致，Caddy 候选配置解析成功，尚未重载。当前候选目录为 `/opt/cloudfn/freessl-releases/1ff25fcac7f1/`，镜像固定到完整提交 SHA。
- `/etc/cloudfn/freessl/` 已准备互相独立的生产／staging 主密钥、单独监控令牌及不完整的 `runtime.env.pending`，均保存在私有目录中，未加入镜像或源码仓库。
- 当日运行中的官网、控制台及 Caddy 容器健康；只读检查官网入口 HTTP 200、控制台入口 HTTP 303 跳转登录。现网 Compose／Caddy 内容与部署前备份 SHA-256 完全一致。当日 `freessl.cloudfn.cn` 尚无 DNS 解析；后续已添加，见 2026-12-16 记录。尚未创建 FreeSSL 生产容器或数据卷。
- 仍待实际 SMTP／管理员与联系邮箱、域名 DNS 操作权限、三家测试域名及凭据、独立备份位置。候选配置和主密钥准备完成不代表公开服务已经可用。

## 继续上线所需配置

请将秘密直接保存在服务器私有目录，避免通过聊天、Git 或环境日志传递：

| 配置 | 待提供内容 |
| --- | --- |
| 邮件 | SMTP 与密码文件已填写；587 STARTTLS、真实 OTP 登录与失败通知投递已通过，更多通知场景待验收 |
| 维护身份 | 联系／管理员邮箱已填写并按部署者更换；服务条款所需的真实主办者名称仍待填写 |
| 站点 DNS | 已由部署者添加，2026-12-16 核验 `freessl.cloudfn.cn` A 记录为 `124.221.10.208`；无需另提供站点 DNS 写入凭据 |
| 三平台验收 | DNSPod 的真实 API、TXT 传播清理、ACME staging 根域名＋通配符 RSA-2048 签发已通过；下载／私钥匹配等待近期邮箱复验，生产签发待验收；阿里云 DNS、Cloudflare 仍需各自的测试区域与限定权限凭据 |
| 备份／告警 | 独立数据库备份目的地、与数据库分开存放 keyring 的位置，以及运维通知接收渠道 |

补齐后使用独立 staging 卷验收真实 SMTP 和三平台 DNS／ACME，再启用全新 production 卷、DNS 和 Caddy 路由，完成真实生产证书及原站点回归。`runtime.env.pending` 不能直接作为可用生产配置。

## DNS 与授权实测（2026-12-16）

- 站点 DNS 已由部署者添加，`freessl.cloudfn.cn` 解析到 `124.221.10.208`。添加解析不代表 Caddy 路由或公开服务已启用。
- `/etc/cloudfn/freessl/dns-credentials/test-dnspod.json` 已填写；JSON 结构、DNSPod 字段及 root／0600 权限检查通过，区域为 `cloudfn.cn`。测试不输出密钥值。
- 首次使用实际腾讯云 DNSPod API 验证：`DescribeDomainList` 鉴权成功，但返回域名数量为 0；直接对 `cloudfn.cn` 调用 `DescribeRecordList` 返回 `AuthFailure.UnauthorizedOperation`。随后确认 CAM 资源需要使用数字 DomainId。
- 首次检查在只读查询阶段停止，未创建 TXT 或 ACME 订单。部署者按 [DNSPod 官方资源格式](https://docs.dnspod.cn/dns/cam-resource-type/) 将 CAM 策略资源改为数字 DomainId 后，重新进行实际验证。
- 私有实测摘要保存在 `/opt/cloudfn/freessl-validation/latest-dnspod-authorization.json`；临时 TXT 测试脚本含写前记录与准确名称／内容清理，仅在前置查询通过后执行写入。

- **策略修正后实测通过**：`DescribeDomainList`、`DescribeRecordList`、`CreateRecord`、`DeleteRecord` 四个接口全部成功；随机测试 TXT 在两个权威 NS 和本机递归解析器均可查询，随后仅删除本次创建的记录。DNSPod API 和两个权威 NS 均确认该测试记录已不存在。
- 上述独立 DNS API 测试本身未申请 ACME 证书、未发送邮件。后续使用真实应用进行的邮件和签发验收见下节。

## 真实邮件与 ACME staging（2026-12-16）

- 部署者已补齐 SMTP／发件与管理员邮箱，并完成真实邮箱验证码登录；未直接写入用户、会话或修改近期验证时间。iCloud SMTP 的 465 端口连接超时，实测 587 STARTTLS、服务端证书验证、AUTH PLAIN 与发件人接受通过，配置改为 587。密码只从私有文件读取。
- 实际 CI 镜像通过独立 `cloudfn-freessl-staging` 容器、`cloudfn-freessl-staging-data` 卷和 staging keyring 运行；仅监听 `127.0.0.1:8191`。使用真实 SMTP、DNSPod 和 Let's Encrypt staging，没有公开路由或测试邮件箱入口。该实例不是生产服务。
- 应用的 DNS 授权验证任务 `be9e076b4c0aa1c8c7d241031b6c59e3` 成功，凭据经 API 保存并加密。
- 首次任务 `2733cc3b27f7300ec4b91a85940302bf` 的域名包含根域名、通配符及已被通配符覆盖的一级子域名。DNS 写入证明通过，但 CA 拒绝订单；失败通知已由部署者确认收到。使用同一 staging 账户仅重现下单参数后，CA 返回 HTTP 400／`urn:ietf:params:acme:error:malformed`，确认原因是通配符冗余覆盖；该诊断没有写入 DNS 或完成验证。所有记录已清理。
- 移除冗余子域名后，任务 `f518098b484d438d60afc708732aaac7` 成功签发 `cloudfn.cn`／`*.cloudfn.cn` RSA-2048 staging 证书，版本为 `5abf126d22852fe0c3c4d7689ef4d27d`。三条 DNS 日志均已清理，签发成功通知已提交 SMTP。尚不能计为生产 CA 证书或系统信任链验证通过。
- 补充申请前域名集合校验：拒绝通配符及其已覆盖的具体子域名组合；允许根域名＋通配符、深层子域名、不同区域和嵌套通配符。无效请求不创建任务或扣除配额；旧任务在联系 DNS／CA 前也执行同一校验。CA 参数拒绝显示明确且脱敏的提示。
- 服务器私有证据保存在 `/opt/cloudfn/freessl-validation/`：SMTP 预检、staging 实例、下单诊断与客户端状态；不将凭据、验证码、cookie、私钥或主密钥加入 Git。下载要求 10 分钟内的邮箱复验；实际旧会话请求返回 `403 recent_login_required`。新发出的复验码未使用即过期，下载文件／私钥匹配验收仍未完成。
- 独立备份位置、实际主办者和告警接收渠道仍未填写，阿里云／Cloudflare 测试配置仍未填写。生产容器、数据卷和公开 Caddy 路由尚未启用。

## 签发参数修复与测试实例更新（2026-12-16）

- 修复提交 `c925668a513741ba78cd720d533d09696043e05a` 已推送。[CI 49708126564](https://github.com/xujiehui/cloudfn/actions/runs/49708126564) 全部成功，包含 Go 竞态测试／vet、前端构建、桌面／手机浏览器验收及镜像发布。本地 Go 全套测试、vet 和前端构建也通过；部署 worktree 未安装前端依赖，本地前端构建在已同步的原工作区完成。
- CI 镜像 `cloudfn-freessl:c925668a513741ba78cd720d533d09696043e05a` 已加载并更新私有 staging 实例。归档为 7,119,868 字节，SHA-256 为 `f2b8201352875cb1bcf9a0237876e914de691cdceae30728bfb58ad95c110f8b`，与 GitHub 官方摘要／清单一致。归档经 ghfast.top 下载，清单直接从 GitHub 获取。新候选目录为 `/opt/cloudfn/freessl-releases/c925668a5137/`。
- 更新前确认无活动任务及待清理 TXT，创建本机数据库回滚副本并保留旧的停止状态容器。此副本只用于本次回滚，不能替代待准备的独立备份。更新保留同一 staging 卷、keyring、证书版本和真实登录会话。
- 对更新后的实际 API 复核：重复覆盖域名返回 `400 redundant_domain`，证书／任务／配额事件／DNS 日志／版本数量均不变；有效原申请重复提交复用原任务和证书；已有签发版本保持；旧验证会话不能下载私钥。数据库完整性、加密字段前缀和真实 DNS／SMTP 秘密不出现在日志的检查通过。
- 更新证据位于 `/opt/cloudfn/freessl-validation/staging-upgrade.json` 和 `staging-upgrade-acceptance.json`。现有官网、控制台和 Caddy 均健康；线上 Compose／Caddy 与部署前备份一致，公开路由仍未启用。

## 手动 DNS 验证补充（2026-12-16）

- 首页新增“手动 DNS 验证”入口；申请页可选择自动授权或手动 TXT，无 API 凭据时也可申请。详情页展示完整 TXT 名称、类型、值、用途和有效期，支持复制、刷新后继续及“检查 TXT 并继续签发”。签发后保留记录清单供用户准确清理。
- 手动订单、私钥和 CSR 加密持久化；等待期间任务为 `waiting_dns`，释放 worker／锁，预占证书容量但不消耗失败重试次数。重复检查复用原订单，不扣新签配额；每用户每分钟最多 6 次。最长等待 24 小时并取 CA 更短的有效期，过期释放名额并清除待用私钥。
- 每个订单要求新的 TXT 控制权证明，CA 缓存授权不能代替本次证明。平台不调用手动模式的 DNS 写入／删除接口。手动证书强制关闭自动续期，页面、成功通知和临期通知均说明需重新申请、添加 TXT 并安装新证书。
- 旧数据库自动将已有证书归为 `dns_api`；迁移幂等、等待任务的唯一约束、跨用户拒绝、缺失 TXT 不联系 CA、不写 DNS、私钥不回显、轮换／恢复后的订单解密以及过期处理均已本地验证。
- 本地 TLS ACME 测试服务验证 RSA-2048 与 ECDSA P-256 的手动流程：真实 lego JWS／CSR／签发链、根域名与通配符、多 TXT 并存、缓存 CA 授权时的新证明、关闭／重开数据库并替换 issuer 后续签、同一订单重试、下载与保存后中断恢复均通过。此项使用测试 DNS 与本地 CA。
- 前端生产构建、Go 全套测试及 vet 通过。浏览器 1440px／390px 的自动模式回归与无凭据手动模式均通过；手动覆盖首页入口、复制、刷新保持记录、缺失 TXT 后重试、签发与 ZIP 下载，未见横向溢出或脚本错误。新增截图为 `outputs/freessl-browser/manual-*.png`。
- 实现提交 `d88032876d469df194138dad7e9b82801b267f08` 的 [CI 49712697481](https://github.com/xujiehui/cloudfn/actions/runs/49712697481) 全部成功，包含 Go 竞态测试／vet、前端构建、桌面／手机自动及手动流程、Docker 构建与发布。官方发布归档为 7,141,014 字节，SHA-256 为 `7e58d3d1681c3daa6d17b3e4c4b562aa78ba0e74607ed86960b54dbfc88dd3aa`；校验清单从 GitHub 直接取得，归档经 ghfast.top 下载并验证后加载。
- 私有 staging 已更新到该 CI 镜像，镜像 ID 为 `sha256:c44e39610e776b2d54e79f115424b077e470ab8fe1ef1b1b478ea3d288ba17ee`。升级前备份数据库并保留停止的旧容器；使用原数据卷、keyring 与登录会话，既有版本密文逐项保持一致，旧证书正确迁移为 `dns_api`。候选与镜像证据位于 `/opt/cloudfn/freessl-releases/d88032876d46/`。
- **真实手动流程已通过**：使用 `freessl-manual-acceptance.cloudfn.cn` 申请 ECDSA P-256 证书，不向应用提供 DNS 凭据或绑定。先确认缺失 TXT 后回到等待，再由运维测试工具模拟 DNS 控制台录入页面展示的两条 TXT；本机递归解析生效后确认并继续同一任务。Let's Encrypt staging 成功签发，任务为 `5d62dfa3659472c90f19f724f3656165`，版本为 `0802beb63702684595abfa518418eb52`，仅创建一个证书版本。
- 测试工具使用已有 DNSPod 测试权限代替人工录入，具有私有写前日志，只删除本次准确名称／内容的 TXT；供应商 API 已确认这两条记录不存在。应用的手动证书无 DNS 授权绑定，任务未产生 `dns_journal` 行，也没有由应用操作 DNS。签发后 API 仍保留公开 TXT 清单供用户清理。
- 实例复核通过：数据库完整性／外键、迁移版本、11 行秘密密文格式、容器日志无实际 DNS／SMTP／主密钥、无活动签发及待清理记录。开启手动证书自动续期被拒绝；旧登录会话下载私钥仍返回 `403 recent_login_required`。成功通知包含手动续期与安装说明，已提交 SMTP（`sent`），尚未由收件人确认投递。未下载此次真实私钥，未声称完成实际下载／私钥匹配或系统信任链验收。
- 私有报告保存在 `/opt/cloudfn/freessl-validation/real-manual-staging-acceptance.json`、`real-manual-dns-journal.json` 和 `staging-manual-upgrade-acceptance.json`。现有官网、控制台与 Caddy 均健康，线上 Compose／Caddy 摘要与部署前一致。实例仍只监听 `127.0.0.1:8191`，使用测试 CA；公网路由和正式 CA 尚未启用。

## CNAME 委托与免用户密钥续期（2026-12-16）

- 首页与申请页新增 CNAME 委托模式，详情展示可复制的名称／目标及继续签发按钮；独立管理页支持生成、测试与撤销。用户无需提供自己的 DNS API 密钥。条款、隐私说明与指南说明持续签发授权、撤销方式和续期后的安装责任。
- 平台验证区使用独立私有配置，只接受平台分配的随机目标。每账户、每基础域名独立分配，同账户根域名与通配符共用记录，后续申请和续期复用；不同账户与已撤销目标不会复用。每次签发／续期核对用户 CNAME 直接指向本人目标，目标不能继续重定向，并添加新的随机 TXT 检查当前控制权与平台写入权限，CA 缓存授权不能跳过检查。
- 缺失 CNAME 的新申请暂停为 `waiting_dns`，不创建 CA 订单、不占 worker 或失败重试次数；检查沿用原任务，24 小时未完成则超时并释放容量。自动续期使用既有 ARI／实际有效期调度与独立配额。移除 CNAME 生效或撤销委托将阻止后续签发，已有证书版本保留。平台撤销需要近期邮箱验证，同时关闭关联证书自动续期并取消任务。
- 数据库加法迁移至 schema 3，保存公开委托映射和独立检查任务。平台 TXT 使用现有加密写前日志和准确值清理，支持源 CNAME 被移除、进程中断和密钥更换后的恢复；平台凭据不出现在用户接口。生产模板为 `/etc/cloudfn/freessl/delegation.json.pending`，秘密字段待运维填写，尚未启用生产配置。私有 staging 的平台验证区凭据仅使用已有授权的 DNSPod 测试密钥。
- 本地完整 Go 竞态测试及 vet 通过，前端生产构建通过。测试覆盖跨用户隔离、重复请求、委托复用、缺失／错误 CNAME 阻止访问 CA、ARI 触发自动续期且不消耗新签配额、续期失败保留版本、撤销与 CA 完成并发、准确清理、数据库重开／旧数据迁移和等待超时。RSA-2048／ECDSA P-256 的真实 lego JWS、CSR、根域名／通配符签发及续期通过本地 TLS 测试 CA。
- Playwright 的 1440px／390px API 自动、手动 TXT、CNAME 三种流程全部通过。CNAME 覆盖无用户密钥、首页入口、复制、缺失记录等待、刷新持久化、不改 CNAME 再次签发、ZIP 下载、委托测试及撤销；无脚本错误或横向溢出，已目视检查手机截图。产物为 `outputs/freessl-browser/cname-*.png`。
- 实现提交 `2db238fc0e8f663e2e7d54cd8272bdd09a44fd3e` 的 [CI 49717006770](https://github.com/xujiehui/cloudfn/actions/runs/49717006770) 全部通过，包括三种模式的桌面／手机流程及镜像发布。归档为 7,167,255 字节，SHA-256 为 `d00fda088c62d265584f973fe06db44fa971cd90f77793165b4faae794193aad`。官方清单和资产摘要直接从 GitHub 获取，归档经 ghfast.top 下载后校验加载；可选 Compose overlay 使用非秘密示例环境通过合并检查。
- 私有实例已升级到该 CI 镜像，镜像 ID 为 `sha256:faafda393bcb7054729f7527234a98a2507d54ee506d4819b234c5f2b7c8c856`，只读挂载 staging 平台验证区配置。数据库回滚副本已保存，旧容器保留停止状态；既有两个证书版本的密文、手动订单、验证方式与真实登录会话均保持。
- **真实 DNS 验证通过**：通过真实登录会话生成 `freessl-cname-acceptance.cloudfn.cn` 的专属目标，运维工具模拟 DNS 控制台添加 CNAME；两个递归解析器确认后，异步任务 `ea588c1c59847bf8ace454f4b5bb53f5` 成功检查 CNAME、在 `acme-staging.cloudfn.cn` 的平台目标写入新 TXT、核验传播并准确清理。用户接口没有提交 DNS 凭据。运维工具随后只删除本次 CNAME，供应商和两个权威 NS 均确认测试 CNAME 与平台 TXT 已不存在。
- 该账号本日 3 次新签名额已用完，因此本轮真实环境仅执行独立委托检查，没有修改配额或发起新 CA 订单。签发额度事件、原证书及版本数量均保持；CNAME 模式的真实外部 CA 签发／续期仍待有额度时验收，本地 TLS 测试 CA 的完整协议签发／续期已经通过。
- 实例复核通过：schema 3、数据库完整性／外键、原版本与手动订单保持、12 行秘密密文格式、stdout／stderr 无真实 DNS／SMTP／主密钥、无活动任务或待清理 TXT。证据保存在 `/opt/cloudfn/freessl-validation/real-cname-staging-acceptance.json`、`real-cname-dns-journal.json`、`staging-cname-upgrade-acceptance.json` 和 `/opt/cloudfn/freessl-releases/2db238fc0e8f/`。本轮未下载真实私钥。
- 官网 HTTPS 返回 200，控制台返回 303 跳转登录，原 Compose／Caddy 摘要保持一致。实例仍只监听 `127.0.0.1:8191`，公网与正式 CA 尚未启用；生产平台验证区的秘密仍需填入私有模板，独立备份、告警和其他原上线验收事项仍待完成。

## 生产 CNAME 验证区凭据验收（2026-12-16）

- 部署者已填写 `/etc/cloudfn/freessl/delegation.json.pending`。严格字段、秘密字段完整性和 0600 权限检查通过；提供商为 DNSPod，实际管理区域为 `cloudfn.cn`，专用验证子域为 `acme.freessl.cloudfn.cn`。实际密钥未进入聊天、源码或镜像。
- 使用该文件中的实际凭据，在专用验证子域下随机生成与应用目标格式一致的 `_acme-challenge.<随机值>` TXT，`DescribeDomainList`、`DescribeRecordList`、`CreateRecord` 和 `DeleteRecord` 全部成功。两个权威 NS 与本机递归解析器确认传播成功，随后只删除本次准确名称／内容的 TXT；供应商与两个权威 NS 均确认清理完成。此检查未创建 ACME 订单或发送邮件。
- 已将通过验收的配置原子保存为 `/etc/cloudfn/freessl/delegation.json`，权限 0600、UID 65532，供既有可选 Compose overlay 只读挂载；保留原 pending 文件以便部署者维护。尚未启用生产服务或改变 staging 的验证区与凭据。
- 私有证据为 `/opt/cloudfn/freessl-validation/delegation-dnspod-20261216T043926Z-9e3806ca.json` 和 `production-delegation-readiness.json`。原 Compose／Caddy 摘要仍与部署前相同，官网、控制台、Caddy 和私有 FreeSSL 测试实例均健康。
- 公网部署仍待 `operations.json` 中的实际主办者、独立数据库备份位置、与数据库分开的 keyring 备份位置，以及实际告警渠道／接收人。阿里云与 Cloudflare 的实测区域及凭据仍未填写；当前测试账号的滚动 24 小时新签配额仍为 3／3，CNAME 外部 CA 签发与续期验收仍待完成。此次凭据验收不表示公网部署已完成。

## 公网部署继续准备（2026-12-16）

- 部署者明确要求直接进行公网部署：告警先发送到管理员邮箱，三家 DNS 平台的真实授权验收不再作为此次上线门槛。平台功能仍保留三家支持，阿里云／Cloudflare 尚未取得真实测试证据，不声称实测通过。
- 主办者已填写，新增 `FREESSL_OPERATOR_NAME` 并在服务条款／隐私页面显示；生产启动要求提供有效主办者名称。生产环境文件、CNAME 验证区及独立监控令牌已准备，邮箱告警按部署者选择使用现有 SMTP；实际秘密保存在服务器私有目录。
- 本机数据库与秘密备份目录分别为 `/var/backups/cloudfn-freessl-db`、`/var/backups/cloudfn-freessl-keys`，权限 0700。实际 staging 数据库已完成一致性备份，使用分开保存的 keyring 在无网络临时卷完成恢复与全部密文验证，各表数量及内容摘要均与停止时的数据一致，原服务已恢复健康。成功报告为 `/var/backups/cloudfn-freessl-db/staging-20261216T045950Z-776557.report.json`。两处仍在同一系统盘，此项不计为异地灾难恢复。
- 新增可复用的主机备份脚本、每日备份 timer、每分钟健康／指标／磁盘／备份监控及管理员邮件告警 timer。告警覆盖持续时间、重复抑制、恢复通知与投递失败后的重试，本地四项行为测试通过。前端生产构建、Go 全套竞态测试及 vet 通过；本次完整 CI、生产实例、真实邮件告警和公网验收待记录。

## 生产公网启用（2026-12-16）

- https://freessl.cloudfn.cn 已启用，首页与生产 `/api/config` 返回 200，CNAME 模式可用。Caddy 管理站点 HTTPS，系统信任验证及 TLS 1.3 握手通过，本站证书有效至 2027-03-16；这不是用户申请证书的签发验收结果。
- 源码提交 `9becb9a11573d83e4353563d729d19b81ddfc22b` 的 [CI 49723205342](https://github.com/xujiehui/cloudfn/actions/runs/49723205342) 全部通过，包含前端构建、Go 竞态测试／vet、三种验证模式桌面／手机浏览器验收、主办者展示、四项告警行为测试及镜像发布。归档 7,167,203 字节，SHA-256 为 `6aa13a43231ea5073bce0c7c3e41344b915b731a371501524e692443cb2f9e37`，与 GitHub 官方清单及资产摘要一致；归档经 ghfast.top 下载后校验加载。
- 独立生产容器 `cloudfn-freessl-1` 运行该完整 SHA 镜像，镜像 ID 为 `sha256:4c8ae240cef3d00c4d993b5ae121088c3f2785996e91c9047992c3a3d6f6cfee`，只读根文件系统、UID 65532、0.5 CPU／512 MiB 限制。独立卷 `cloudfn_freessl-data` 从空库初始化，环境锁定 `production`，没有复制 staging 用户、会话、证书或 ACME 账户。本机端口为 `127.0.0.1:8190`。
- Caddy 新增单独主机路由；现有官网、控制台和 Caddy 容器 ID、启动时间保持，官网返回 200、控制台返回 303 登录跳转。原配置备份为 `/opt/cloudfn/deployment-backups/freessl-public-20261216T051046Z/`；生产发布证据位于 `/opt/cloudfn/freessl-releases/9becb9a11573/`，运维方法见其中 `OPERATIONS.zh-CN.md`。
- 真实公网的 1440px／390px 浏览器通过首页、CNAME 入口、服务条款主办者展示，无脚本错误、横向溢出或 staging 提示。公网 `/internal/metrics`、测试邮件箱、私密环境与 Git 路径返回 404；未登录证书接口返回 401，跨站 POST 返回 403。产物为 `outputs/freessl-production/`，私有检查报告为 `production-public-acceptance.json`。
- 初次生产数据库已实际分开备份并在隔离卷恢复验证；每日 03:30 后五分钟内备份 timer 和每分钟邮件告警 timer 已启用。主机监控实际执行成功，健康／指标可达、当前无活动告警。管理员邮箱通道测试已被真实 SMTP 接受；不声称收件人已经确认收取。
- 清理本次开发的可再生 Go 构建缓存后，可用磁盘约 3.2 GiB。生产服务空闲内存约 8 MiB，既有应用保持健康。两处备份仍在同一系统盘，未验证异地灾难恢复；按部署者明确选择，管理员邮箱使用现有 SMTP，三平台实测不作为本轮阻塞项。
- **尚待完成的生产证书验收**：已通过真实公开 API 向管理员邮箱发送登录验证码，等待部署者填写 `/etc/cloudfn/freessl/production-login-code`。客户端仅通过真实验证码建立会话，未直接写入用户／会话或修改验证时间。随后使用同一流程完成正式 CA 的 CNAME 根域名／通配符签发、近期登录下载、系统信任链、私钥匹配和本机 TLS 安装验证；完成前不将整体上线验收标记为通过。

## 恢复后实际启动复核（2026-12-16）

- 备份脚本补充恢复后权限处理：CLI 在新卷中恢复的 SQLite／锁文件和数据目录改回 UID 65532；原备份文件始终保持 root 所有。仅从秘密备份制作临时私有挂载副本，用备份中的环境配置和相同镜像启动恢复实例，禁用网络与公开端口，并验证实际服务健康后清理临时实例与卷。
- 生产备份已通过真实 systemd service 执行，报告为 `/var/backups/cloudfn-freessl-db/production-20261216T052441Z-3aceaf.report.json`；实际测试数据库复核报告为 `/var/backups/cloudfn-freessl-db/staging-20261216T052609Z-2b93a3.report.json`。两者均通过数据库／密文校验、各表一致性及恢复服务的健康检查，源服务已恢复。报告记录 `restoredServiceHealthy=true`、`restoreRuntimeUID=65532`、`restoreNetworkDisabled=true` 和 `onlyBackedUpSecretsUsed=true`。
- 首次生产验证码等待进程已明确返回 `408 email_challenge_expired`，代码文件仍为空，未创建生产用户或登录会话。已请求部署者准备好后再重发一次；未因等待超时重复发送验证码。公网和定时任务保持正常，正式用户证书的生产签发、下载与安装验收仍待真实邮箱验证。

## 正式证书与 DNS 缓存问题（2026-12-16）

- 部署者完成了真实生产邮箱登录。Let’s Encrypt 正式环境已为 `freessl-production-acceptance.cloudfn.cn` 与对应通配符签发 ECDSA P-256 证书，任务 `68edf57aecb1a2dc535ed8980f4855c2` 成功，版本 `b1b92289fdc8c1fef4effe6bb655e9c4`，有效至 2027-03-16。用户没有提交 DNS API 凭据，平台授权来自独立运维配置。
- 本次签发等待超过十分钟：权威 NS 及两个外部递归解析器已返回两条 CA TXT，但主机的 systemd-resolved stub 和 Docker 内部解析器仍缓存着刚清理的权限探针。只读诊断时，两处均为一条旧 TXT、零条 CA 值匹配、剩余 TTL 56 秒。原任务继续运行，缓存到期后签发完成；没有重启签发进程或重复下单。
- 私钥下载依照十分钟近期验证规则返回 `403 recent_login_required`，随后部署者再次完成真实邮箱验证。复用原证书和版本成功下载 ZIP，OpenSSL 系统信任链／服务器用途／域名检查、私钥与证书公钥匹配、根域名及通配符匹配全部通过。完整证书链和私钥实际加载到临时本机 TLS 服务，系统信任验证与 TLS 1.3 请求通过；下载审计已记录，临时下载的私钥已删除。
- 生产数据库仅有一个正式版本和一次生产 CA 额度事件，用户 DNS 凭据数为零，所有本次 TXT 均已清理。一次性 CNAME 持续保留用于自动续期，自动续期开关已开启，CA ARI 已将续期计划从生命周期回退值更新。生产会话为 Secure／HttpOnly／SameSite Strict。私有证据为 `production-certificate-acceptance.json` 与 `production-certificate-database-acceptance.json`。
- 已实现权限探针直接查询全部当前权威 NS 的修复，避免污染递归 TXT 缓存；CA 原有传播检查保持。新增测试覆盖全部权威一致、部分未传播、非权威应答拒绝、递归标志关闭与 TCP 截断重试；本地 Go 全套竞态测试和 vet 通过。CI、生产更新和真实缓存场景复核随后通过，见下节。

## 最终生产验收（2026-12-16）

- 缓存修复提交 `ad068f3bb000034b0c2491c3c9611a712cb9f7c8` 的 [CI 49730741666](https://github.com/xujiehui/cloudfn/actions/runs/49730741666) 全部通过。镜像压缩归档为 7,171,501 字节，SHA-256 为 `cfa83190731005d1695d92499f69b93269de61387a507160451aeb5fb93bb193`；官方摘要和清单直接从 GitHub 获取，归档经 ghfast.top 下载并校验后加载。生产镜像 ID 为 `sha256:b7fd89e9b4407287245412ee5a40db7bdf311fa07f5525e9270632dd73ef0927`，发布证据位于 `/opt/cloudfn/freessl-releases/ad068f3bb000/`。
- 只更新生产 FreeSSL 容器，既有加密证书版本、ACME 账户、两次真实登录会话、证书所有权及委托目标逐项保持；原官网、控制台与 Caddy 未重建，Caddy 配置未改动。升级前配置保存在 `/opt/cloudfn/deployment-backups/freessl-upgrade-20261216T061155Z/compose.yaml`。私有 staging 保持原镜像及独立数据卷。
- 在生产 Docker 网络执行独立委托回归：先让主机递归解析器缓存操作者 TXT，再删除该值，保留另一条 TXT，然后提交生产服务检查。任务 `569c3083b59fe86045f749af610fd481` 在 9.1 秒内成功，此时递归缓存仍持有已删除的旧值。应用未清理无关 TXT；测试工具随后准确删除自身 TXT 和测试 CNAME，供应商与全部当前权威 NS 确认无残留。该检查未下单、不消耗签发额度，也未改动正式证书的 CNAME。首次缓存预热设置超时发生在提交应用任务之前，其记录已准确清理，未计为应用验收失败。
- 实际生产邮箱登录后的 1440px／390px 浏览器检查通过，包含已签发状态、CNAME 指引、自动续期开关和单一证书版本，无脚本错误或横向溢出；截图中的邮箱已遮盖。本轮没有通过浏览器重复下载私钥或创建申请。证据为 `production-authenticated-browser-acceptance.json`。
- 最新正式备份由真实 systemd service 执行：`/var/backups/cloudfn-freessl-db/production-20261216T062238Z-43910e.report.json`。包含一个正式证书版本，生产服务暂停 0.85 秒后恢复；数据库、全部密文和表内容摘要一致，仅用备份秘密启动的无网络 UID 65532 恢复实例健康。备份和告警 timer 均 enabled／active，最近执行成功；当前监控无活动告警。
- 最终只读核查通过：生产数据库完整性／外键、一个正式版本、一次生产 CA 额度事件、零用户 DNS 凭据、零活动任务及待清理 TXT、下载审计、通知已提交 SMTP、CNAME 保留、自动续期及真实 ARI 调度。公网 HTTPS／安全检查通过，官网返回 200，控制台返回 303 登录跳转，既有容器健康。最终私有报告为 `/opt/cloudfn/freessl-validation/production-final-acceptance.json`；公开、部署及运维报告已更新为完成状态。
- 本轮上线按部署者明确范围完成。真实未来续期投递、长期运行容量、阿里云／Cloudflare 外部服务、异地备份及带账户的原控制台／云函数回归仍属于后续运行验证，不计为本次已经通过的项目。续期仍要求用户自行安装新证书与新私钥。
