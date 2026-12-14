# CloudFn Lite v0.3：图片、附件与文件恢复

> Monorepo 路径说明：本文件位于 `docs/platform/`。文中的平台内部路径（`deploy/`、`lib/`、`tests/`、`scripts/` 等）相对于 `apps/platform/`；先在仓库根完成 `pnpm install --frozen-lockfile` 与 `pnpm run build:packages`。需要直接运行下文脚本时，先 `cd apps/platform`。

> 版本说明：本文保留 v0.3 的文件存储与备份契约。v0.4 在相同后端上新增 `context.files.createUpload/getUpload/cancelUpload` 受控会话能力，因此下文“只读文件信息”是 v0.3 当时的范围；字节不进入沙箱、权限隔离与备份规则继续有效。新能力见 [云函数上传 v0.4](function-upload-v0.4.md)。

本版把业务 JSON 与文件内容分别保存：`context.storage` 保存结构化数据和 `fileId` 引用；平台的文件 API 保存文件内容与元数据。文件按账户、函数、`test` / `production` 环境隔离。代码发布和回滚不会复制、删除或恢复文件。

Sites 托管版使用 D1 保存元数据、私有对象存储保存字节；自托管使用 SQLite 和持久 `FILES_DIR`。两种部署使用相同管理协议。不能把上传目录放入静态资源目录，也不提供匿名公开链接。

## 1. 文件管理与限额

控制台“文件存储”提供函数 / 环境选择、文件名前缀搜索、状态筛选、游标分页、空间与账户配额、拖拽多选上传、真实上传进度、状态恢复、取消、预览、下载、修订保护、清单导出和有界检查清理。

上传的网络进度达到 100% 后仍显示“校验并保存”；只有服务端返回 `ready` 才算完成。网络超时或响应丢失不等于上传失败。检查结果和重试始终指向原上传会话，普通队列的每项文件固定绑定添加时的函数和环境。

| 项目 | 限制 |
| --- | --- |
| 单个文件 | 10 MiB，即 10,485,760 字节；允许零字节普通附件 |
| 账户文件容量 | 1 GiB；所有函数、测试 / 生产环境共享，包含待处理预留 |
| 账户文件数量 | 1000 个，包含待处理记录 |
| 活动上传 | 账户最多 2 个 |
| 初始化频率 | 每个账户每分钟 30 次；同 requestId 的有效重放复用会话 |
| 文件名 | 200 UTF-8 字节，不允许路径分隔符和控制字符 |
| 文件列表 | 默认每页 20，最多 50；前缀区分大小写 |
| 会话有效期 | 10 分钟；到期项目需要后续核对 / 清理 |
| 字节上传 | 总时限 60 秒，空闲读取时限 15 秒 |
| 非 fence 终态操作记录 | 至少保留 24 小时，维护时按条件清理 |
| 函数的 storage + files 调用 | 两者共享每次执行 20 次操作、最多 4 个同时在途 |

文件容量与 JSON 业务数据的 10 MiB 配额分别计算。已用、预留和待处理统计均来自服务端，列表筛选不会改变账户统计。

PNG / JPEG / WebP 通过文件头检查后使用图片内容类型；普通附件使用 `application/octet-stream`。声明图片类型却不匹配实际文件头会拒绝上传。此检查不等同于完整图片解码或恶意内容扫描。普通附件不会在控制台内执行或嵌入；图片通过同源受保护内容地址预览。

## 2. 管理 API 与认证

以下所有请求都显式附带 `?environment=test` 或 `?environment=production`。环境不是授权凭据；服务端还会验证登录身份和函数归属。Sites 使用当前站点登录身份；自托管可使用管理登录 Cookie 或 `Authorization: Bearer <ADMIN_TOKEN>`。浏览器写入受同源检查保护。

基础路径：`/api/functions/:functionId/files`。

| 请求 | 参数 / 返回 |
| --- | --- |
| `GET /files` | `prefix?`、`status?`、`cursor?`、`limit?`；返回 `items`、`nextCursor`、当前空间 `stats`、`account`、`limits`、`environment`、`uploadsEnabled` |
| `POST /files/uploads` | JSON `{ name, size, contentType, requestId }`；返回 `uploadId`、`fileId`、`status`、`uploadUrl`、`expiresAt`，以及可用的 `file` / `reused` 信息 |
| `PUT /files/uploads/:uploadId/content` | 向初始化返回的 `uploadUrl` 发送原始字节，不使用 JSON、Base64 或 multipart；成功返回 `{ file }` |
| `GET /files/uploads/:uploadId` | 查询原会话；包含状态、`file` 或 `error`；用于恢复丢失响应 |
| `DELETE /files/uploads/:uploadId` | 取消会话；返回 `{ deleted, pending }`，尚未确认清理时为 `pending: true` |
| `GET /files/:fileId` | 返回 `{ file }` 元数据 |
| `PATCH /files/:fileId` | JSON `{ name, revision }`，仅重命名 ready 文件，成功返回新 `{ file }` |
| `DELETE /files/:fileId` | 删除 ready 文件时须带 JSON `{ revision }`；成功或待清理返回 `{ deleted, pending }` |
| `GET /files/:fileId/content` | 私有文件内容；`download=1` 强制附件下载 |
| `HEAD /files/:fileId/content` | 验证可用性与内容响应头，不返回字节 |
| `POST /files/reconcile` | JSON `{ limit: 10 }`；有界检查当前空间，返回检查、恢复、清理、待处理、封存数量 |
| `GET /files/export` | JSON 文件清单，`includesFileBytes: false`；不包含文件内容 |

上表路径中的 `/files` 均指上述完整基础路径。`downloadPath`、`uploadUrl` 已包含正确环境；客户端使用服务返回的同源地址，不拼接公开存储地址。

文件元数据形状：

```json
{
  "id": "file_example",
  "name": "cover.png",
  "contentType": "image/png",
  "size": 12040,
  "status": "ready",
  "revision": "a-new-revision",
  "createdAt": "2026-10-31T00:00:00.000Z",
  "updatedAt": "2026-10-31T00:00:00.000Z",
  "downloadPath": "/api/functions/function_example/files/file_example/content?environment=test"
}
```

非 ready 元数据不包含 `downloadPath`。内容响应设为 `private, no-store`，提供 `nosniff` 与受限 CSP；不提供 Range 断点续传。下载地址不是临时签名公开链接，复制 URL 不会授予访问权限。

`requestId` 使用 1–128 个字母、数字、下划线或连字符。相同函数、环境、requestId 和相同参数会复用会话；参数冲突返回 `IDEMPOTENCY_CONFLICT`。只有 pending 会话可开始字节上传；并发 PUT 由服务端条件更新保护。ready 会话的重复 PUT 返回已有结果，不覆盖已有内容。

名称修改和 ready 文件删除必须带当前 `revision`。修订不匹配返回 `FILE_CONFLICT`；先重新读取并核对，再使用最新修订重试。删除文件不会自动删除 `context.storage` 中的 fileId 引用。

文件列表按 ID 游标分页，游标绑定账户、函数、环境、前缀和状态，不可跨筛选条件复用。分页读取不是数据库快照。

## 3. 云函数只读文件信息

```javascript
export async function handler(event, context) {
  const fileId = event.query?.fileId ?? event.body?.fileId;
  if (fileId !== undefined) {
    if (typeof fileId !== "string" || !fileId) {
      return { statusCode: 400, body: { error: "fileId 必须是非空字符串" } };
    }
    const file = await context.files.get(fileId);
    if (!file) {
      return { statusCode: 404, body: { error: "本函数当前环境内没有此可用文件" } };
    }
    return { statusCode: 200, body: { environment: context.environment, file } };
  }
  const page = await context.files.list({ prefix: "", limit: 20 });
  return { statusCode: 200, body: { environment: context.environment, ...page } };
}
```

`context.files.get(fileId)` 返回当前空间内的 ready 元数据，不存在或尚未可用时为 `null`。`context.files.list({ prefix?, cursor?, limit? })` 只列出 ready 元数据，返回 `{ items, nextCursor }`。调试固定使用 test，发布后的 HTTP 调用固定使用 production；event 中的环境字段不能改变权限范围。

`files` 与 `storage` 共享每次调用的 20 次 / 4 并发操作预算、输出大小限制和整体截止时间；需要的操作必须 `await`。函数能力对象不会暴露数据库、对象存储、宿主文件句柄、Node.js API 或存储凭据。

函数没有 `files.put/delete`，不能读取文件字节、调用二进制 API、直接上传 / 下载、使用 `fetch` 或本地文件系统。平台管理接口负责字节传输。业务 JSON 可保存 `{ attachmentFileId: file.id }`；这不是数据库外键，删除业务记录或文件都不会自动删除另一方。

完整业务数据增删查改函数见 [`examples/todo-crud.js`](../../apps/platform/examples/todo-crud.js)。需要替换附件时，先通过管理界面上传新文件，再用业务数据修订保护更新引用，最后按业务需要删除旧附件。

## 4. 状态、不确定结果与维护

| 状态 | 含义与下一步 |
| --- | --- |
| `pending` | 已预留数量和容量，等待字节上传 |
| `uploading` | 正在接收或保存内容 |
| `ready` | 内容已确认，可以查询信息和下载 |
| `reconciling` | 需要核对对象与记录；不能当作已成功或已失败 |
| `deleting` | 清理请求已记录，仍等待确认 |
| 会话 `deleted` / `failed` | 原尝试已进入终态；新上传使用新的 requestId |

取消客户端 XHR 不保证服务端写入同时停止。控制台还会取消会话；当对象删除、从未写入或安全封存得到确认时才释放预留。HTTP 202 和 `pending: true` 表示清理仍需核对，不能展示为已彻底删除。

控制台“检查并清理”每轮最多处理当前空间 10 项。自托管维护命令：

```bash
DB_PATH=./data/cloudfn.sqlite FILES_DIR=./data/files \
  node --import tsx deploy/files-maintenance.ts --limit 20
```

`--limit` 可选，范围 1–20。平台没有闲置自动清理或 Cron；没有后续请求或人工维护时，待处理记录可以继续保留。

无法确认迟到写入已经结束时，对象键会被永久零字节 fence 封存。封存键禁止再写，且相关操作记录不能按普通终态保留时间清除。对象适配器会区分 fence 和正常零字节附件。**不要用“删除所有零字节对象”或普通临时目录清扫来清理 fence**；删除它们可能破坏迟到写入保护。自托管联合备份会保存对应路径与权限。

函数只要仍有测试 / 生产文件、上传或待清理记录就不能删除，返回 `FILES_NOT_EMPTY`。已有业务 JSON 则另外触发 `STORAGE_NOT_EMPTY`。分别备份和清理两个环境后再尝试删除。

`FILE_UPLOADS_ENABLED=false` 可暂停新初始化和字节上传，已有文件仍允许读取、下载和清理。它不代替联合备份所要求的停服与停止所有写入进程。

## 5. 浏览器文件内容备份与恢复

“备份文件到本机目录”使用用户点击触发的 File System Access 目录选择；只在安全上下文且浏览器提供 `showDirectoryPicker` 时启用。它在所选目录内创建唯一新子目录，不覆盖原目录内容。目录访问需要浏览器许可，不会在后台自动获得本机文件权限。API 说明见 [Chrome 官方文档](https://developer.chrome.com/docs/capabilities/web-apis/file-system-access)。

备份只处理当前函数 / 环境的 ready 文件，保存：

- `source-manifest.json`：原服务导出清单。
- `fileId.bin`：逐个下载的真实内容，单个最多 10 MiB。
- `manifest.json`：`cloudfn-browser-files-backup-v1`，包含 backupId、来源、旧 ID、名称、类型、大小、revision、时间和 SHA-256。
- `INCOMPLETE.json`：开始时创建；全部文件成功且末尾复核 ready 文件 ID / revision 清单未变化后才删除。

中断、校验失败、容量不足、权限被撤回或文件清单变化都会留下部分结果并明确报告未完成。含 `INCOMPLETE.json` 的目录不可恢复，手工删除标记不能修复缺失内容。重新备份使用新子目录。目录备份不包含函数代码、版本、日志、业务 JSON 或内部 fence。

恢复有两个阶段：首先检查全部元数据与字节，包括格式、单层安全路径、重复 ID、总数量 / 容量、每个文件的大小和 SHA-256；随后展示来源及目标函数 / 环境，等待用户确认。确认前没有远端上传。恢复时再次读取和校验当前文件，并顺序发送 JSON 初始化与二进制 PUT；完成后再从目标下载校验 SHA-256。全程单文件处理，普通上传队列需要先完成或取消，避免超出并发预算。

恢复使用新 fileId，不覆盖原 ID、revision 或时间。来源元数据保存在备份中；目标新元数据由服务端生成。每项的稳定 requestId 由 backupId 与 oldFileId 的摘要生成，且首次网络写入前就写入按目标来源 / 函数 / 环境隔离的 `restore-<摘要>.json`。发生网络异常时，从同一目录、同一目标继续；ready 会话会复用并核对字节，仍在上传或核对的会话停止等待处理。只有已确认 deleted（已取消）/ failed 的会话，且勾选允许新尝试后，才生成新请求标识并先持久记录。

恢复映射包含 `{ oldFileId, newFileId, name, sha256, requestId, status }`，会逐项保存在备份目录，并提供“下载文件 ID 映射”。中断时映射标为未完成；确认成功的文件会保留，不进行跨文件回滚。停止操作不会删除之前完成或复用的 ready 文件。**业务 JSON 中的 fileId 需要根据映射更新，本版不自动改写 JSON。**

源备份和恢复记录都应保留。服务端幂等记录有保留规则，不能把长期删除操作后的旧请求记录当成无限期保证；跨部署、跨函数或跨环境属于不同恢复目标。手工丢弃恢复记录或修改 backupId 可能产生重复副本。

不支持目录访问时，界面保留“导出文件清单”和逐项下载。清单不含字节，不能作为目录备份使用；逐项重新上传会生成新的文件 ID。

## 6. 自托管完整联合备份

停服，并停止维护脚本及其他对象写入进程后：

```bash
node --import tsx deploy/backup-files.ts --offline \
  --db ./data/cloudfn.sqlite --files ./data/files \
  ./backups/cloudfn-files-2026-10-31
```

目标必须是新目录。工具保存 `database.sqlite`、完整对象树、权限与 SHA-256 清单；来源树变化、符号链接、不安全路径或校验失败会拒绝完成。备份格式为 `cloudfn-files-backup-v1`，与浏览器目录格式独立。

```bash
node --import tsx deploy/restore-files.ts --offline \
  ./backups/cloudfn-files-2026-10-31 ./restored/cloudfn
```

恢复目标也必须是新目录。成功输出 `database.sqlite` 和 `files/`，保留原文件 ID、对象路径及 fence。检查结果并保留原数据后，将停止中的服务切换到相应 `DB_PATH` / `FILES_DIR`。`--offline` 是人工停服确认，工具不能替你停止任意外部写入者。

旧 `deploy/backup.ts` 仍是 SQLite-only 在线备份，**只包含文件元数据，不包含对象内容**。函数 / 版本 JSON、业务 JSON、文件清单 JSON、浏览器内容备份和离线联合备份的范围不同，不能混为完整恢复材料。完整流程见 [README 的备份与恢复](../../apps/platform/README.md#备份与恢复)。

## 7. 已验证范围

新增纯验证测试覆盖安全路径、格式区分、计数与容量、零字节附件、元数据保留、SHA-256、文件缺失 / 损坏、不完整标记、取消、修订清单与稳定 requestId。服务端另有真实 Node HTTP、D1 / R2 与对象适配器验证。

浏览器目录选择和真实本机文件写入尚未做人工端到端验证。单元测试与类型检查不能替代有效登录浏览器中的权限授权、目录访问和完整备份 / 恢复验收。
