# Monorepo 迁移验证记录

日期：2026-12-14。

## 代码基线与执行环境

- 平台基线为本次可用的 CloudFn Lite v0.7.0 源码快照，原快照 Git 提交 `757245e`。
- 官网基线为已交付的 cloudfn.cn 静态官网 v1.0.0，沿用方案 A Logo。
- 验证环境：Node.js `v24.24.0`，pnpm `11.25.0`。
- 原平台和原官网目录未被此次整理覆盖；迁移结果位于独立的 `cloudfn/` 目录。

## 已通过的检查

| 检查 | 结果与范围 |
| --- | --- |
| 根工作区安装 | `pnpm install --frozen-lockfile` 通过；识别根、2 个应用和 3 个共享包 |
| 外部依赖一致性 | 原锁文件与新锁文件各有 846 个 packages 和 846 个 snapshots，版本键没有新增或删除 |
| 公共包构建 | contracts 输出 ESM／声明；upload-client 输出浏览器 ESM／声明 |
| 独立包消费 | 两个包分别 `pnpm pack`，在工作区外用本地 tgz 离线安装；ESM 导入与 TypeScript 消费检查通过，打包清单中不再保留 `workspace:` 依赖 |
| 类型检查 | contracts 公共边界、SDK 消费方式、平台 `tsc --noEmit` 通过 |
| 上传 SDK 行为测试 | 15 / 15 通过 |
| 平台原有回归及集成单元测试 | 310 / 310 通过；没有跳过测试 |
| 根 `pnpm run check` | 类型、SDK、平台、官网与工作区检查整条命令通过 |
| Node 自托管构建 | `pnpm run build:selfhost` 通过；生成沙箱 worker 与控制台静态文件 |
| Workers/Vinext 构建 | `pnpm run build:hosted` 通过；生成 Worker 与 `dist/server/wrangler.json` |
| Node HTTP 验证 | `pnpm run test:http` 通过：身份校验、CSRF、静态控制台、发布调用、数据环境隔离、修订保护、重启持久化 |
| Node 上传 HTTP 验证 | `pnpm run test:upload-http` 通过：会话、上传、幂等、业务引用、丢失响应恢复、演示资源鉴权 |
| Workers 上传集成验证 | `pnpm run test:upload-cloudflare` 通过：真实本地 workerd、QuickJS WASM、D1、R2、调用、环境隔离、取消与关闭上传 |
| 品牌一致性 | 13 个品牌作者文件与平台原件逐字节一致，平台 favicon 也使用同一共享文件 |
| 官网产物一致性 | 新生成的 23 个静态文件与原官网产物逐字节一致 |
| 官网正式资料检查 | `--strict --validate-only` 按预期返回 1，仅提示主办者名称与公开邮箱未提供 |
| SQL 与资源完整性 | drizzle 的 15 个 SQL／元数据文件、数据库 schema 和 QuickJS WASM 与原平台逐字节一致 |
| 工作区约束 | 单一锁文件、包依赖无环、共享包不依赖应用、公开资源与共享包一致 |

初次离线解析时，旧缓存缺少部分其他操作系统的包元数据。随后使用正常联网的 pnpm 锁文件检查补齐元数据，保留原有依赖安装策略。冻结安装最终通过，本机 644 个依赖包均从已有内容缓存复用；没有为通过安装而关闭策略检查或升级依赖。

## 修正的一条既有计时测试

初次平台回归为 309 / 310 通过。失败用例是 `execution-scheduler.test.ts` 中租约拒绝后的退避重试检查：它在真实 125ms 排队期限内要求至少两次重试。当事件循环延迟较大时，正确行为可能是第一次拒绝后直接达到原截止时间并返回 `QUEUE_TIMEOUT`，但原测试会因此失败。单独运行原用例可通过。

现将该用例改为受控的 Date／setTimeout，明确验证：

- 在 0、50、100ms 获取租约；49、99ms 不提前重试。
- 5ms 时其他租户可以执行。
- 124ms 仍排队，125ms 在原截止时间超时，不延长期限。
- 被拒绝任务未执行，最终队列、保留字节与活动槽位归零。

修改后的单用例、16 项调度器测试和最终 310 项平台回归全部通过。生产调度器与原文件逐字节相同，没有修改生产排队行为。

## 部署验证边界

- 当前环境没有 Docker，因此没有实际构建或启动容器；Dockerfile、Compose 上下文和 pnpm 链接保留方式完成静态审查，Compose YAML 可解析。
- 官网 Nginx 配置未在真实 Nginx 进程中加载，应在目标服务器执行配置检查。
- Workers 集成验证使用本地 workerd／D1／R2，不代表已向线上 Workers 或 Sites 发布。
- 没有改动真实 DNS、HTTPS 证书、数据库、对象存储、生产容器或备案资料。
- 官网主办者和公开邮箱仍待填写，正式发布使用 `pnpm run release:website`。

升级已有 Node 部署时应保留数据绝对路径；升级已有 Docker 部署时应保留原 Compose 项目名或明确绑定原卷。详细迁移步骤见 [工作区说明](monorepo.md) 和 [仓库 README](../../README.md)。
