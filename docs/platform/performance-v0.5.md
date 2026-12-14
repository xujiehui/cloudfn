# CloudFn Lite v0.5 · 执行效率优化

> Monorepo 路径说明：本文件位于 `docs/platform/`。文中的平台内部路径（`deploy/`、`lib/`、`tests/`、`scripts/` 等）相对于 `apps/platform/`；先在仓库根完成 `pnpm install --frozen-lockfile` 与 `pnpm run build:packages`。需要直接运行下文脚本时，先 `cd apps/platform`。

这一版实施可直接验证的查询、初始化和重复解析优化，并补齐性能指标。函数协议、发布回滚、业务存储、文件上传会话和账户权限保持兼容。

## 1. 交付范围

| 改动 | 实现 | 作用 |
| --- | --- | --- |
| 生产代码读取 | 一条带账户条件的函数 / 当前发布版本 LEFT JOIN | 无业务 I/O 的生产调用由 4 次数据库接口调用降到 3 次 |
| 文件读取 | 将函数归属条件与元数据 / 上传会话查询合并 | `files.get`、`files.list`、`files.getUpload` 各一次查询 |
| 静态校验 | 精确源码、校验策略与 Acorn 版本绑定的有界 LRU | 同一源码命中后省去重复 AST 静态校验 |
| Node 执行器 | 固定线程池，在开始监听前等待所有引擎就绪 | 后续任务复用线程和 WASM 引擎 |
| Node 生产产物 | Vite 将可信执行 Worker 与核心编译为 JavaScript | 生产执行线程启动不再加载 TypeScript 转译器 |
| 日志保留 | 覆盖索引和按第 1,000 条边界范围删除 | 保持严格 1,000 条保留，去除旧查询的临时排序 |
| 可观测性 | 分阶段时长、数据库调用与 SQL 数、缓存和执行器标记 | 调试、历史详情和 `Server-Timing` 都能查看适用指标 |

发布和回滚仍立即由数据库中的 `active_version` 决定。缓存只保存静态代码检查成功的事实，不缓存当前版本指针、业务查询结果、用户权限或函数执行结果。

## 2. 两种部署方式的复用边界

| 运行方式 | 可复用 | 每次重新创建 | 重新初始化的情况 |
| --- | --- | --- | --- |
| Sites / Cloudflare Workers | 当前 isolate 内的 WASM Module、静态校验缓存 | QuickJS Runtime、Context、输入、日志和作用域能力 | 新实例、扩容、实例回收、初始化失败或原生运行时异常 |
| Node 自托管 | 固定 Worker 线程、该线程的 WASM Module、该线程的静态校验缓存 | QuickJS Runtime、Context、任务 ID、RPC 状态和能力引用 | 服务重启、硬截止时间、原生异常、清理失败或任务轮换 |

Node 默认保留 2 个线程，可使用 `EXECUTION_CONCURRENCY=1..8` 配置。线程在接收业务前准备就绪，健康线程每处理 200 个任务后轮换；发布校验也算一个任务。线程轮换先结束旧线程，再创建替代线程。没有可用槽位时立即返回 `EXECUTION_BUSY`，不积压无界队列。初始化失败会关闭池并报告错误，不无限创建线程重试。

线程复用不等于函数全局变量复用：在代码中写入 `globalThis.counter` 后，下次调用仍得到新的上下文。每个任务使用独立 ID；旧存储 / 文件 RPC 即使延迟返回，也不能投递给后续任务。

Node 单任务外层 6 秒硬截止时间包含等待执行线程就绪的时间。沙箱原有 24 MiB 内存预算、执行预算、指令限制、5 秒总墙钟限制、20 次能力调用和 4 个在途请求继续生效。已提交的存储操作不会因调用超时自动撤销。

## 3. 静态校验缓存

缓存只记录静态校验通过的源码，最多 **128 条**，累计源码 UTF-8 字节最多 **2 MiB**。两项上限同时执行；字节上限指源码负载，不声称整个进程的实际堆占用只有 2 MiB。条目按最近使用顺序淘汰，失败结果不缓存。

缓存键绑定完整源码、校验策略版本与实际解析器版本。相同代码跨不同函数只复用不含数据或身份的静态检查结论。源码变化后会重新校验；缓存命中也仍然进行大小 / 输入检查、创建独立沙箱、模块求值和资源预算检查。

发布校验继续使用可信终止前缀校验模块，阻止用户顶层语句在发布阶段运行。此版本没有启用 QuickJS `compileOnly`，没有跨 Runtime 保存字节码或 VM handle。静态校验命中不能省略运行时模块编译和初始化。

## 4. 数据库调用变化

这里的“调用”是宿主 `SqlDatabase.first/all/run/batch` 的调用次数，批处理一次调用可能提交多条 SQL。触发器内部工作、数据库物理读写、网络重试和对象存储请求不计入这一数字。

| 场景 | v0.4 | v0.5 | 边界 |
| --- | --- | --- | --- |
| 已发布函数，无业务 I/O | 4 次调用 / 6 条 SQL | 3 次调用 / 5 条 SQL | 包含代码读取、限流及日志批处理 |
| 调试函数，无业务 I/O | 3 次调用 / 5 条 SQL | 3 次调用 / 5 条 SQL | 调试原本即读取一条草稿记录 |
| `context.files.get` | 2 次查询 | 1 次查询 | 单次文件元数据能力，其他调用固定成本另计 |
| `context.files.list` | 2 次查询 | 1 次查询 | 空结果仍能区分函数不存在与有效空列表 |
| `context.files.getUpload` | 3 次查询 | 1 次查询 | 文件已清理时仍可返回保留的 deleted 会话 |

生产查询保留函数不存在 404、未发布 409 和发布版本缺失 503 的区分。文件查询仍限定账户、函数、环境；读取权限与结果在同一语句内判断，不会因为减少查询而放宽权限。

日志写入、累计统计和保留清理仍放在同一个数据库批处理内。新索引为 `(owner_id, created_at, id)`；按相同排序读取第 1,000 条作为边界，只删除更早记录。时间相同的记录按 ID 排序；不足 1,000 条时不删除。没有改成宽松日志上限，也没有将必要的日志写入丢到不可靠的后台任务中。

## 5. 指标怎么读

新的调试结果和调用日志有可空 `performance` 字段，格式版本为 `1`。旧日志返回 `performance: null`，控制台正常展示旧字段。

| 字段 | 含义 |
| --- | --- |
| `durationMs` | 原有沙箱执行耗时口径，保持兼容；不能当作 HTTP 请求总时长 |
| `performance.timings.codeLoadMs` | 查找函数及本次执行代码 |
| `rateLimitMs` | 账户调用限流 SQL |
| `executeMs` | 整个执行适配器，包括相关等待与沙箱执行 |
| `beforeLogMs` | 从宿主开始查找函数，到提交本次调用日志前 |
| `database.calls / statements` | 同一时间范围内已提交的数据库接口调用 / SQL 数 |
| `execution.staticValidationMs` | 静态检查或缓存查询 |
| `execution.sandboxInitMs` | 创建并准备本次独立沙箱 |
| `execution.moduleEvalMs` | 用户模块求值 |
| `execution.handlerMs` | handler 执行，包括等待存储 / 文件能力 |
| `execution.cleanupMs` | 本次沙箱资源释放 |
| `execution.vmTotalMs` | 核心执行总经过时间，包括清理 |
| `execution.validationCacheHit` | 此源码静态校验是否命中缓存 |
| `execution.workerReused` | Node 当前线程是否已经处理过前一任务 |
| `execution.engineCold` | 托管调用是否触发初始化；Node 任务是否实际等待尚未就绪的执行线程 |
| `execution.workerInitMs` | Node 本次任务等待线程就绪的时间；已预热时为 0 |
| `completion.logCommitMs` | 本次日志批处理耗时，仅当前调试响应提供 |
| `completion.responseReadyMs` | 日志写入返回后的服务内部经过时间 |
| `completion.dbCalls / dbStatements` | 加入日志批处理后的调用 / SQL 总数 |

`performance.capturedAt` 固定为 `before-log`。历史记录不包含 `completion`：写日志之前无法知道这次写入用了多久，而为填这个值再增加一次数据库写入会扭曲开销。因此当前调试响应补充完成指标，历史日志保留提交前快照。

`responseReadyMs` 不包含平台鉴权、HTTP Response 序列化、浏览器网络传输或页面渲染。调试面板另外使用浏览器单调时钟，测量调试请求到响应接收并解析完毕的耗时；随后刷新列表的时间不在其中。

这些阶段存在包含关系，不能把所有值直接相加。Node 的 `monotonic` 计时也是经过时间，包含 I/O 等待，并非 CPU 用时。托管 `io-coarse` 计时可能只在 I/O 后推进，纯计算阶段显示 0 并不代表没有开销；精确 CPU 分析应使用平台 CPU profiling。[Cloudflare 官方说明](https://developers.cloudflare.com/workers/observability/dev-tools/cpu-usage/)

HTTP 函数调用与调试响应返回以下 `Server-Timing` 项：

```text
code_load;dur=…,
rate_limit;dur=…,
execute;dur=…,
before_log;dur=…,
log_commit;dur=…,
response_ready;dur=…,
db_calls;desc="…",
db_statements;desc="…",
clock;desc="monotonic 或 io-coarse"
```

`dur` 单位为毫秒；数据库数量使用 `desc`，不伪装成时长。指标由宿主生成，函数的返回值不能覆盖这些头部。

## 6. 构建与升级

```bash
pnpm run build:selfhost
NODE_ENV=production pnpm run start:selfhost
```

`build:selfhost` 先生成 `sandbox-dist/sandbox-worker.mjs`，再构建管理界面。生产模式要求该编译产物存在；缺失时明确报错，不默默回退到运行时 TypeScript 加载。开发模式使用源码加载器，每个线程初始化一次。Docker 构建会生成并复制执行产物。

升级保留原有 `0000`–`0004` 迁移，新增 `0005_amazing_union_jack.sql`：给 `invocations` 增加可空 `performance` 字段，并替换日志排序索引。现有日志、函数版本、业务数据和文件对象不需要回填。数据库迁移由现有自托管启动流程或 Sites 发布流程顺序应用。

自托管更新前按项目现有流程做 SQLite + 文件对象联合备份，构建并重启新服务。托管版使用同一站点的私密发布流程，数据库与文件绑定不变。

## 7. 本地对比基准

脚本从已提交的 v0.4 源码 `b04ea2a1b54c8bc495bb90287b11d88afda80fd3` 创建临时对比目录，复用相同版本的已安装依赖；不重置工作树。每一版本、每一场景均使用隔离数据库、文件目录、管理员令牌和回环端口。两版均设置 `NODE_ENV=production`，新版使用编译后的 Worker。

```bash
pnpm run build:selfhost
pnpm run benchmark:performance
```

默认场景为无业务 I/O 的简单返回、单次 JSON 读取、空文件列表；每场景顺序执行 5 次预热和 30 次测量，池容量为 2、同时仅 1 个请求。脚本核对每次返回值，并记录客户端耗时分布、启动时间、首个发布后调用、数据库计数和新日志中的缓存 / 线程复用标记。

原始结果保存为 [performance-benchmark-v0.5.json](performance-benchmark-v0.5.json)。这是本地 Node 的轻量场景对比，不是托管线上延迟、并发容量或服务承诺。样本较少，报告 p50 / p95 与最大值，不估计 p99；测试没有填满 1,000 条日志，也不代表大文件传输或多租户峰值流量。

### 本次记录

2026-10-31 在同一 Linux x64 / Node.js v24.22.1 环境执行。单位为毫秒，测量覆盖回环 HTTP 请求及 JSON 响应解析：

| 场景 | v0.4 p50 | v0.5 p50 | v0.4 p95 | v0.5 p95 |
| --- | ---: | ---: | ---: | ---: |
| 简单返回，无业务 I/O | 120.299 | 4.944 | 148.576 | 5.848 |
| 单次 JSON 读取 | 123.752 | 5.581 | 154.004 | 10.962 |
| 空文件列表 | 117.174 | 5.901 | 126.313 | 7.505 |

6 组共 180 个正式样本均成功并通过返回值核对。新版每组 30 个正式样本均显示静态校验缓存命中、线程复用，未发生本次任务的引擎初始化等待。新版无业务 I/O 场景固定 3 次数据库调用 / 5 条 SQL，JSON 读取与文件列表场景均为 4 次 / 6 条。

这些轻量任务原来大量时间用于逐次创建 Worker 与初始化引擎，常驻池因此带来明显收益。更重的业务逻辑、较慢的数据库或跨地域网络未包含在这里，不能把该降幅直接套用到所有函数或托管平台。

## 8. 保留的边界

异步维护队列、定时保温、跨 Runtime 字节码缓存、批量业务 API 和提高并发上限未包含在这一版。文件状态维护仍使用既有有界入口；闲置站点没有新增自动清理。对现有每次最多 20 个能力操作的限制、上传原始字节直传、数据库事务与修订 CAS 均未作放宽。

后续优化应结合真实请求的数据库等待、文件操作分布、繁忙拒绝比例及平台 CPU 数据选择。单纯增加线程数或缓存容量，可能增加内存或下游数据库压力，需要单独负载验证。
