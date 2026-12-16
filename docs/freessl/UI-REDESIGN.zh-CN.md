# FreeSSL UI 重构与交互预览

新版按已选择的浅色专业风格实现，沿用 CloudFn 标志和 `#6254DF` 品牌紫；首页 DNS 平台展示条按反馈删除。UI 代码在独立分支 `codex/freessl-ui-redesign`，已于 2026-12-16 发布到 https://freessl.cloudfn.cn。以下同时保留独立预览方法。

## 已实现

- 首页直接填写域名，邮箱登录后继续申请并保留输入；默认推荐 CNAME 委托。
- 三步申请向导，支持返回、刷新后的非敏感草稿恢复，以及响应中断后复用同一幂等键。DNS 凭据、OTP 和私钥不写入浏览器草稿。
- 证书列表支持名称／域名搜索、状态筛选和 ZIP 下载。独立详情页包含概览、DNS 验证、任务记录及版本，支持 Hash 链接、刷新和浏览器返回。
- 等待 DNS 优先展示配置与检查操作；签发成功优先提供下载；失败显示服务端原因。续期开关即时反馈，失败时恢复，保留历史证书版本。
- 私钥下载需要近期邮箱验证，验证成功自动继续原文件下载；更换账户时取消原账户操作。吊销、撤销、停用和手动重签显示确认说明。
- DNS API 授权、CNAME 管理、邮箱登录、分类安装指南、条款、隐私及运维页面统一样式。手机端可展开导航、证书列表转为卡片，详情完整呈现。
- 弹窗支持 Tab 循环、Escape 关闭及关闭后焦点恢复；正文至少 14px，主要按钮和续期开关的点击区域至少 44px。

## 接口与兼容

`GET /api/jobs` 新增可选 `certificateId` 查询参数。先验证证书属于当前用户，再按用户与证书筛选；不存在或其他账户的证书返回 404，未登录返回 401，拥有证书但没有任务返回空数组。无参数调用保持原有能力。不新增数据库字段或迁移。

页面采用 `#/certificates/:id/{overview|dns|tasks|versions}` 等 Hash 地址；Caddy 路由无需调整。签发、续期、配额、密码学与近期身份验证仍由现有服务端执行。

## 验证证据

- TypeScript 检查、Vite 生产构建、Go 全套竞态测试及 `go vet` 通过。
- 八组浏览器流程通过：1440px／390px 的 DNS API、手动 TXT、CNAME，以及 768px／320px 的页面和空状态。包含混合三平台六域名、RSA／ECDSA、重复提交、草稿恢复、Hash 刷新／返回、TXT／CNAME 复制与缺失后重试、ZIP、历史版本、撤销委托和续期开关。
- 下载复验的前端恢复测试模拟近期验证过期和错误验证码；真实服务端过期拒绝由 Go 安全测试覆盖。测试未绕过生产身份验证。
- 额外 20 组布局检查覆盖四种屏宽的列表、已签发、等待 DNS、失败和长域名详情，无横向溢出。键盘焦点与取消破坏性操作、管理员停用／恢复账户和重试失败任务、DNS 授权停用、跨用户任务拒绝通过。
- 普通服务二进制使用临时数据库及新生成的密钥验证首页与未登录 API，演示及测试邮件箱入口不可访问。该检查不发信、不向外部 CA 下单。
- 本地报告与截图位于 `outputs/freessl-browser/`，不提交示例下载的私钥。工作流加入独立预览状态与键盘／管理操作验收；远端 CI 状态以实际运行结果为准。

## 运行交互预览

```bash
# 仓库根目录，Node.js 24／pnpm 11.25／Go 1.26
pnpm --filter @cloudfn/freessl build
cd apps/freessl
go test -c -o /tmp/freessl-ui-preview.test ./server
FREESSL_BROWSER_FIXTURE=1 FREESSL_BROWSER_PREVIEW=1 \
  /tmp/freessl-ui-preview.test -test.run '^TestBrowserFixture$' -test.v -test.timeout 60m
```

打开 `http://127.0.0.1:18090/_fixture/preview`，点击“进入演示工作台”。辅助页提供内存邮件验证码和添加示例 DNS 记录的操作，可在新标签页保留辅助页，再返回产品页面继续验证。

预览包含已签发、等待 DNS 和失败示例；基线数据不占访客的三次新签额度。预览只监听 loopback，使用临时数据库、测试密钥、内存邮件、模拟 DNS 和测试签发器。辅助入口全部位于 `_test.go`，不会编译进正式二进制。停止进程后临时数据删除。请只使用示例数据。

运行浏览器验收时，从全新 fixture 开始：普通 fixture 执行 `python tests/browser.py`；启用 `FREESSL_BROWSER_PREVIEW=1` 的另一全新 fixture 执行 `python tests/preview_browser.py`。后者会修改示例账户、任务与授权；验收完成后重启得到干净演示数据。

**签发或自动续期完成后，用户仍需将新证书和配套私钥安装到自己的服务器。**

## 正式发布验收（2026-12-16）

- 发布提交为 `4a190f65c9f79b9a8ce928eb021021056169f832`，其中业务 UI 实现在 `678cba9`；后续修复使 CI 在切换浏览器测试阶段时等待旧 fixture 完全退出。[CI 49760855032](https://github.com/xujiehui/cloudfn/actions/runs/49760855032) 全部成功，包含构建、Go 竞态测试／vet、八组核心浏览器流程、二十组状态布局及键盘／管理操作验收、镜像构建与发布。
- 镜像为 `cloudfn-freessl:4a190f65c9f79b9a8ce928eb021021056169f832`，镜像 ID `sha256:6c85f53ff31acd9c1c1adf0dbe0adf0d4c403ab46eae9fabb8bbaba5e0ba0d4c`。归档 7,177,360 字节，SHA-256 为 `5e0d8cdb560f736547e33b07e4ff792bf93bf085f4a987942faeeb554edab83c`；校验清单及资产摘要直接从 GitHub 获取，归档经 gh-proxy.com 下载并核对两者后加载。
- 实际 CI 镜像先在无网络、UID 65532、只读根文件系统及一次性卷中启动；健康、静态资源、安全头、数据库完整性和权限、未登录拒绝、演示及私密入口不可访问均通过。一次性容器、卷和密钥已清理，未发信或访问外部 CA。
- 升级前实际备份与恢复通过，报告为 `/var/backups/cloudfn-freessl-db/production-20261216T091034Z-c999d5.report.json`。仅替换生产 FreeSSL 镜像；一个加密正式证书版本、ACME 账户、三个既有会话、证书归属及委托目标逐项保持。schema 仍为 3，Caddy 配置及原官网／控制台容器未改变。回滚配置为 `/opt/cloudfn/deployment-backups/freessl-upgrade-20261216T092540Z/compose.yaml`。
- 真实公网的 1440／768／390／320px 首页，以及真实既有会话的 1440／390px 列表、详情、Hash 刷新、证书任务筛选、版本和申请向导通过，无脚本／CSP 错误或横向溢出。生产 CNAME 默认选择正确；现有版本和自动续期保留。私钥下载实际触发近期邮箱验证；本次未请求验证码、下载私钥或新增 CA 订单。公网 HTTPS 使用系统信任 TLS 1.3，原官网返回 200、控制台返回 303 登录跳转。
- 升级后的正式备份也完成恢复服务启动及全部密文验证，报告为 `/var/backups/cloudfn-freessl-db/production-20261216T092848Z-8b1c1e.report.json`，包含原正式证书版本；生产服务暂停 0.84 秒后恢复。备份／告警 timer 正常，当前无活动告警。备份仍位于同一系统盘，不计为异地灾难恢复。
- 所有权威 NS 确认正式证书的 CNAME 持续保留。最终数据库完整性／外键、一个正式版本、一次既有生产 CA 额度事件、零活动任务及未清理 TXT 均通过。发布证据位于 `/opt/cloudfn/freessl-releases/4a190f65c9f7/`，最终私有报告为 `/opt/cloudfn/freessl-validation/production-ui-final-acceptance.json`；已遮盖邮箱的生产截图保存在 `outputs/freessl-ui-production/`。
