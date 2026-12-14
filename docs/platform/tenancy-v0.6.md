# CloudFn Lite v0.6：多租户实现与使用

> Monorepo 路径说明：本文件位于 `docs/platform/`。文中的平台内部路径（`deploy/`、`lib/`、`tests/`、`scripts/` 等）相对于 `apps/platform/`；先在仓库根完成 `pnpm install --frozen-lockfile` 与 `pnpm run build:packages`。需要直接运行下文脚本时，先 `cd apps/platform`。

v0.6 使用“用户身份 → 工作空间成员权限 → 不可变存储作用域”的模型。工作空间就是租户；函数、版本、业务数据、文件、限流和执行准入归属于工作空间。用户可以加入多个空间，服务账号通过 API Key 访问明确允许的函数和环境。

## 快速开始

1. 登录控制台。已有账号第一次访问时，会得到一个保留原数据的“个人工作空间”。
2. 用左侧工作空间选择器创建团队空间。名称可以修改，访问标识 `slug` 在本版本保持不变。
3. 在“团队与权限”复制自己的用户 ID。邀请方填写对方 ID，选择角色后生成一次性链接；也可使用由受信身份提供方验证的邮箱。
4. 受邀方以匹配身份登录、打开链接、核对空间和角色，然后明确接受。生成邀请不会自动发送邮件或消息。
5. 在目标空间创建、调试并发布函数。生产入口为 `/t/:tenantSlug/f/:name`。
6. 外部程序在“服务密钥”中申请限定函数、环境和范围的 API Key。完整密钥只显示一次。

成员邀请与站点访问是两层权限。Sites 托管部署先验证访问者是否有该 Site 的访问资格；租户邀请本身不会扩展 Site 分享范围。当前部署维持既有私密访问范围。

## 角色矩阵

| 操作 | Owner | Admin | Developer | Viewer |
| --- | --- | --- | --- | --- |
| 查看空间和函数概要 | 是 | 是 | 是 | 是 |
| 查看、修改草稿 | 是 | 是 | 是 | 否 |
| 调试任意当前草稿 | 是 | 是 | 是 | 否 |
| 读取测试日志、测试 JSON 和文件 | 是 | 是 | 是 | 否 |
| 修改测试 JSON、上传和删除测试文件 | 是 | 是 | 是 | 否 |
| 生产调用、生产数据和文件操作 | 是 | 是 | 否 | 否 |
| 发布、回滚、删除函数、源码导出 | 是 | 是 | 否 | 否 |
| 查看生产日志和历史版本源码 | 是 | 是 | 否 | 否 |
| 管理服务密钥、查看审计 | 是 | 是 | 否 | 否 |
| 邀请和管理 Developer / Viewer | 是 | 是 | 否 | 否 |
| 授予或管理 Admin | 是 | 否 | 否 | 否 |
| 重命名空间 | 是 | 是 | 否 | 否 |
| 暂停 / 恢复、转移所有权、删除空团队空间 | 是 | 否 | 否 | 否 |

Viewer 的函数详情会在服务端去掉草稿源码、历史源码、输入输出和日志。Developer 的日志查询在 SQL 中限制为测试环境，历史版本只返回元数据。按钮显示不是授权边界；直接请求 API 也执行同样检查。

一个空间只有一个权威所有者。所有权在数据库中原子转移；目标必须是当前有效成员，原所有者成为 Admin。所有者不能通过普通成员接口被移除或降权。个人空间的不可变兼容映射受到保护，不能转移或删除；仍可主动邀请成员。

暂停后，业务请求、成员操作和 API Key 都不能继续访问该空间；所有者保留读取概要与恢复入口。删除仅支持已经清空函数、数据、文件及未结束任务的团队空间，实施软删除，不自动清除业务资料。

## 身份与兼容迁移

`tenant_users` 表示应用用户；`tenant_identities` 用精确的 `(issuer, subject)` 识别外部身份。邮箱仅作为联系资料或经过验证的邀请匹配条件，不用于自动合并账号。

`tenants.storage_scope_id` 是唯一、不可变的存储标识，继续作为已有资源表的 `owner_id` 使用。`owner_id` 在这里表示资源所属作用域，不再表示操作人。新增调用记录通过独立的 `tenant_id`、`actor_id`、`actor_type` 保存实际操作身份。

| 来源 | 个人空间存储映射 |
| --- | --- |
| 已有 Sites 用户 | 原可信 `oai-authenticated-user-id` |
| 自托管部署管理员 | 原 `selfhost-owner` |
| 新 OIDC 用户 | 新分配的 `tenant:…` 标识 |
| 新建团队空间 | 新分配的 `tenant:…` 标识 |

`0006` 是追加迁移，建立身份、租户、成员、邀请、服务账号、密钥、审计、租约、会话结构和约束，并为 invocations 增加可空归属列。它不改写历史资源行、不搬动对象、不关闭旧配额或不可变归属触发器。首次可信登录通过幂等事务建立用户和个人空间，支持并发首次访问。历史日志的新增 actor 字段保持空值，不虚构历史操作者。

原 `/api/functions/...`、`/api/logs`、`/api/export`、`/f/:name` 仅映射到当前登录用户的个人空间。工作空间切换不会改变这些旧路径的含义。服务 API Key 必须使用显式租户路径。

### 升级步骤

1. 自托管先使用既有停服联合备份工具保存 SQLite 与文件目录；不要只复制 SQLite 主文件。
2. 更新源码、执行锁文件安装和 `pnpm run build:selfhost`。托管 Sites 由发布流程应用迁移。
3. 自托管保持原 `DB_PATH`、`FILES_DIR` 和原管理员令牌，启动服务，自动应用追加迁移。
4. v0.5 的旧签名 Cookie 不再作为登录会话接受，需要重新登录。原管理员登录后继续看到既有个人函数和数据；OIDC 用户不会自动取得这些数据。
5. 在团队空间内建立新函数和成员关系。需要移动业务资料时应使用显式导出 / 导入设计；本版本没有“改 owner_id 搬家”接口。

## API 路径

租户业务路径中的 `tenantId` 是不可变 ID，函数入口中的 `tenantSlug` 是易读访问标识；请求体里的 tenant、owner 或 actor 字段不能覆盖可信上下文。

| 方法与路径 | 用途 |
| --- | --- |
| `GET /api/tenants` | 当前用户、可访问空间、默认个人空间 |
| `POST /api/tenants` | `{ name, slug? }` 创建空间 |
| `GET /api/tenants/:id` | 空间概要、用量和固定限额 |
| `PATCH /api/tenants/:id` | `{ name? , status? }`；状态变更仅 Owner |
| `DELETE /api/tenants/:id` | 删除空团队空间 |
| `POST /api/tenants/:id/transfer` | `{ userId }` 原子转移所有权 |
| `GET /api/tenants/:id/members` | 成员与当前有效角色 |
| `PATCH /api/tenants/:id/members/:userId` | `{ role }` 修改角色 |
| `DELETE /api/tenants/:id/members/:userId` | 移除成员 |
| `GET /api/tenants/:id/invites` | 邀请状态，不返回原始令牌 |
| `POST /api/tenants/:id/invites` | `{ role, targetUserId? , targetEmail? , expiresInHours? }`，二选一指定目标 |
| `DELETE /api/tenants/:id/invites/:inviteId` | 撤销邀请 |
| `POST /api/tenant-invites/preview` | `{ token }` 查看并核对邀请 |
| `POST /api/tenant-invites/accept` | `{ token }` 当前匹配用户明确接受 |
| `GET /api/tenants/:id/keys` | 密钥元数据、范围、过期与撤销状态 |
| `POST /api/tenants/:id/keys` | 创建限定服务密钥，返回一次原始 token |
| `DELETE /api/tenants/:id/keys/:keyId` | 撤销密钥 |
| `GET /api/tenants/:id/usage` | 用量与限额 |
| `GET /api/tenants/:id/audit` | 最近 100 条审计事件 |
| `/api/tenants/:id/functions/...` | 既有函数 / 存储 / 文件 API 加租户前缀 |
| `GET /api/tenants/:id/logs` | 按角色过滤执行记录 |
| `GET /api/tenants/:id/export` | 授权源码导出 |
| `GET, POST /t/:slug/f/:name` | 在 production 执行当前发布版本 |
| `GET, POST /api/tenants/:id/functions/:functionId/invoke?environment=test` | 在 test 执行当前发布版本 |

`invoke` 的 environment 可以为 `test` 或 `production`，缺省 production。它始终读取已发布代码，不执行请求里的 `code` 字段。任意草稿调试仍使用成员权限保护的 `/test`。

接口中的资源 ID、上传 ID、环境和租户需同时匹配。该检查也覆盖 HEAD、二进制 PUT、取消后的上传状态、旧路由、源码导出与文件清单。访问其他空间的 ID 不会因“知道 ID”而获得资源。

## 服务密钥

请求示例（在已登录、具备管理权限的同源控制台代码中执行）：

```javascript
const response = await fetch(`/api/tenants/${tenantId}/keys`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    name: "订单附件服务",
    functionIds: [uploadFunctionId],
    environments: ["production"],
    scopes: ["functions:invoke", "files:upload", "files:read"],
    expiresInDays: 30,
  }),
});
const created = await response.json();
// created.token 仅在本次创建响应中出现。请存入服务端密钥管理。
```

| Scope | 允许的能力 |
| --- | --- |
| `functions:invoke` | 调用白名单内已发布函数、访问明确允许的环境 |
| `files:upload` | 创建、查询、取消上传会话及 PUT 原始字节；函数内对应上传能力也检查该 scope |
| `files:read` | 查询文件元数据与列表、读取 / HEAD 文件内容；函数内 get/list 同样检查 |

密钥不能管理空间、成员或密钥，不能修改源码、发布、回滚、任意调试、读取执行日志或直接管理 JSON 存储。已发布函数本身可以按照它的业务逻辑读写所属 JSON 数据，因此授予 `functions:invoke` 前应确认函数行为。密钥没有函数通配符；函数最多明确列出 50 个。

密钥属于工作空间的服务账号，不属于当前浏览器会话。移除某位成员不会自动撤销此前创建的服务账号密钥；管理员应按服务用途明确撤销。密钥过期、撤销、服务账号停用或空间暂停后，后续请求会重新查验并拒绝。已经提交的业务写入不会因为随后撤销而回滚。

自托管调用：

```bash
curl --fail-with-body \
  -H "Authorization: Bearer $CLOUDFN_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"name":"Alice"}' \
  "https://functions.example.com/t/acme/f/hello"
```

托管 Sites 的机器调用还必须通过外层站点服务访问检查。平台服务凭据使用独立的 `OAI-Sites-Authorization` 请求头；应用密钥使用 `Authorization: Bearer …`。外层凭据由平台控制，不能放进浏览器、源码、示例或租户密钥页面。本版不自动授予或分发平台级访问凭据。

## 图片与文件

文件字节路径与 v0.4 一致：云函数创建上传会话 → 客户端 PUT 到受控地址 → 函数确认 ready 并保存业务 fileId。二进制不进入 QuickJS 输入或内存。

```javascript
import { createUploadClient } from "/cloudfn-upload.js";

const client = createUploadClient({
  tenantId: "ten_REPLACE_WITH_REAL_WORKSPACE_ID",
  endpoint: "/t/acme/f/file-upload",
});
const requestId = crypto.randomUUID();
const result = await client.uploadFile(file, { requestId });
```

SDK 检查同源地址、规范租户路径、函数和 uploadId、固定环境以及返回的可信租户头，拒绝错误作用域或重定向。服务端程序可以在同一 SDK 中提供 Bearer Key；密钥应具有函数调用、上传与读取范围。

用已发布函数测试上传时，可以使用 `/api/tenants/:tenantId/functions/:functionId/invoke?environment=test`，并为 Key 明确允许 test。生产 slug 入口始终固定 production。

控制台切换空间前会检查未保存代码、数据编辑、正在上传、备份和恢复任务。切换后重新挂载空间内容，过时异步响应不能覆盖新空间。浏览器备份清单记录来源 tenantId，恢复日志记录目标 tenantId，避免不同空间共用恢复进度。恢复仍创建新的 fileId，并要求当前用户对目标函数 / 环境有写入权限；不修改旧文件归属。

部署级 SQLite + 文件联合备份包含所有租户、身份、密钥哈希、会话及对象，只供服务器运维离线使用。租户导出不返回该备份。CLI 文件维护支持租户分页，HTTP 清理始终受租户权限保护。

## 自托管多人登录

必须保留 `ADMIN_TOKEN`，它提供初始个人管理身份，也用于会话哈希密钥。它不是所有租户的超级管理员凭据，不应分发给团队成员。

```dotenv
ADMIN_TOKEN=替换为至少32字符的随机秘密
PUBLIC_ORIGIN=https://functions.example.com
OIDC_ISSUER=https://identity.example.com/realms/team
OIDC_CLIENT_ID=cloudfn
OIDC_CLIENT_SECRET=身份提供方分配的客户端秘密
OIDC_CLIENT_AUTH_METHOD=client_secret_basic
```

在身份提供方登记精确回调：`https://functions.example.com/auth/oidc/callback`。支持 `client_secret_basic`、`client_secret_post`；公共客户端可省略 secret 并选择 `none`。未显式选择时，有 secret 默认 basic，无 secret 默认 none。Compose 已转发这些变量。

登录采用 Authorization Code + PKCE S256，并验证单次 state、浏览器绑定 Cookie、nonce、签名、issuer、audience、azp、exp 与 iat。JWKS 仅接受允许列表中的非对称签名算法，网络请求有超时和响应体上限，不跟随重定向。身份来自 ID Token 的精确 iss/sub；不保存提供方 access token 或 refresh token。

身份提供方、端点和公开应用来源必须使用 HTTPS。本地开发可以显式设置 `OIDC_ALLOW_INSECURE_LOCALHOST=true`，仅放宽 localhost / 127.0.0.1 / ::1 的 HTTP；不允许任意远端 HTTP。该开关未包含在生产 Compose 的默认转发项。

登录事务有效 5 分钟，保存在当前 Node 进程内且最多 1000 个；重启会使进行中的登录需要重新开始。当前 Node + SQLite 自托管部署按单实例设计。将来改成多实例时，需要共享登录事务或粘性路由，并另行设计数据与文件存储，不能直接把本机 SQLite / 文件目录当成多机共享架构。

登录会话 8 小时、每用户最多 10 个，数据库只存 keyed hash。退出立即删除当前会话；用户停用在后续请求生效；轮换 ADMIN_TOKEN 会使全部旧会话失效。浏览器 Cookie 为 HttpOnly / SameSite=Strict / HTTPS Secure；OIDC 临时绑定 Cookie 使用 SameSite=Lax 以接收正常回调。

部署管理员表单和 OIDC 启动请求按直连 IP 每分钟限制 10 次。反向代理下采用实际 socket 地址，不盲信 X-Forwarded-For；共享代理后的登录预算也会共享。本版本没有自动修改代理信任配置。

写操作需要同源证明；Cookie 驱动的 GET 函数调用也视为可产生写入，接受匹配 Origin 或浏览器 `Sec-Fetch-Site: same-origin`。明确 Bearer 凭据的服务调用可以不带 Origin。无效 Bearer 不会回退到同时存在的 Cookie。

## 并发、缓存与审计

| 预算 | v0.6 值 |
| --- | --- |
| 每用户拥有空间 | 最多 10，包含个人空间 |
| 每空间有效成员 | 最多 100，包含所有者 |
| 每空间待处理邀请 | 最多 100；默认 7 天，最长 30 天 |
| 每空间有效 Key | 最多 100；默认 30 天，最长 365 天 |
| 每空间执行并发 | 2，调试 / 生产 / 发布校验共用，数据库原子准入 |
| 自托管进程执行线程 | 默认 2，配置 1–8，总量仍受限制 |
| 托管 isolate 执行槽 | 2，执行与验证共用 |
| 静态源码校验缓存 | 每租户 32 条 / 512 KiB；总计 128 条 / 2 MiB |
| 每空间业务配额 | 50 函数，2000 JSON key / 10 MiB，1000 文件 / 1 GiB |

容量满时直接返回 `EXECUTION_BUSY`，不建立无界队列。每次宿主执行的 6 秒绝对截止时间包含初始化；租约保留额外 5 秒余量，在异常退出后可过期回收。正常完成先关闭本次能力，再释放租约。已发送到数据库的写入可能在超时后完成，不能把“超时”解释为“未提交”。

缓存保存静态校验结果，不保存运行上下文、用户数据或上次函数输出。租户分区来自可信网关。Node 沙箱 Worker 只接收 NODE_ENV / TZ / LANG，不继承管理员令牌、OIDC secret 或对象存储凭据。每次函数执行仍创建独立的 QuickJS Runtime / Context。

成员、邀请、密钥、空间状态与所有权变更和它们的管理审计在同一数据库 batch 中提交。函数 / 数据 / 文件管理变更和导出另行追加最小审计元数据，记录 actor、资源标识、环境、方法和响应状态，不记录代码、数据值或原始令牌。补充审计失败不会把已完成的业务操作改报失败；响应以 `x-cloudfn-audit-status: unavailable` 标记，运维日志留下固定告警。

函数执行记录保存 tenant / user 或 service-account actor。旧日志 actor 为空。现有性能面板的数据库调用数、SQL 数与响应准备耗时保持内部业务服务的统计边界，不包含新网关检查；v0.5 基准只代表当时版本和本地环境。

这是固定配额、共享计算和共享数据库的多租户版本。它没有套餐计费、专属数据库、跨租户迁移、付费 SLA、网络出站、异步队列或面向任意陌生代码的完整平台运营体系。

## 验证入口

```bash
pnpm test
pnpm run typecheck
pnpm run build:selfhost
pnpm run test:http
pnpm run test:files-http
pnpm run test:upload-http
pnpm run test:tenancy-http
pnpm run test:upload-cloudflare
pnpm run test:tenancy-cloudflare
```

`test:tenancy-http` 启动隔离 SQLite、真实 Node HTTP / QuickJS 和本地测试 OIDC 提供方，覆盖两名独立用户、旧归属、角色、定向邀请、Key、二进制上传、撤销及重启。`test:tenancy-cloudflare` 使用两个真实 workerd Worker 共享 D1 / R2，验证跨 Worker 租约准入与完整租户流程。测试使用合成身份，不要求真实第三方账号，也不写生产数据。

参考规范：[OpenID Connect Core 1.0](https://openid.net/specs/openid-connect-core-1_0.html)、[jose 官方实现](https://github.com/panva/jose)、[OWASP Multi-Tenant Security](https://cheatsheetseries.owasp.org/cheatsheets/Multi_Tenant_Security_Cheat_Sheet.html)。具体实现与测试以本版本源码为准。
