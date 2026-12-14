<p><img src="../../packages/brand/assets/cloudfn-logo.svg" alt="CloudFn Lite" width="300"></p>

# CloudFn Lite v0.7.0 · 有界并发与多工作空间云函数服务

一个可以编辑、调试、发布、调用和回滚 JavaScript 函数的简易云函数平台。执行发生在服务器端的 QuickJS WebAssembly 环境中；函数源码、版本、发布状态、执行记录和函数业务数据保存到数据库，页面刷新后仍然保留。

v0.7.0 按高并发优化实施方案的首轮 T01–T04 交付：4 槽自托管起点、认证前入口保护、有界短队列、按租户轮转调度、排队与执行租约分离，以及取消和停机回收。单租户仍为 2 并发 / 60 次每分钟。本版不新增数据库迁移，不改变原有数据归属；配置、错误契约、升级与回退见 [v0.7 并发说明](../../docs/platform/concurrency-v0.7.md)，压测用法见 [完整 HTTP 压测指南](../../docs/platform/concurrency-benchmark-guide-v0.7.md)。

v0.6.0 已提供多工作空间、定向成员邀请、Owner / Admin / Developer / Viewer 角色、限定函数与环境的 API Key、管理审计和数据库租约并发准入。现有用户的个人空间继续使用原有不可变存储归属，不搬动旧数据或文件；首次可信登录时幂等建立个人空间映射。

自托管支持可选 OIDC 独立用户登录与可撤销会话。完整角色矩阵和 API 示例见 [多租户使用与部署说明](../../docs/platform/tenancy-v0.6.md)。预热线程池、独立 QuickJS Runtime / Context 和有界校验缓存继续保留；历史基准见 [性能说明](../../docs/platform/performance-v0.5.md)。控制台原有性能计数仍只统计内部业务服务；v0.7 响应新增 `gateway_db_calls` / `gateway_db_statements`，覆盖本次网关身份、授权、租约、服务与补充审计操作。

本项目有两个部署入口，使用同一套业务 API、函数协议和管理界面：

| 部署方式 | Web 服务 | 持久化 | 访问方式 |
| --- | --- | --- | --- |
| Sites 托管 | Cloudflare Workers / Vinext | D1 元数据 + 私有对象存储文件内容 | 私密站点，使用当前 ChatGPT 账户登录浏览器访问 |
| 自托管 | Node.js 24 + 静态 React 控制台 | SQLite 元数据 + `FILES_DIR` 文件内容 | OIDC 独立用户；部署管理员初始身份；受限服务 API Key |

托管站点先验证外层 Site 访问资格，再校验应用内工作空间权限。工作空间邀请不会自动授予 Site 访问资格。托管服务调用须同时具备外层平台允许的服务访问凭据与内层应用 API Key；二者不能互相替代。当前私密站点的分享范围不随本版本更新而扩大。自托管服务器调用直接使用应用 API Key。

## 已实现能力

- 认证前的 HTTP 在途、粗粒度来源频率、有限来源表、请求体大小与读取期限保护；文件 HTTP 传输独立预算。
- 默认全局等待 8 个、每租户等待 2 个、2 MiB 载荷、500ms 期限；按可信租户轮转，排队不占执行租约。
- 客户端取消、排队过期、Worker 退出和停机的资源回收；可信执行状态与独立运维监控。
- 多工作空间创建、切换、重命名，所有者暂停 / 恢复及空空间删除；个人空间保留兼容归属。
- 定向单次邀请、成员角色与移除、原子所有权转移；邀请链接自行交付，不自动发送消息。
- 服务密钥只展示一次，数据库保存哈希；绑定工作空间、函数、环境与允许范围，支持过期和撤销。
- 服务端统一授权覆盖函数、调试、发布、数据、日志、导出、文件字节及上传状态；Viewer 只读概要。
- 同一租户跨托管实例使用数据库租约限制执行并发，校验缓存另有租户分区与进程总量限制。
- 创建、搜索、编辑和删除函数。
- Hello World、数据转换、输入校验、持久化设置、文件信息、文件上传和空白函数模板。
- 保存草稿；独立调试当前编辑内容。
- 发布不可变版本；HTTP 入口始终运行当前发布版本。
- 查看历史版本并回滚；回滚不会自动覆盖当前草稿。
- 查看真实输入、输出、错误、执行时长和函数日志。
- 调试与调用详情显示阶段耗时、数据库调用次数及缓存 / 执行器复用状态；HTTP 返回 `Server-Timing`。
- 成功静态校验使用最多 128 条 / 2 MiB 源码的 LRU 缓存；运行沙箱与业务数据按次隔离。
- 自托管启动时预热固定执行线程，支持故障替换、有界任务轮换和生产 Worker 预编译。
- 导出函数和版本的 JSON 资料。
- 函数内使用 `context.storage.get/set/delete/list` 持久化 JSON 数据。
- 数据按工作空间、函数和测试 / 生产环境隔离；管理页支持前缀搜索、分页、JSON 编辑、冲突合并和按环境导出。
- 有业务数据、文件、上传会话或待清理对象的函数禁止直接删除；代码发布与回滚保留已有业务数据和文件。
- 私有图片 / 附件的多选上传、真实进度、结果查询、取消、检查清理、下载、名称修订保护和环境隔离。
- PNG / JPEG / WebP 同源预览；普通附件以下载方式返回。文件内容不进入云函数沙箱。
- 云函数通过 `context.files.createUpload/getUpload/cancelUpload` 管理会话；客户端 PUT 字节后，函数核对 ready 并用稳定 key 保存业务引用。
- 独立 ESM 上传 SDK 保留 requestId / uploadId，处理丢失响应与显式恢复；同源演示页使用已发布函数，不自动创建或修改线上函数。
- 支持目录访问的浏览器可备份文件内容及 SHA-256 清单，并经校验恢复到指定函数 / 环境，生成旧、新文件 ID 映射。
- 自托管提供停服后的 SQLite + 文件对象联合备份和恢复工具，保留对象路径及删除保护标记。
- 服务端输入、代码、结果、日志大小限制，以及调用频率限制。
- 自托管后台鉴权、HttpOnly 登录 Cookie、同源写入检查、SQLite 迁移和数据备份脚本。

## 当前运行范围

支持命名导出的 `handler(event, context)`、能够在本次执行内完成的 `async` / Promise 计算，以及通过受控存储 API 读写 JSON、查询文件元数据和管理上传会话。适合 JSON 转换、字段校验、数据清洗、配置保存和轻量业务计算。

当前不提供 npm 包安装、模块导入、`fetch`、文件系统、原始数据库连接 / SQL、Node.js API、定时器、Cron 或持久异步任务队列。业务数据通过 `context.storage` 访问，文件信息查询与上传会话通过 `context.files` 受控访问。函数代码不能获得平台数据库、二进制文件或对象存储凭据，也不能选择其他账户 / 函数的数据空间。

| 限制 | 当前值 |
| --- | --- |
| 函数源码 | 64 KiB |
| 函数输入 / 输出 | 各 64 KiB |
| QuickJS 客体内存 | 24 MiB |
| CPU 执行预算 | 1000 ms 的执行时间检查，加独立的指令中断预算 |
| 函数整体截止时间 | 5000 ms，包含存储等待；自托管外层另设 6000 ms，包含线程与引擎初始化 |
| 每次日志 | 最多 100 条、总计约 16 KiB；单条约 2 KiB |
| 每个工作空间函数数 | 50 |
| 每个函数版本数 | 100 |
| 每个工作空间调用频率 | 每分钟最多 60 次，包含调试 |
| 每个工作空间发布频率 | 每分钟最多 20 次 |
| 日志保留 | 最新 1000 次调用 |
| 自托管执行并发 | 默认 4，可通过环境变量设置 1–8；Compose 默认上限 3 CPU / 4 GiB |
| 托管版单个 Worker isolate 执行并发 | 最多 2；共用有界短队列，跨 isolate 租户额度仍由 D1 租约裁决 |
| 执行等待队列 | 默认每进程 / isolate 8 个、每租户 2 个、合计 2 MiB、等待 500ms |
| HTTP 与文件在途 | 默认普通 HTTP 64、原始文件 HTTP 传输 4，互相独立 |
| 每个工作空间执行并发 | 数据库统一最多 2；包括调试、生产调用和发布校验，所有实例共享 |
| 静态校验缓存 | 全进程 / isolate 128 条、2 MiB；每租户最多 32 条、512 KiB |
| 单个存储 key | 最多 256 UTF-8 字节 |
| 单个存储 JSON 值 | 最多 32 KiB，嵌套最多 64 层 |
| 每次函数调用的 storage + files 操作 | 两者共享最多 20 次，同时在途最多 4 次 |
| 存储列表 | 每页最多 50 个 key 元数据，使用游标分页 |
| 每个工作空间业务数据 | 所有函数与环境合计最多 2000 个 key / 10 MiB JSON 值 |
| 管理页存储写入频率 | 每个工作空间每分钟最多 120 次 |
| 单个文件 | 10 MiB；允许零字节普通附件 |
| 每个工作空间文件预算 | 所有函数、环境合计 1000 个 / 1 GiB，包含待处理预留 |
| 活动上传 | 每个工作空间最多 2 个 |
| 上传初始化 | 每个工作空间每分钟最多 30 次；相同 requestId 的重放不新增会话 |
| 文件名 | 最多 200 UTF-8 字节 |
| 文件列表 | 每页最多 50 项，默认 20 项 |
| 上传会话 / 上传时限 | 会话 10 分钟；单次上传 60 秒，空闲读取 15 秒 |

执行预算不是严格的“恰好 1000 ms”墙钟保证。托管环境的时钟行为、初始化和原生操作会影响测量；指令预算保证普通死循环不依赖时钟推进。存储 I/O 等待使用整体截止时间约束。自托管在独立 Worker Thread 外设置 6 秒截止时间，超时后销毁执行线程；SQLite 也运行于独立数据线程，数据库锁等待不会阻塞 HTTP 主线程与执行监督。QuickJS 内存上限不代表整个服务进程只占用 24 MiB。

这是供本人或可信团队使用的初始版本。执行隔离、权限和资源限制已经落实，但它不承诺达到公开接收任意陌生人代码的多租户平台等级。

## 函数协议

```javascript
export async function handler(event, context) {
  const name = event.query?.name ?? event.body?.name ?? "World";
  context.log.info("收到请求", { name });
  return {
    statusCode: 200,
    body: { message: `Hello, ${name}!` },
  };
}
```

HTTP 请求转换成以下事件：

```json
{
  "type": "http",
  "method": "POST",
  "path": "/f/hello",
  "query": {},
  "headers": { "content-type": "application/json" },
  "body": { "name": "Alice" }
}
```

只有少量非敏感 HTTP 头会传入函数。管理员令牌、Cookie、站点身份头和平台数据库对象不会注入执行环境。

返回普通 JSON 值时，HTTP 状态为 `200`。也可以返回 `{ statusCode, body }` 来控制状态与 JSON 正文；`statusCode` 必须是 200–599 的整数。204、205、304 没有响应正文。HTTP 响应固定使用 JSON，不支持返回 HTML、二进制流或任意响应头。

`context` 提供本次调用身份、函数名、版本信息、`environment`、`log` 日志方法、`storage` 和受控 `files`。可以使用 `console.log/info/warn/error`，输出会进入同一次调用的日志。函数调用之间不共享 QuickJS 全局状态；跨调用数据请明确写入存储。

## 函数业务数据存储

`context.storage` 的所有方法均为异步，必须 `await` 需要完成的操作。

```javascript
export async function handler(event, context) {
  const key = "site-settings";
  if (event.method === "POST") {
    const title = event.body?.title;
    if (typeof title !== "string" || !title.trim()) {
      return { statusCode: 400, body: { error: "title 必须是非空字符串" } };
    }
    const options = Object.hasOwn(event.body, "ifRevision")
      ? { ifRevision: event.body.ifRevision } : {};
    const saved = await context.storage.set(key, { title: title.trim() }, options);
    return { statusCode: 200, body: { environment: context.environment, ...saved } };
  }
  return {
    statusCode: 200,
    body: { environment: context.environment, item: await context.storage.get(key) }
  };
}
```

调试写入的事件示例：

```json
{"method":"POST","body":{"title":"测试站点"}}
```

### 方法和返回值

| 方法 | 返回值 / 行为 |
| --- | --- |
| `get(key)` | `{ key, value, revision, bytes, createdAt, updatedAt }`；不存在返回 `null` |
| `set(key, value, options?)` | `{ key, revision, bytes, updatedAt }`；默认新增或覆盖 |
| `delete(key, options?)` | `boolean`，说明是否删除了记录；不传条件时删除不存在的 key 返回 `false` |
| `list({ prefix?, cursor?, limit? } = {})` | `{ items, nextCursor }`；items 只含 key、revision、bytes、createdAt、updatedAt，不含 value |

存储的 JSON `null` 与 key 不存在不同：前者 `get()` 返回含 `value: null` 的记录，后者直接返回 `null`。只允许有效 JSON；不支持 `undefined`、函数、BigInt、NaN、Infinity、循环对象或任意宿主对象。

`bytes` 和账户容量预算仅计算 JSON 值序列化后的 UTF-8 字节数。key 单独检查长度。列表前缀按字面值匹配，`%` 和 `_` 不作为通配符；游标只适用于原来的函数、环境和前缀。分页不是跨请求的数据库快照，并发新增 / 删除可能改变后续页。

### 数据隔离和版本行为

- 调试接口使用 `test`，发布后的 `/f/:name` 使用 `production`。`context.environment` 可读取但不能改写以切换权限。
- 相同 key 在不同账户、函数或环境内是不同数据。数据空间由经过认证的宿主绑定，event 中的 ownerId、functionId、environment 不授予访问权限。
- 同一函数的所有发布版本共享该函数的生产数据。发布与回滚代码都不会复制、恢复或清空数据。
- 此版没有跨函数共享数据空间，也没有将测试数据一键发布到生产的操作。
- 存在任何测试或生产数据时，函数删除返回 `STORAGE_NOT_EMPTY`。需先按环境导出并逐项删除数据。

### 并发保护

`revision` 是每次成功写入生成的新 UUID；删除再重建也会得到新的标记。

```javascript
const item = await context.storage.get("settings");
if (item) {
  await context.storage.set("settings", { ...item.value, theme: "dark" }, {
    ifRevision: item.revision
  });
} else {
  await context.storage.set("settings", { theme: "dark" }, { ifRevision: null });
}
```

`set` 使用 `ifRevision: null` 表示仅创建不存在的 key；传字符串表示只更新该修订。`delete` 可传字符串修订，但不接受 null。条件不满足返回 `STORAGE_CONFLICT`，应重新读取并合并后再重试。省略条件会执行无条件写 / 删，不能用来保证并发计数正确。管理界面会自动带上修订标记，遇到冲突保留本地编辑，并提供最新记录供手动合并。

### 失败与截止时间

每次存储写入独立提交。后续函数抛异常、超时或连接中断不会撤销已提交的数据。已经发给数据库的请求可能在调用结束后完成；调用超时不能证明写入失败。执行器关闭后拒绝新操作，迟到回调不会访问已经销毁的沙箱。

需要持久化的调用必须 `await`；不要依赖未等待操作在函数返回后继续执行。此版没有多操作事务 API、自动重试、TTL 或跨 HTTP 重试的幂等协议。涉及重试的业务应使用稳定的业务 key，并结合仅创建 / 修订条件判断；多个记录一起变更需要后续设计显式事务能力。

### 数据管理 API

以下是兼容个人空间的路径；团队空间须将 `/api/functions` 替换为 `/api/tenants/:tenantId/functions`。请求须具备当前环境的数据权限，API Key 不提供原始 JSON 数据管理权限：

| 方法与路径 | 参数与返回 |
| --- | --- |
| `GET /api/functions/:id/storage` | 查询参数 `environment`、`prefix`、`cursor`、`limit`；返回分页元数据、当前空间统计与服务限额 |
| `GET /api/functions/:id/storage/item` | 查询参数 `environment`、`key`；返回 `{ item, environment }` |
| `PUT /api/functions/:id/storage/item` | JSON `{ environment, key, value, ifRevision? }` |
| `DELETE /api/functions/:id/storage/item` | JSON `{ environment, key, ifRevision? }` |
| `GET /api/functions/:id/storage/export` | 查询参数 `environment`；下载当前函数当前环境的数据 JSON |

管理写请求必须显式指定 `test` 或 `production`。管理页面对生产写入与删除提供确认；这不是后端授权机制，服务端仍完整检查身份、归属、修订与配额。JSON 导出用于留存业务资料，本版未提供导入 / 恢复界面。

## 图片与文件存储

可在文件管理页上传，也可通过下述云函数会话流程上传。随后使用 `context.files.get(fileId)` 读取可用文件元数据，或使用 `context.files.list({ prefix, limit, cursor })` 分页查询。返回的 `downloadPath` 仍受登录保护；函数不能获取文件字节。`storage` 和 `files` 共享每次调用 20 次、最多 4 个在途操作的预算。

团队文件 API 的基础路径为 `/api/tenants/:tenantId/functions/:id/files`，个人空间仍兼容 `/api/functions/:id/files`，所有请求显式携带 `environment`。初始化使用 `POST /uploads` JSON，字节使用返回地址的 `PUT`，随后通过会话查询确认结果；名称修改 / 删除带 `revision`。文件与上传任务未清理完毕时，删除函数返回 `FILES_NOT_EMPTY`。详情、状态及请求契约见 [文件 API 与恢复说明](../../docs/platform/files-v0.3.md)。完整 Todo 增删查改代码见 [examples/todo-crud.js](examples/todo-crud.js)。

## 云函数主导上传（v0.4）

在控制台创建 `file-upload`，选择“文件上传”模板并发布，然后在同一已登录站点打开 `/examples/function-upload.html`。演示使用目标函数的 **production** 环境；调试仍使用 test。函数完整源码见 [examples/function-upload.js](examples/function-upload.js)，与控制台模板一致。

新增能力：`context.files.createUpload({ name, size, contentType?, requestId })`、`getUpload(uploadId)`、`cancelUpload(uploadId)`。已有 `get/list` 继续查询 ready 元数据。文件内容由客户端直接 PUT 到返回的私有同源平台地址，不进入函数的 JSON 输入或 QuickJS 内存。所有请求仍要求当前身份、函数归属和环境匹配，没有匿名上传、公开预签名 URL 或 CORS 扩展。

```javascript
import { createUploadClient } from "/cloudfn-upload.js";

const client = createUploadClient({
  endpoint: "/t/your-workspace/f/file-upload",
  tenantId: "ten_REPLACE_WITH_REAL_WORKSPACE_ID",
});
const requestId = crypto.randomUUID(); // 本次尝试保存下来，重试沿用。
const result = await client.uploadFile(file, {
  requestId,
  signal: abortController.signal,
  onSession: (session) => console.log(session.uploadId, session.status),
  onStage: (stage) => console.log(stage),
});
```

SDK 为独立 ESM，使用 fetch 显示实际阶段，不提供估算字节进度。它严格检查返回上传地址的同源路径、uploadId 和 production 环境，并禁止重定向。可信 Node.js 24 程序可传绝对 endpoint、可选 fetch 与认证 headers；浏览器仅接受当前来源。浏览器演示不嵌入管理员令牌。

模板的 `completeUpload` 是业务动作：先查会话确认为 ready，再以 `file:<fileId>` 和 `ifRevision: null` 保存 JSON 引用。重复完成会核对已有记录并安全复用，不覆盖不匹配业务记录。已完成会话不能取消，需到文件管理页明确删除；删除文件不会自动移除该引用。

PUT 响应丢失时，SDK 最多检查一次原会话；已确认 ready 时继续正常完成，其他状态返回带 requestId / uploadId 的可恢复错误。complete 响应丢失时不会自动重做业务完成；调用方显式调用 `completeUpload(uploadId)` 或用原 requestId 重试。停止本地传输不等于取消服务端会话。

所有新方法必须 await；未等待、函数异常或超时都不能保证撤销已提交的操作。storage 与 files 仍共享每次执行 20 次 / 4 个在途请求；每分钟 60 次函数调用还包括查询、取消和完成，SDK不会盲目轮询。方法、SDK签名、错误恢复与限额详见 [docs/function-upload-v0.4.md](../../docs/platform/function-upload-v0.4.md)。

## Monorepo 中的位置

当前应用位于 `cloudfn/apps/platform`，包名为 `@cloudfn/platform`。Node.js 24 自托管入口仍为 `deploy/server.ts`，托管 Workers / Vinext 入口仍为 `worker/index.ts` 与 `app/`；二者共用业务实现和控制台。

公共协议、品牌资源与上传 SDK 分别由根目录的 `packages/contracts`、`packages/brand`、`packages/upload-client` 维护，应用通过 `workspace:*` 依赖消费。`public/brand/` 与 `/cloudfn-upload.js` 是发布副本，不再作为作者源修改。执行应用的开发、构建或测试命令会先同步这些发布资源；同步前需先构建共享包。

整个仓库只使用根目录的 `pnpm-workspace.yaml`、`pnpm-lock.yaml` 和 pnpm 11.25.0。首次准备在 `cloudfn/` 执行：

```bash
pnpm install --frozen-lockfile
pnpm run build:packages
```

本文件后续不带 `--filter` 的应用命令默认在 `cloudfn/apps/platform` 执行；也可以在仓库根使用 `pnpm --filter @cloudfn/platform <命令>`。文档已集中到 `../../docs/platform/`，官网单独位于 `../website/`。

## 本地运行自托管版

要求 Node.js 24、pnpm 11.25.0（版本固定在工作区根 `package.json`）和可写的数据目录。先完成上面的根目录安装与共享包构建，再进入 `apps/platform`。无需安装 Docker。

```bash
pnpm run build:selfhost
export ADMIN_TOKEN="$(openssl rand -hex 32)"
export PUBLIC_ORIGIN="http://localhost:3000"
pnpm run start:selfhost
```

打开 `http://localhost:3000`，使用 `ADMIN_TOKEN` 登录。请通过自己的密码管理器保存令牌；终端环境变量在关闭终端后可能丢失。服务启动时会自动应用 `drizzle/*.sql`，默认数据库为 `data/cloudfn.sqlite`。

已有 Node 部署升级时，继续将 `DB_PATH`、`FILES_DIR` 设置为原数据库和文件目录的绝对路径。现在默认数据位于 `apps/platform/data/`，源码迁移不会自动移动旧数据；直接使用新的默认目录可能启动一个空数据库。通过根 pnpm 命令启动时，应用工作目录同样是 `apps/platform`。

服务默认仅监听 `127.0.0.1:3000`。部署到服务器时，建议保留回环监听并使用反向代理提供 HTTPS。需要容器内监听时，Dockerfile 已设置 `HOST=0.0.0.0`。

常用环境变量：

| 变量 | 说明 |
| --- | --- |
| `ADMIN_TOKEN` | 必填；至少 32 字符的随机管理员令牌 |
| `PUBLIC_ORIGIN` | 浏览器访问的真实来源，例如 `https://functions.example.com`；用于 Cookie 与同源校验 |
| `PORT` | 默认 `3000` |
| `HOST` | Node 直接运行默认 `127.0.0.1` |
| `DB_PATH` | SQLite 文件路径；默认 `data/cloudfn.sqlite` |
| `FILES_DIR` | 持久私有文件目录；默认 `data/files`，Docker 使用 `/data/files` |
| `FILE_UPLOADS_ENABLED` | 默认启用；设为 `false` 暂停新初始化和字节上传，保留读取、下载与清理 |
| `EXECUTION_CONCURRENCY` | 自托管同时运行的沙箱数量；默认 `4`，合法范围 1–8 |
| `EXECUTION_QUEUE_LIMIT` / `TENANT_QUEUE_LIMIT` | 全局 / 每租户等待条数，默认 8 / 2；前者设为 0 可关闭等待 |
| `EXECUTION_QUEUE_WAIT_MS` / `EXECUTION_QUEUE_BYTES_LIMIT` | 最大等待 500ms，合计最多 2097152 字节 |
| `HTTP_INFLIGHT_LIMIT` / `FILE_TRANSFER_CONCURRENCY` | 普通 HTTP 在途 / 文件 HTTP 传输，默认 64 / 4 |
| `TRUSTED_PROXY_IPS` | 明确可信代理的 IP 白名单；缺省忽略转发头，只使用 socket IP |
| `STATIC_DIR` | 静态控制台目录；默认 `selfhost-dist` |

登录 Cookie 有效期 8 小时，使用 HttpOnly 和 SameSite=Strict；HTTPS 下使用 Secure。Cookie 是随机不透明凭据，数据库只保存带服务端密钥的哈希；退出立即撤销该会话，修改 `ADMIN_TOKEN` 并重启会使全部旧会话失效。每名用户最多保留 10 个会话。`ADMIN_TOKEN` 仅代表初始部署管理员的个人身份，不绕过其他工作空间的成员授权。服务程序使用限定工作空间、函数、环境和范围的应用 API Key。

多用户自托管登录配置 `OIDC_ISSUER`、`OIDC_CLIENT_ID` 和按提供方要求设置的 `OIDC_CLIENT_SECRET`。在身份提供方登记固定回调 `https://你的域名/auth/oidc/callback`，使用 Authorization Code + PKCE S256。具体环境变量、验证规则和本地测试方式见 [v0.6 部署说明](../../docs/platform/tenancy-v0.6.md#自托管多人登录)。托管 Sites 继续使用平台身份。

## Docker Compose 部署

以下命令在 `cloudfn/apps/platform` 执行。Compose 的构建上下文已经改为工作区根 `../..`，Dockerfile 会从统一锁文件安装依赖、构建公共协议与 SDK，再构建自托管控制台和沙箱 Worker。容器保留 pnpm 的相对包链接与两级 `node_modules`；只复制 `apps/platform` 目录无法完成镜像构建。

已有 Compose 部署升级时，在 `.env` 中保留原 `COMPOSE_PROJECT_NAME`，或每次使用 `docker compose --project-name 原项目名 ...`。新目录的默认项目名可能变为 `platform`，进而创建新的空数据卷；启动前核对实际使用的仍是原 `<项目名>_cloudfn-data` 卷。新部署可以使用默认项目名。

```bash
cp deploy/env.example .env
chmod 600 .env
```

编辑 `.env`，填入随机 `ADMIN_TOKEN` 和真实 `PUBLIC_ORIGIN`。随后运行：

```bash
docker compose up -d --build
docker compose logs -f cloudfn
```

Compose 使用非 root 用户运行，将服务端口绑定到宿主 `127.0.0.1:3000`，并将数据库与文件目录保存在 `cloudfn-data` 命名卷中。配置包含只读根文件系统、有限临时空间、内存 / CPU / 进程数限制及健康检查。不要执行 `docker compose down -v`，除非确实希望删除持久化数据。

Docker 配置随源码提供；当前交付环境未提供 Docker daemon，因此 Docker 容器本身未在该环境中启动验证。Node 自托管适配器、构建和测试结果以交付说明为准。

### HTTPS 反向代理

例如使用独立安装的 Caddy，在配置中加入：

```caddyfile
functions.example.com {
  reverse_proxy 127.0.0.1:3000
}
```

将 DNS 指向服务器，并把 `PUBLIC_ORIGIN` 改为 `https://functions.example.com` 后重启服务。域名和证书由你的部署环境管理。

## 从程序调用函数

先在工作空间创建 `hello` 并发布，再于“团队与权限 → 服务密钥”生成允许该函数、production 环境和 `functions:invoke` 的密钥。自托管请求示例：

```bash
curl --fail-with-body \
  -H "Authorization: Bearer $CLOUDFN_API_KEY" \
  "http://localhost:3000/t/your-workspace/f/hello?name=Alice"
```

```bash
curl --fail-with-body \
  -H "Authorization: Bearer $CLOUDFN_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"name":"Alice"}' \
  "http://localhost:3000/t/your-workspace/f/hello"
```

不要把管理员令牌放进网页前端、公开仓库或 URL 查询参数。浏览器控制台使用登录 Cookie 即可；服务端程序通过 Authorization 请求头调用。

API 返回 `x-cloudfn-invocation-id` 和 `x-cloudfn-version`，可用于关联日志。草稿保存和调试不会改变 `/f/hello` 的行为；只有发布或回滚会切换在线版本。

### 管理 API

下表保留个人空间兼容接口。新客户端使用 `/api/tenants/:tenantId/functions`、`/api/tenants/:tenantId/logs`、`/api/tenants/:tenantId/export`；旧路径仅映射到当前登录用户的个人空间，服务 API Key 不允许使用旧路径。成员、邀请、密钥及租户生命周期接口见 [完整 v0.6 契约](../../docs/platform/tenancy-v0.6.md)。

| 方法与路径 | 用途 |
| --- | --- |
| `GET /api/health` | 基础健康检查 |
| `GET /api/functions` | 函数列表、统计和运行限制 |
| `POST /api/functions` | 创建函数 |
| `GET /api/functions/:id` | 函数、版本与近期日志 |
| `PATCH /api/functions/:id` | 保存草稿与描述 |
| `POST /api/functions/:id/test` | 调试指定代码与事件 |
| `POST /api/functions/:id/publish` | 发布代码为新版本 |
| `POST /api/functions/:id/rollback` | 切换到已有版本 |
| `DELETE /api/functions/:id` | 删除函数及其版本 / 日志 |
| `GET /api/logs` | 近期调用日志 |
| `GET /api/export` | 导出当前账户的函数和版本 JSON |
| `GET /api/functions/:id/export` | 导出一个函数及其版本 |

统计包含调试调用。累计调用计数保存在函数记录中，覆盖当前仍存在的函数；日志列表保留最新 1000 条，所以累计调用数可能大于可查询的日志条数。

## 备份与恢复

### 托管版与自托管控制台：文件内容备份

在“文件存储”选择函数和环境，点击“备份文件到本机目录”。支持目录访问的浏览器会请求你选择一个本机目录；控制台创建唯一的新子目录，只备份当前空间的 `ready` 文件。它逐个下载文件、计算 SHA-256 并写入安全的 `fileId.bin`，最多单独处理一个 10 MiB 文件，不把整个账户内容一次载入内存。

备份目录包含 `manifest.json`、原服务清单 `source-manifest.json` 和各个 `.bin` 文件。清单保留来源函数 / 环境、旧 fileId、名称、内容类型、大小、修订、时间和 SHA-256。开始时写入 `INCOMPLETE.json`；所有文件完成、且末尾复核文件 ID / revision 清单未变化后才移除此标记。中断或清单变化只报告不完整，不能把该目录当作可恢复备份。待上传、待核对、待清理项目不会作为可用文件内容导出。备份期间应避免修改这个文件空间；它不是数据库与对象存储的跨服务事务快照。

“从备份目录恢复”先校验备份格式、路径、文件数量、单文件与总容量，以及每个文件的大小和 SHA-256。随后显示目标函数与测试 / 生产环境，确认后才依次上传。恢复不会覆盖旧 ID，而会创建新文件；同一备份、同一目标的重试通过稳定 requestId 和目录中的恢复记录查询原会话，已完成文件会复用并再次校验内容。

恢复记录 `restore-<目标摘要>.json` 会逐项写回所选备份目录，包含旧 → 新文件 ID 映射，也可从页面单独下载。**业务 JSON 中的 fileId 必须根据映射手动更新，控制台不会自动修改业务 JSON。** 停止恢复会保留已完成文件；不明确的会话需检查后继续，只有已确认取消 / 失败且明确勾选允许新尝试时才更换请求标识。不要删除恢复记录后随意修改 backupId，否则可能创建重复副本。恢复按顺序执行，遵守每分钟 30 次初始化限额。

目录功能仅在安全上下文中检测到 `showDirectoryPicker` 时启用。其他浏览器可导出文件清单并在详情逐个下载；**文件清单 JSON 本身不含字节，不能通过目录恢复入口恢复**。普通上传可逐个重新上传这些附件，但同样会生成新 ID。浏览器目录功能的 API 说明见 [Chrome File System Access 文档](https://developer.chrome.com/docs/capabilities/web-apis/file-system-access)。

浏览器文件备份不包含代码、版本、日志或 `context.storage` JSON。它与下述离线备份使用不同格式，两个恢复入口不能混用。

### 自托管：数据库与文件目录联合备份

需要恢复原 fileId、对象路径与全部数据库状态时，先停止服务、文件维护和所有可能写入对象的进程，再运行：

```bash
node --import tsx deploy/backup-files.ts --offline \
  --db ./data/cloudfn.sqlite --files ./data/files \
  ./backups/cloudfn-2026-10-31
```

目的目录必须尚不存在。工具保存 SQLite 一致性快照、文件树、文件权限与 SHA-256 清单；拒绝符号链接和不安全路径，检测源树变化。`--offline` 是停服确认参数，不能代替实际停止写入。也可用 `DB_PATH`、`FILES_DIR` 指定默认来源。

恢复到一个尚不存在的新目录：

```bash
node --import tsx deploy/restore-files.ts --offline \
  ./backups/cloudfn-2026-10-31 ./restored/cloudfn
```

恢复前完整校验清单、路径、大小、权限、SHA-256 与数据库；成功后输出 `database.sqlite` 和 `files/`。检查结果并保留旧数据后，让停止中的服务使用新的 `DB_PATH` 与 `FILES_DIR`，再启动。工具不覆盖现有数据目录。请把备份复制到服务器之外，并保护其中的代码、业务数据和附件。

不能单独删除文件存储中的零字节保护对象。部分取消或失联上传使用永久零字节写入保护标记（fence），用于拒绝迟到的写入；它们与同键的操作记录一起保留，不是可定期清空的普通临时文件。联合备份 / 恢复保留这些路径和权限；它们不会出现在普通 ready 文件清单中。

### 原 SQLite 在线备份的边界

原工具仍可在线生成数据库一致性快照：

```bash
DB_PATH=./data/cloudfn.sqlite node --import tsx deploy/backup.ts ./backups/cloudfn-backup.sqlite
```

目的文件必须尚不存在。**此 SQLite-only 备份包含文件元数据，但不包含文件内容，不能独立恢复 v0.3 文件。** 在服务运行时仅复制主 `.sqlite` 文件也不能替代该工具，因为 WAL 中可能仍有未合并的数据。只恢复数据库时仍须停服，保留旧数据库，处理旧 `-wal` / `-shm`，并确认与文件目录的一致性。

函数页 JSON 导出、业务数据页 JSON 导出、文件清单导出分别用于留存资料，都不等同于数据库与文件对象的完整联合备份。

### 手动维护

控制台“检查并清理”每轮处理当前空间最多 10 项。自托管可运行有界维护命令：

```bash
DB_PATH=./data/cloudfn.sqlite FILES_DIR=./data/files \
  node --import tsx deploy/files-maintenance.ts --limit 20
```

`--limit` 接受 1–20，表示每个工作空间的处理量；`--tenants` 接受 1–20，默认每批 10 个空间。输出 `nextTenantId` 时可用 `--after ID` 继续，或用 `--tenant ID` 只处理指定空间。该 CLI 是部署运维工具，不暴露给租户；HTTP 修复接口仍校验当前租户与环境权限。服务没有闲置期间的自动定时清理；仍不明确的项目会保留预留额度，确认对象清理或封存后才释放。

## 测试与构建

```bash
pnpm test
pnpm exec tsc --noEmit
pnpm run build:selfhost
```

Sites 托管版通过项目自带的 Vinext 构建流程构建，数据库迁移由 Sites 发布过程应用。先在根目录安装依赖并构建共享包，再运行 `pnpm --filter @cloudfn/platform build`。本地启动已构建的 Worker 可运行 `pnpm --filter @cloudfn/platform start`。

此工作区保留托管宿主代码和原有绑定配置。正式发布需要让发布流程取得完整工作区依赖或使用包含共享包的发布快照；不能只上传 `apps/platform` 并假定相邻的 `packages` 自动存在。首次开发需要使用相应的 Sites 工具链设置站点身份与发布凭据；凭据不保存在源码中。

## 目录说明

| 路径 | 内容 |
| --- | --- |
| `app/console.tsx`、`app/globals.css` | 两种部署方式共用的控制台 |
| `../../packages/contracts/` | 浏览器与服务端共享的协议；`lib/*-types.ts` 兼容应用导入 |
| `../../packages/brand/assets/` | 方案 A 品牌资源权威源 |
| `../../tooling/prepare-assets.mjs` | 品牌与浏览器 SDK 发布资源同步 |
| `lib/service.ts` | 函数、版本、日志与调用 API |
| `lib/tenant-gateway.ts`、`lib/tenancy.ts`、`lib/tenant-types.ts` | 统一租户授权、成员 / 邀请 / 服务密钥、执行准入与审计 |
| `app/workspace-shell.tsx`、`app/workspace-panel.tsx` | 工作空间切换、成员与密钥管理 |
| `lib/sandbox-core.ts` | QuickJS 执行、资源预算和结果隔离 |
| `lib/performance-types.ts`、`app/performance-panel.tsx` | 分阶段指标契约与控制台性能详情 |
| `lib/database.ts` | 数据库访问接口与 D1 适配 |
| `lib/storage.ts`、`lib/storage-types.ts` | 业务数据隔离、限额、CRUD、CAS 和宿主能力契约 |
| `lib/file-service.ts`、`lib/file-http.ts`、`lib/file-types.ts` | 文件会话、配额、状态恢复、元数据能力与私有内容 API |
| `app/files-panel.tsx`、`app/file-backup.ts` | 文件管理、浏览器内容备份、校验和恢复 ID 映射 |
| `examples/todo-crud.js` | 可直接部署的完整 Todo 增删查改云函数示例 |
| `../../docs/platform/files-v0.3.md` | 文件 API、备份恢复、状态与运行边界 |
| `examples/function-upload.js`、`../../docs/platform/function-upload-v0.4.md` | 云函数上传模板、会话能力、SDK与恢复契约 |
| `../../packages/upload-client/`、`public/cloudfn-upload.js` | 独立 ESM 上传 SDK 作者源及稳定 URL 发布副本 |
| `public/examples/function-upload.html` 及外部 JS / CSS | 已登录同源页面中的生产上传演示 |
| `db/schema.ts`、`drizzle/` | 数据库结构与迁移 |
| `deploy/server.ts` | 自托管 HTTP 服务与身份边界 |
| `lib/execution-scheduler.ts` | 有界租户轮转、租约时序、取消与执行期限 |
| `lib/ingress.ts`、`lib/hosted-admission.ts`、`deploy/proxy.ts` | 认证前入口预算、托管流保护和可信代理 |
| `../../docs/platform/concurrency-v0.7.md` | v0.7 配置、错误与重试边界、升级与回退 |
| `scripts/benchmark-concurrency.mjs`、`../../docs/platform/concurrency-benchmark-guide-v0.7.md` | 真实认证 HTTP 压测、资源记录与目标机验证方法 |
| `deploy/oidc.ts`、`deploy/sessions.ts` | OIDC Code + PKCE、精确身份与可撤销会话 |
| `../../docs/platform/tenancy-v0.6.md` | 多租户角色、部署、API、迁移与运行边界 |
| `deploy/sandbox-pool.ts`、`deploy/sandbox-worker-runtime.ts` | 自托管常驻执行线程、任务隔离与硬性截止时间 |
| `deploy/build-sandbox.mjs` | 生产 Worker JavaScript 预编译 |
| `scripts/benchmark-performance.mjs`、`../../docs/platform/performance-v0.5.md` | v0.4 / v0.5 本地对比基准与优化说明 |
| `deploy/database-client.ts`、`deploy/database-worker.mjs` | 独立 SQLite 数据线程与有界消息通信 |
| `deploy/backup.ts` | 仅数据库的 SQLite 在线备份工具 |
| `deploy/backup-files.ts`、`deploy/restore-files.ts` | 停服后的数据库 + 文件树联合备份 / 恢复 |
| `deploy/files-maintenance.ts` | 有界手动文件状态维护 |
| `Dockerfile`、`compose.yaml` | 单机容器部署配置 |

后续可以在保持函数协议的基础上加入事务、TTL、受控网络能力、套餐计费、专属租户数据库和异步任务。当前版本采用固定配额，没有实现这些扩展。

## v0.1 基线验证

- 完整 TypeScript 检查通过。
- `pnpm test`：37 项沙箱、API、鉴权、数据库及执行器测试通过。
- `pnpm run build:selfhost`：自托管管理界面构建通过。
- `pnpm run test:http`：真实 Node HTTP 服务的登录、权限校验、发布、函数调用、重启持久化流程通过。
- Dockerfile / Compose 已提供；当前验证环境没有 Docker daemon，因此未实际启动容器。
- 草稿保存与发布支持 `expectedRevision` 乐观并发控制；控制台会自动发送该字段，过期草稿返回 HTTP 409 并保留编辑内容。

## v0.2 本次验证

- 全工程 TypeScript 检查通过，`pnpm test` 共 **79 项通过**。
- 沙箱真实异步存储、严格 JSON、错误隔离、CPU / I/O 截止时间、调用和并发限额、迟到回调及独立上下文测试通过。
- 业务数据 CRUD、测试 / 生产隔离、跨账户 / 函数权限、UUID CAS 与 ABA、分页、导出和删除保护测试通过。
- 4 个独立 SQLite 连接并发写入，key 数和容量均未超过账户上限；超额更新保留原值与修订。
- 独立数据库线程的事务回滚、重启持久化、锁等待期间主线程计时验证通过。
- 自托管控制台生产构建通过；真实 HTTP 服务验证了登录、CSRF、发布 / 调用、存储线程 RPC、CAS、导出、删除保护及重启后两个环境的数据持久化。
- 新增迁移已在本地 D1 应用成功，包括配额和归属触发器。升级不修改原有三份迁移。
- Docker 配置继续提供；当前环境没有 Docker daemon，未实际启动容器。

## v0.3 验证范围

- 全工程 TypeScript 检查通过；文件管理与浏览器备份恢复界面通过自托管生产构建。
- 已有及服务端测试通过；新增 9 项浏览器备份校验测试覆盖元数据、零字节附件、路径穿越、数量 / 容量、SHA-256、重复 ID、修订复核、稳定请求标识和取消。
- 真实 Node HTTP 文件流程与原自托管 HTTP 流程通过，包括 ready 会话重复 PUT、无效图片流、权限和持久化。
- 本地真实 D1 + R2 适配服务与原生 R2 adapter 验证通过，数据库五份迁移全部应用。
- 浏览器目录选择、真实本机目录写入及完整交互恢复尚未人工端到端实测；纯校验测试不代表这一部分已在所有浏览器验证。托管预览无登录身份时会返回 401，完整托管操作仍需要有效登录。
- Docker 容器继续未在当前交付环境实际启动；不要把上述验证当作 Docker daemon 验证。

## v0.4 验证范围

- 最终 `pnpm test` 全量 **191 项通过，0 失败**；全工程 TypeScript 检查与自托管生产构建通过。
- 新增 SDK / 模板 12 项定向测试通过，覆盖原始 128 KiB 字节上传、ready 复用、丢失响应、恢复查询预算、Abort、错误上传地址、浏览器同源限制和 complete 的并发引用保护。
- 控制台上传模板与独立示例源码一致，完整 TypeScript 检查通过。
- 真实 Node HTTP 全链路通过，包含 SDK、超过 64 KiB 的原始文件、原请求标识恢复和暂停上传后的查询 / 完成；真实 Cloudflare workerd + QuickJS WASM + D1 + R2 全链路通过。
- 发布校验保留模块语法和资源限制，使用可信终止前缀阻止用户顶层语句执行。短函数、顶层 await、无限循环、异常、hashbang、import.meta 和 then 导出的边界在 Node 与 Cloudflare 运行时均通过验证。
- 控制台新模板与演示布局已做预览检查；有效生产账号身份下的完整浏览器上传尚未验收，不把服务端测试或布局预览当作该项通过。

## v0.5 验证范围

- 最终全量 `pnpm test` **226 项通过，0 失败**；全工程 TypeScript 检查通过。
- 新增真实 Worker 池 11 项测试，覆盖线程复用、独立上下文、跨作用域能力、迟到 RPC、硬超时、原生故障替换、任务轮换、初始化失败和关闭竞态。
- 静态校验缓存覆盖容量 / 字节限制、失败不缓存、源码与策略隔离、命中后的发布校验及每次独立上下文；性能计时保留旧时长 / 预算语义。
- SQL 回归确认生产无业务 I/O 调用为 3 次数据库接口调用 / 5 条 SQL；文件三个读能力各 1 次查询。实际 SQLite 查询计划使用日志覆盖索引，严格保留 1,000 条；旧数据库升级和旧日志读取通过。
- 三套真实 Node HTTP 回归均通过。常规 HTTP 回归使用生产编译 Worker，文件与上传 SDK 回归同时覆盖开发加载方式；上传、恢复、隔离、CAS 和重启持久化保持正常。
- 真实 Cloudflare workerd + WASM + D1 + R2 回归通过，验证首次 / 复用引擎标记、校验缓存、粗粒度指标、提交前日志快照及原有文件上传完整流程。
- 本地对比基准 6 组、180 个正式样本全部成功；3 个轻量场景的 v0.5 p50 为 4.944 / 5.581 / 5.901 ms。详细旧新版对照、原始样本和边界见 [性能说明](../../docs/platform/performance-v0.5.md)。这些数字来自本地 Node，不能解释成托管线上时延。
- 控制台运行说明与性能卡片完成浏览器布局检查，卡片以明确标注的合成示例检查宽屏和 350 px 宽度；临时布局文件不进入发布。托管预览缺少真实登录身份，未据此声称已完成人工登录后的浏览器调用验收。
- Dockerfile 已更新生产 Worker 产物；当前环境没有 Docker daemon，未实际启动 Docker 容器。

## v0.6 验证范围

- 最终 `pnpm test` **280 项通过、0 失败**；全工程 TypeScript 检查通过。
- 身份映射、旧数据与不可变归属、角色、邀请匹配与单次消费、凭据过期 / 撤销、重复所有权转移、并发配额、租约和审计原子性均有专项覆盖。
- OIDC 使用真实签名与本地测试提供方验证 PKCE、state、nonce、issuer、audience、azp、签名、时间及回调重放；会话验证包含退出撤销、用户停用、密钥轮换和每用户数量限制。
- 四套真实 Node HTTP 流程通过：原有函数 / 存储、私有文件、函数上传 SDK，以及两名独立 OIDC 用户的完整多租户流程；覆盖生产编译 Worker、CSRF、跨空间 ID、受限密钥、二进制字节与重启持久化。
- 原有 Cloudflare 上传回归与新增双 workerd 多租户测试通过。两个 Worker 共享 D1 / R2 时，租户执行上限、另一租户准入、跨 Worker 撤销、邀请、审计和文件内容一致性均通过。
- 自托管 Worker 与控制台生产构建通过；Sites 构建和迁移由正式发布流程校验。
- 新增迁移已在本地预览 D1 应用；旧 0000–0005 保持不变，升级测试确认旧 owner_id、业务内容及历史日志保留。
- 控制台完成宽屏和 350px 窄屏合成布局检查，没有页面整体横向溢出。临时样例已删除。托管预览缺少真实用户登录身份，因此未将布局检查声明为真实账号下的浏览器多人验收。
- Docker 配置继续提供并加入 OIDC 变量；当前环境无 Docker daemon，容器本身及真实第三方 OIDC 提供方尚未在本环境启动验收。

## v0.7 验证范围

- 最终全量单元测试 **324 项通过，0 失败、0 跳过**；TypeScript 检查和自托管生产构建通过。
- 原有四套 Node HTTP 流程、新增并发 HTTP 专项、原有两套 Cloudflare workerd 流程及新增托管并发专项均通过。覆盖前置过载保护、跨 Key/函数共享租户预算、公平轮转、排队期间不占租约、取消/过期没有迟到执行、跨 isolate 租约竞争和各请求自己的 I/O 上下文。
- 真实 SQLite 锁等待验证消息预算在调用方超时后仍被保留、迟到写入不自动重试、关闭控制消息不会被工作预算阻塞。
- 三组顺序本地短测：mixed 120/120 成功，所有请求 P95 为 32 ms；同一 compute 突发场景，队列 0 为 259/288 成功，队列 8 为 268/288 成功，P95 从 164 ms 增至 200 ms。该次样本减少 9 次繁忙拒绝，同时增加尾延迟，不能外推最大 QPS 或普遍提升比例。
- 原始报告、环境、源码指纹、成功 QPS 口径及复现步骤见 [v0.7 并发说明](../../docs/platform/concurrency-v0.7.md) 与 [压测指南](../../docs/platform/concurrency-benchmark-guide-v0.7.md)。本地 cgroup 为 8 CPU / 8 GiB，并非目标 4C6G，也不是托管线上容量证明。
- 控制台新增内容完成宽屏和 350px 窄屏合成布局检查；未将该检查声称为真实登录下的浏览器完整验收。临时样例已删除。
- 无新增数据库迁移；原 `0000`–`0006`、既有表结构和依赖锁文件保持不变。Sites 托管使用每 isolate 2 槽；自托管提供默认 4 槽、3 CPU / 4 GiB 配置。Docker 与目标主机长测仍需在对应环境执行。
