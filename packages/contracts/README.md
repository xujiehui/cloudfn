# @cloudfn/contracts

CloudFn 的公共协议包。浏览器控制台、Node.js / Workers 宿主和上传 SDK 共同使用这里的 DTO、协议类型及已有的配额常量。

## 内容

| 导出 | 内容 |
| --- | --- |
| `@cloudfn/contracts` | 所有公共导出 |
| `@cloudfn/contracts/common` | JSON 值类型 |
| `@cloudfn/contracts/files` | 文件状态、元数据、请求、配额及文件错误 |
| `@cloudfn/contracts/storage` | JSON 数据环境、请求、记录、配额及存储错误 |
| `@cloudfn/contracts/tenancy` | 工作空间、成员、邀请、权限、API Key 的公开信息 |
| `@cloudfn/contracts/performance` | 执行耗时与调用性能响应 |
| `@cloudfn/contracts/sandbox` | 执行结果、日志及校验结果 |
| `@cloudfn/contracts/uploads` | 上传会话、取消结果、示例函数的业务引用及完成结果 |

```ts
import { FILE_LIMITS } from "@cloudfn/contracts/files";
import type { UploadSession } from "@cloudfn/contracts/uploads";
```

作者源位于 `src/`，构建生成 ESM JavaScript 和 TypeScript 声明到 `dist/`。包没有运行时依赖和宿主初始化副作用；类型检查仅使用 ES2022 标准库。

## 边界

数据库连接、对象存储、可信身份适配器、租户授权上下文、StorageScope、执行能力回调、取消信号和沙箱执行选项属于 `apps/platform`。这些内容不通过公共协议包导出。

保留 `apps/platform/lib/*-types.ts` 中的薄兼容入口，是为了让现有业务模块继续使用原导入路径。公开类型及共享常量的权威源已移到本包，不在两个地方分别维护。

## 构建与校验

在仓库根目录安装工作区依赖后执行：

```bash
pnpm --filter @cloudfn/contracts build
pnpm --filter @cloudfn/contracts typecheck
```

`typecheck` 包含对公开 API 的类型消费检查和宿主类型不得导出的边界检查。先构建，再检查通过包名导入的声明文件。

配额常量沿用平台 v0.7.0 的现有值；这次目录迁移没有放宽权限或更改上传、存储限制。包可以由工作区消费及打包，但本次没有发布到 npm，也没有授予新的开源许可证。
