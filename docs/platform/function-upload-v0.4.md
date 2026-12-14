# CloudFn Lite v0.4：由云函数管理上传

> Monorepo 路径说明：本文件位于 `docs/platform/`。文中的平台内部路径（`deploy/`、`lib/`、`tests/`、`scripts/` 等）相对于 `apps/platform/`；先在仓库根完成 `pnpm install --frozen-lockfile` 与 `pnpm run build:packages`。需要直接运行下文脚本时，先 `cd apps/platform`。

v0.4 在已有文件存储上增加受控会话能力。云函数接收 JSON 请求，创建、检查或取消上传会话；客户端把原始字节 PUT 到平台的私有同源地址；文件确认 ready 后，再调用函数保存业务引用。图片或附件不经过 64 KiB 的函数 JSON 输入，也不会进入 QuickJS 沙箱。

这条链路沿用当前部署的登录身份、函数归属、环境隔离和文件配额，没有匿名上传、公开预签名 URL 或新的 CORS 授权。

## 1. 快速使用

1. 在控制台创建名为 `file-upload` 的函数，选择“文件上传”模板，然后发布。
2. 保持登录，打开同一站点的 `/examples/function-upload.html`。
3. 确认函数名，选择文件，勾选生产环境确认，再开始上传。
4. 页面依次显示创建会话、传输文件、确认并保存引用。成功结果包含 `file`、业务 `record` 和 `reused`。

演示只调用已经发布的函数，不会替你创建、修改或发布线上函数。HTTP 调用使用 **production**；控制台调试使用 **test**。调试创建的测试会话不能交给生产 SDK 当作线上会话使用。

完整云函数源码位于 [`examples/function-upload.js`](../../apps/platform/examples/function-upload.js)，与控制台模板 `templates.upload` 保持一致。独立客户端作者源位于 [`packages/upload-client`](../../packages/upload-client/README.md)，构建同步到平台 [`public/cloudfn-upload.js`](../../apps/platform/public/cloudfn-upload.js)，发布后可从 `/cloudfn-upload.js` 导入。演示页面的脚本和样式均为外部文件，兼容自托管的同源 CSP。

## 2. 新增的 context.files 能力

| 方法 | 参数 | 返回与行为 |
| --- | --- | --- |
| `createUpload(options)` | `{ name, size, contentType?, requestId }` | 创建或复用当前空间的上传会话，返回原 session，包含 `reused` |
| `getUpload(uploadId)` | 上传会话 ID | 当前空间内的会话状态、文件信息或安全错误信息 |
| `cancelUpload(uploadId)` | 上传会话 ID | `{ deleted, pending }`；未确认清理时 `pending: true` |
| `get(fileId)` | 文件 ID | 既有的 ready 文件元数据；不存在或未就绪返回 `null` |
| `list(options?)` | `{ prefix?, cursor?, limit? }` | 既有的 ready 元数据分页 `{ items, nextCursor }` |

所有方法均异步，必须 `await`。不能传入其他 ownerId、functionId、environment、对象键、路径、凭据或宿主对象来改变权限。空间由经过认证的宿主绑定，调用者在事件中声明另一个环境不会获得访问权。

`createUpload` 接收文件元数据，不接收 Blob、字节数组、Base64 或 multipart。返回的 `uploadUrl` 是平台管理 API 地址，不是对象存储地址，仍需要相同部署的有效身份。二进制传输继续使用 v0.3 的 `PUT /api/functions/:id/files/uploads/:uploadId/content?environment=...`；本次不新增另一套对象上传后端或数据库迁移。

`context.files` 仍没有二进制读取、任意文件写入、`fetch`、文件系统或对象存储凭据。新能力只允许管理受控的上传会话。

### 会话形状

```json
{
  "uploadId": "upload_example",
  "fileId": "file_example",
  "status": "pending",
  "uploadUrl": "/api/functions/function_example/files/uploads/upload_example/content?environment=production",
  "expiresAt": "2026-10-31T12:10:00.000Z",
  "file": null,
  "reused": false
}
```

状态仍为 `pending`、`uploading`、`ready`、`reconciling`、`deleting`，会话还可能进入 `deleted` 或 `failed`。只有 pending 会话开始字节 PUT；ready 会话可以复用结果。其余处理中状态需要检查或清理，不能直接改 requestId 再创建一个副本。

取消本地传输与取消服务端会话不同。服务端写入可能已经提交；只有确认对象删除、从未写入或安全封存后，取消结果才会表明已清理。cancelUpload 只取消未完成会话；ready 会话返回 HTTP 409，保留已完成文件。需要删除时到文件管理页使用修订保护明确删除，已有业务 JSON 引用不会自动移除。

## 3. 云函数的四个 JSON 动作

上传模板只接受 POST JSON。客户端协议如下：

| `body.action` | 其他字段 | 成功响应 |
| --- | --- | --- |
| `createUpload` | `name`、`size`、`contentType?`、`requestId` | 原上传 session；新建 201，复用 200 |
| `getUpload` | `uploadId` | 原上传 session |
| `cancelUpload` | `uploadId` | `{ deleted, pending }`；待清理为 202 |
| `completeUpload` | `uploadId` | `{ file, record, reused }`；新引用 201，复用引用 200 |

`completeUpload` 是**示例函数的业务动作**，不是新增的 `context.files.completeUpload` 宿主方法。它先调用 `context.files.getUpload`，仅在 ready 且有文件信息时继续；随后以稳定 key `file:<file.id>` 保存：

```json
{ "kind": "cloudfn-file-reference-v1", "fileId": "file_example" }
```

新建使用 `context.storage.set(key, value, { ifRevision: null })`。重复调用或并发创建发生冲突时，重新读取已有记录；只有 `kind` 与 fileId 匹配才复用。不匹配则返回 `FILE_REFERENCE_CONFLICT`，不会无条件覆盖原业务记录。

保存引用与对象存储不是跨服务事务。代码抛错、调用超时、客户端断开或漏写 await，都不能证明已提交的操作会被撤销。不要依赖“函数报错就回滚会话或文件”；重新读取原状态，再决定继续或取消。并发删除文件也可能使已保存引用失效，业务层仍需处理文件不存在的情况。

## 4. 独立 ESM 客户端

```javascript
import { createUploadClient, UploadClientError } from "/cloudfn-upload.js";

const client = createUploadClient({ endpoint: "/f/file-upload" });
const requestId = crypto.randomUUID(); // 本次文件尝试只创建一次，重试保留此值。
const controller = new AbortController();
const file = document.querySelector('input[type="file"]').files[0];

try {
  const result = await client.uploadFile(file, {
    requestId,
    signal: controller.signal,
    onSession(session) {
      // 在你的应用中保留 uploadId 与 requestId，供断线后恢复。
      console.log("会话", session.uploadId, session.status);
    },
    onStage(stage) {
      console.log("阶段", stage);
    },
  });
  console.log(result.file.id, result.record, result.reused);
} catch (error) {
  if (error instanceof UploadClientError) {
    console.log(error.code, error.requestId, error.uploadId, error.session);
    // 根据状态显示检查、完成或取消按钮；不要自动生成新 requestId。
  } else {
    throw error;
  }
}
```

### 接口签名

```typescript
createUploadClient({
  endpoint: string,
  fetch?: typeof fetch,
  headers?: HeadersInit
}): {
  uploadFile(file: File, options: {
    requestId: string,
    signal?: AbortSignal,
    onSession?: (session: UploadSession) => void,
    onStage?: (stage: UploadStage) => void
  }): Promise<{ file, record, reused: boolean }>,
  getUpload(uploadId: string, options?: { signal?: AbortSignal }): Promise<UploadSession>,
  cancelUpload(uploadId: string, options?: { signal?: AbortSignal }): Promise<{ deleted: boolean, pending: boolean }>,
  completeUpload(uploadId: string, options?: { signal?: AbortSignal }): Promise<{ file, record, reused: boolean }>
}
```

`UploadStage` 为 `creating`、`uploading`、`checking`、`completing`、`ready`。回调为同步通知；SDK 使用 fetch，没有提供字节进度百分比。收到 ready 阶段代表文件和业务引用均已确认。

`UploadClientError` 提供 `code`、`status`、`recoverable`、`requestId`、`uploadId`、`session` 和 `stage`。初始化响应完全丢失时可能还没有 uploadId，但会保留 requestId。SDK 不自行生成新 requestId。

### 同源与 Node 用法

浏览器 endpoint 可以是 `/f/file-upload` 或当前来源下的绝对 HTTP(S) 地址；其他来源会在请求前拒绝。SDK 严格检查返回 uploadUrl：必须为相对的文件上传 API 路径、匹配 uploadId、绑定同一函数，并显式使用 production。绝对上传 URL、协议相对地址、编码斜杠、反斜杠、片段或附加参数都会拒绝。

所有请求使用 `credentials: "same-origin"`、`mode: "same-origin"` 和 `redirect: "error"`，不会跟随可能泄漏自定义头的重定向。可通过 `fetch` 注入包装器进行日志或测试；包装器仍需遵守这些请求选项。

可信 Node.js 24 程序可显式绑定自托管来源：

```javascript
import { readFile } from "node:fs/promises";
import { createUploadClient } from "./public/cloudfn-upload.js";

const client = createUploadClient({
  endpoint: "https://functions.example.com/f/file-upload",
  headers: { authorization: "Bearer " + process.env.ADMIN_TOKEN },
});
const file = new File([await readFile("./attachment.pdf")], "attachment.pdf", {
  type: "application/pdf",
});
const requestId = "my-business-upload-2026-001";
const result = await client.uploadFile(file, { requestId });
```

Node 模式需要绝对 endpoint；返回的相对上传路径只能解析到该 endpoint 的来源。浏览器演示不嵌入管理员令牌，使用现有登录 Cookie。Sites 托管访问仍要求有效站点身份，不能把自托管 Bearer 示例当作托管登录的替代方式。

## 5. 网络中断与恢复规则

| 情况 | SDK 行为 / 下一步 |
| --- | --- |
| 初始化响应丢失 | 返回可恢复错误，保留 requestId；调用方用同一文件、原 requestId 显式重试 |
| PUT 响应丢失，查询确认 ready | 最多查询一次原会话，然后执行一次正常 complete |
| PUT 响应丢失，仍未 ready 或查询失败 | 返回 `UPLOAD_RESULT_UNKNOWN`，保留原会话；不重复 PUT、不轮询、不换 ID |
| complete 响应丢失 | 不自动重复业务完成动作；最多使用尚未用过的一次状态查询，然后返回可恢复错误 |
| 原会话已 ready | 跳过二进制 PUT，直接确认业务引用 |
| 原会话 uploading / reconciling / deleting | 返回状态错误，等待检查 / 清理；不创建新尝试 |
| 原会话 deleted / failed | 明确处理旧尝试后，由调用方决定生成新的 requestId |
| `AbortSignal` 停止 | 停止本地传输 / 等待，保留已知标识；不会自动调用 cancelUpload |

一次 `uploadFile` 最多追加 **一次状态查询**。如果 PUT 已用掉该查询额度，随后 complete 又丢响应，不会再自动查询。ready 会话状态只说明文件可用，不能单凭它证明某次业务引用写入的响应已经成功送达。

手动恢复示例：

```javascript
const session = await client.getUpload(uploadId);
if (session.status === "ready") {
  const result = await client.completeUpload(uploadId);
  // 模板会核对并复用已有业务引用，不覆盖不匹配记录。
}

// 用户明确放弃尚未完成的上传时：
if (session.status !== "ready") {
  const cancelled = await client.cancelUpload(uploadId);
  // pending 为 true 时仍需检查，不能把它显示为彻底清理完成。
}
```

单独调用 `getUpload`、`cancelUpload`、`completeUpload` 都只发起一次函数请求，没有内部轮询。页面重载后，应用需要自行恢复原函数名、requestId、uploadId，以及需要重试的原文件；演示提供可复制结果，不宣称持久保存本机 File 对象。

## 6. 作用域、配额与关闭行为

本版沿用 10 MiB / 文件、1 GiB 与 1000 文件 / 账户、2 个活动上传 / 账户、每分钟 30 次新初始化、200 UTF-8 字节文件名以及 10 分钟会话有效期。图片类型仍通过文件头检查，普通附件按安全下载类型保存。

`storage` 和所有 `files` 方法共享每次执行 20 次操作、4 个在途请求与整体截止时间。每个账户每分钟最多 60 次函数调用，包含调试、create、get、cancel 和 complete；普通成功上传通常占用两次函数 HTTP 调用，原始 PUT 不经过函数入口。不要用高频轮询耗尽调用预算。

`FILE_UPLOADS_ENABLED=false` 阻止新 createUpload 和二进制 PUT；已有会话的查询、取消以及 ready 文件的引用确认仍可使用。禁用上传不会取消已经提交的操作，也不能代替备份时的停服。

文件管理、私有下载、revision 重命名 / 删除、备份恢复、永久零字节 fence 和无闲置自动清理的边界保持不变，见 [v0.3 文件基础说明](files-v0.3.md)。文件清单依旧不包含字节；SQLite-only 备份也依旧不包含文件内容。

## 7. 验证范围

SDK 与模板的定向测试覆盖：128 KiB 原始字节传输、ready 请求复用、丢失初始化 / PUT / complete 响应、一次查询上限、Abort、错误来源 / 环境 / uploadId / 路径、浏览器同源 endpoint、源码一致性，以及 complete 的并发创建和业务记录冲突保护。

真实 Node HTTP 全链路已通过，覆盖 SDK、大于 64 KiB 的二进制文件、原 requestId 恢复，以及暂停上传后查询和完成已有 ready 文件。真实 Cloudflare workerd + QuickJS WASM + D1 + R2 全链路也已验证。控制台新增模板入口和演示布局已做预览检查。

尚未具备有效生产账号身份的完整浏览器上传验收；上述服务端测试与布局预览不等于生产账号浏览器上传已经通过。演示不会绕过托管站点的登录保护。
