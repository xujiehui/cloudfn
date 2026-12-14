# @cloudfn/upload-client

CloudFn 独立上传 SDK，使用 ESM，在浏览器和具有 `fetch`、`File` 的 Node.js 20+ 环境运行。实现从原平台的 `public/cloudfn-upload.js` 迁移，保持现有方法、端点校验和上传恢复行为。

作者源是 `src/cloudfn-upload.js`，公开 TypeScript 声明是 `src/cloudfn-upload.d.ts`。构建生成 `dist/cloudfn-upload.js` 和声明文件。构建脚本不会依赖平台应用，也不需要打包框架。

## 使用

工作区消费者在自己的 `package.json` 声明 `"@cloudfn/upload-client": "workspace:*"` 后，可以通过包名导入：

```ts
import { createUploadClient, UploadClientError } from "@cloudfn/upload-client";

const client = createUploadClient({
  endpoint: "/t/my-workspace/f/file-upload",
  tenantId: "控制台中的真实工作空间 ID",
  functionId: "控制台中的真实函数 ID",
});

// file 是用户选择的 File；requestId 应在本次尝试开始时生成并保留。
const requestId = crypto.randomUUID();
const result = await client.uploadFile(file, {
  requestId,
  onSession(session) {
    // 应用可以保存 requestId/uploadId，以便查询或继续原尝试。
    console.log(session.uploadId);
  },
  onStage(stage) {
    console.log(stage);
  },
});
console.log(result.file.id, result.record.key);
```

调用的函数需要实现平台提供的 `examples/function-upload.js` 协议，并已经按实际需要发布。SDK 本身不创建云函数，也不替调用者完成登录。

Node.js 使用绝对地址；已有 API Key 可通过 `headers` 提供。浏览器只接受当前来源的端点，并沿用现有同源登录会话。

## 方法

| 方法 | 含义 |
| --- | --- |
| `uploadFile(file, options)` | 创建或复用上传会话、传输文件字节、确认并完成业务引用 |
| `getUpload(uploadId, options?)` | 查询已有会话状态 |
| `cancelUpload(uploadId, options?)` | 明确请求取消服务端上传 |
| `completeUpload(uploadId, options?)` | 在文件可用后确认业务引用，支持显式重试 |

`requestId` 对同一文件和同一上传尝试应保持稳定。网络响应丢失时不要自动更换 ID。`UploadClientError` 提供 `code`、`recoverable`、`requestId`、`uploadId`、`session`、`stage` 等信息，供调用方继续原尝试。

`AbortSignal` 只停止本地传输与等待，不代表服务端会话已经取消。阶段回调是同步通知；本 SDK 没有声称 fetch 能提供准确的上传字节百分比。

## 浏览器旧地址兼容

根目录的资源准备工具会将本包生成文件复制到平台的 `public/cloudfn-upload.js`。原来的浏览器导入地址保持可用：

```js
import { createUploadClient } from "/cloudfn-upload.js";
```

这个浏览器文件没有裸包导入或第三方运行依赖。`@cloudfn/contracts` 用于 npm/工作区消费者的类型声明；其上传会话、文件元数据和完成结果与平台共用。

请修改本包的 `src/`，不要直接修改平台 `public/` 中的生成副本。

## 构建与验证

在仓库根目录安装工作区依赖后执行：

```bash
pnpm --filter @cloudfn/contracts build
pnpm --filter @cloudfn/upload-client build
pnpm --filter @cloudfn/upload-client typecheck
pnpm --filter @cloudfn/upload-client test
```

行为测试覆盖正常上传、丢失响应恢复、稳定 requestId、停止传输、来源和租户/函数/环境约束、危险上传地址拒绝；类型检查覆盖真实包入口和浏览器子路径的 TypeScript 消费方式。

需要文件形式的 npm 包时可运行 `pnpm --filter @cloudfn/upload-client pack`。这会把工作区协议依赖转换为版本依赖；仓库中同时提供 `@cloudfn/contracts`，外部安装时也需要可获取对应版本。本次只是整理源码与可打包结构，没有向 npm 发布包，也没有更改项目授权方式。
