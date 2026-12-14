# CloudFn Lite v0.7：有界并发与过载保护

> Monorepo 路径说明：本文件位于 `docs/platform/`。文中的平台内部路径（`deploy/`、`lib/`、`tests/`、`scripts/` 等）相对于 `apps/platform/`；先在仓库根完成 `pnpm install --frozen-lockfile` 与 `pnpm run build:packages`。需要直接运行下文脚本时，先 `cd apps/platform`。

版本日期：2026-11-01（Asia/Shanghai）。依据《CloudFn Lite：4 核 6GB 自托管容量与高并发优化实施方案》1.0，基线为 v0.6.0 / `21b7c9fee66813981242403739c3e771029f7e6e`。

## 1. 本次交付范围

原方案第 13 节建议首轮交付 T01–T04。本版落实自托管起始配置、入口保护、有界短队列、公平调度及排队/租约分离，并增加验收所需的状态标记、运维指标和完整 HTTP 压测工具。

| 原任务 | v0.7 交付 |
| --- | --- |
| T01 目标机配置与基线 | 提供 4 槽 / 3 CPU / 4GiB 配置及可复现压测脚本；本地短测与目标机容量验证分开报告 |
| T02 HTTP 入口预算与代理信任 | 数据库前的在途、频率、来源表、体积、读取期限保护；明确代理 IP 白名单 |
| T03 有界队列与公平调度 | 条目、字节、租户占比和期限四种上限；租户轮转；取消/停机回收 |
| T04 租约与排队分离 | 先保留本地容量，再申请数据库租约；等待期间不持租约；失败受控退避 |
| T10 本轮验收支持 | 真实鉴权 HTTP 负载、资源与延迟记录、故障回归；目标机长测步骤 |

T05 动态租户配额、T07 通用持久幂等、完整 T08 数据库/日志优化、T09 磁盘水位与后端文件资源治理、超过 8 槽的 P3 实验仍按原计划留在后续阶段。本版补充的执行状态用于识别准入拒绝，不等同于持久任务状态查询或幂等协议。

## 2. 部署配置及不同运行环境

| 配置 | Node 自托管默认 | Sites 托管 |
| --- | --- | --- |
| 执行容量 | 4，可配置 1–8 | 每个 Worker isolate 2 |
| 普通 HTTP 在途 | 64 | 每 isolate 64 |
| 文件 HTTP 传输在途 | 4 | 每 isolate 4 |
| 全局等待条数 | 8 | 每 isolate 8 |
| 每租户等待条数 | 2 | 每 isolate 2 |
| 等待载荷预算 | 合计 2MiB | 每 isolate 合计 2MiB |
| 最长排队等待 | 500ms | 500ms |
| 单租户执行名额 | 2，数据库原子约束 | 2，D1 跨 isolate 原子约束 |
| 每租户调用频率 | 60 次/分钟 | 60 次/分钟 |
| 容器预算 | Compose 默认 3 CPU / 4GiB | 由托管平台管理，不能套用 VPS 配置 |

普通 HTTP 在途包括 API、登录与静态请求；文件内容 PUT、GET、HEAD 使用独立文件预算。以上本地入口/队列预算不等于整个托管集群的全局限制。数据库租约继续保证同一租户跨实例的执行上限；本版未引入跨实例共享等待队列。

4 槽配置是 4 vCPU / 6GB 目标主机的验证起点。直接运行 Node 不会自动施加 Compose 的 CPU/内存限制。本次发布到既有 Sites 站点，不表示已经把代码安装到一台独立的 4 核 6GB VPS。原方案的 24–48 / 32 个轻量实例属于内存规划，仍不能当作已验证并发能力。

### Node 环境变量

| 环境变量 | 默认 | 合法范围/用途 |
| --- | ---: | --- |
| `EXECUTION_CONCURRENCY` | 4 | 1–8，执行与发布校验共用 |
| `EXECUTION_QUEUE_LIMIT` | 8 | 0–1024；0 为立即繁忙拒绝 |
| `TENANT_QUEUE_LIMIT` | 2 | 0–1024；同租户全部 Key/函数/环境汇总 |
| `EXECUTION_QUEUE_BYTES_LIMIT` | 2097152 | 1–67108864，等待任务保留字节 |
| `EXECUTION_QUEUE_WAIT_MS` | 500 | 1–5000，原始等待期限不因重排延长 |
| `INGRESS_PROTECTION_ENABLED` | true | 显式 false 关闭粗粒度入口保护，保留租户与执行限制 |
| `HTTP_INFLIGHT_LIMIT` | 64 | 1–1024，普通请求在途 |
| `HTTP_CONNECTION_LIMIT` | 256 | 1–16384，Node socket 数上限 |
| `FILE_TRANSFER_CONCURRENCY` | 4 | 1–64，HTTP 文件传输数 |
| `HTTP_RATE_LIMIT_PER_MINUTE` | 6000 | 1–1000000，认证前全进程固定分钟窗口 |
| `HTTP_SOURCE_RATE_LIMIT_PER_MINUTE` | 600 | 1–1000000，可信来源汇总 |
| `HTTP_SOURCE_KEYS_LIMIT` | 4096 | 1–65536，来源表条目上限 |
| `HTTP_BODY_TIMEOUT_MS` | 15000 | 1–60000，普通请求体总读取时间 |
| `HTTP_BODY_IDLE_TIMEOUT_MS` | 5000 | 1–总读取时间，普通请求体空闲时间 |
| `TRUSTED_PROXY_IPS` | 空 | 最多 32 个明确 IP；默认忽略转发头 |
| `CLOUDFN_CPU_LIMIT` | 3.0 | 仅 Compose 使用的容器 CPU 时间上限 |
| `CLOUDFN_MEMORY_LIMIT` | 4g | 仅 Compose 使用的容器内存上限 |

完整配置见 `deploy/env.example` 与 `compose.yaml`；反向代理示例见 `deploy/nginx.conf.example`。可信代理必须覆盖或正确追加来源链，应用从右向左剥离明确可信的代理。Docker bridge 的 socket peer 可能不是 127.0.0.1，需要使用实际明确的代理地址。租户 ID、尚未验证的 API Key、任意客户端 `X-Forwarded-For` 均不能用作可信租户身份。

托管入口只在实例内做总量保护，不假设 Sites 多跳转发中的来源 IP 头可信。它使用总量 6000 次/分钟的本地窗口，不把所有访问者误放到 Node 默认的单 IP 600 次限制中。

## 3. 准入时序

1. 在身份数据库操作前检查入口预算、可信来源频率、普通请求大小与读取期限。被此层拒绝的请求只增加有界聚合计数，不写逐条调用日志。
2. 验证登录身份/API Key、工作空间角色、函数与环境范围。调用频率在业务服务中扣一次。
3. 没有可用名额时进入可信租户队列。队列同时限制条数、保留字节、租户份额与等待时间。
4. 调度器按租户轮转，同步预占本地容量，随后原子申请数据库租约。申请、执行、清理/释放都占用该本地名额。
5. 调度时建立新的 6 秒宿主期限，包含租约申请、Worker/引擎就绪等待与执行。排队的 500ms 单独计算；沙箱原有 5 秒整体预算和 1 秒 CPU/指令预算继续生效。
6. 租约暂不可用时按 50ms 有界退避重新等待，保留第一次入队的截止时间。内部重试不会重复扣除调用频率。
7. 结束、异常、取消或期限到达时，先撤销能力、清理沙箱，再释放租约和本地名额。未完成的租约申请若晚到成功，先释放租约，绝不补执行已取消任务。

等待载荷按已受限源码、输入的 UTF-8 字节及固定元数据余量计费。文件原始字节不会进入等待队列或 QuickJS。不同 Key、函数和环境不能绕开同一租户的汇总预算。轮转公平针对当前进程/isolate 的可调度等待任务；没有抢占已运行函数，也不承诺跨地域全局公平。

Cloudflare 的队列仅传递调度许可；数据库、沙箱和能力 I/O 必须由原请求自己的异步上下文继续执行，不能由释放名额的另一个请求代执行。

## 4. 取消、超时与 HTTP 契约

每次调用返回平台生成的请求/调用标识。调用方必须以响应头判断平台状态，不能相信函数返回 JSON 中自行声明的同名字段。

| 响应头 | 含义 |
| --- | --- |
| `x-cloudfn-request-id` | 宿主生成的请求关联 ID |
| `x-cloudfn-invocation-id` | 已进入调用服务后的调用 ID |
| `x-cloudfn-response-source` | `platform` 是平台生成的结果；`function` 是正常函数输出，即使业务 HTTP 状态为 503 |
| `x-cloudfn-execution-state` | `not_started` / `unknown` / `completed` 等可信执行状态 |
| `x-cloudfn-queue-wait-ms` | 本次执行准入的等待时间 |
| `Retry-After` | 平台给出的等待秒数；不是自动重放授权 |

`not_started` 表示本次用户函数没有开始；`unknown` 表示不能排除已经产生副作用；`completed` 表示沙箱已返回完成结果，不表示任意多步骤业务自动成为一个事务。

| 场景 | HTTP / code | 状态与建议 |
| --- | --- | --- |
| 粗粒度来源/总频率受限 | 429 `INGRESS_RATE_LIMITED` | `not_started`，按本窗口 Retry-After 等待 |
| HTTP/文件在途满 | 503 `HTTP_BUSY` / `FILE_TRANSFER_BUSY` | `not_started`，Retry-After 1 秒 |
| 来源表已满 | 503 `INGRESS_SOURCE_LIMIT` | `not_started`，按本窗口等待 |
| 租户每分钟额度用完 | 429 `RATE_LIMITED` | `not_started`，保持现有 Retry-After 60 秒 |
| 等待条数/字节/租户份额满 | 503 `EXECUTION_BUSY` | `not_started`，Retry-After 1 秒 |
| 排队期限到达 | 503 `QUEUE_TIMEOUT` | `not_started`，不会在稍后补执行 |
| 请求被取消 | 499 `EXECUTION_CANCELLED`，或连接已关闭 | 排队时为 not_started；已经执行时可能 unknown |
| 服务停止接纳 | 503 `SERVICE_STOPPING` | 等待请求 not_started；已运行请求按清理结果判定 |
| 执行整体/硬期限到达 | 通常 504 | 以可信状态为准；不能假定写入回滚 |
| 函数自行返回业务 503 | 503，source=function | 函数已经执行；不按准入失败自动重试 |

调试接口保留 HTTP 200 的调用结果封装，需要查看 `invocation.status`、`invocation.errorCode` 和新增的 `invocation.executionState`。历史数据库日志结构保持兼容，不回填新的执行状态字段。发布校验继续共用执行容量，排队失败明确返回繁忙/排队超时。

本版没有自动重试任意函数调用，也没有新增通用 `Idempotency-Key` 协议或持久任务查询接口。已经提交或发往数据库/对象存储的操作，可能在客户端断连、宿主超时或沙箱停止后完成。GET 调用也可能写入数据。调用方只能对平台确认尚未执行的拒绝做有限退避；结果未知时先核对业务，保留稳定业务键和修订检查。

与 v0.6 一致，调用额度在入队前扣除；队列满/排队过期仍可能消耗当分钟的 60 次额度，也会沿原同步路径记录失败调用。日志写入失败不证明业务未发生；当前响应头尽量保留宿主已知状态，但没有持久幂等保证。

## 5. 有界观测与数据库保护

自托管 `GET /api/metrics` 只接受部署管理员 Bearer 令牌，租户 API Key、普通登录 Cookie 均不能读取全站指标。该接口不访问数据库，单独限 2 个在途、120 次/分钟，在主入口饱和时仍可观察。

```bash
curl --fail-with-body \
  -H "Authorization: Bearer ${ADMIN_TOKEN}" \
  http://127.0.0.1:3000/api/metrics
```

令牌从自己的安全环境提供；不要将实际令牌写进源码、报告或截图。

| 指标组 | 内容/边界 |
| --- | --- |
| `ingress` | 在途、峰值、拒绝分类、响应状态、最近 512 条完成响应的 P50/P95/P99；HTTP 与文件分开 |
| `execution` | active/acquiring/executing/releasing、等待数/字节、过期/取消/租约拒绝等固定计数 |
| `pool` | 线程预热、忙闲、轮换、启动/退休、完成任务数 |
| `database` | 已投递尚未确认任务、仍等待的调用方、超时与繁忙累计 |
| `process` | RSS、heap、external、CPU 累计微秒；不是容器 CPU 归一化百分比 |

`execution.completed` 是调度 callback 完成次数，不等于业务成功数。指标不使用租户 ID、请求 ID、Key、输入输出或源码作为无界标签。托管没有开放跨租户全站监控端点；响应仍提供本次调用指标。

`Server-Timing` 新增 `gateway_ready`、`gateway_db_calls`、`gateway_db_statements`，覆盖身份、授权、租约、内部业务和补充审计。`gateway_ready` 截止响应对象就绪，不包含外层 Site 鉴权或网络发送。原 `db_calls` / `db_statements` 和持久性能日志保留原有内部服务边界。新增 `queue_wait` 及排队/租约阶段展示，各时段存在包含关系，不能直接相加；Cloudflare 仍标为 I/O 粗粒度时钟。

SQLite Worker 的普通消息最多 256 个。调用方 10 秒等待超时后，消息仍占预算，直到 Worker 确认完成；不会通过超时删记录而无限向阻塞 Worker 继续投递。唯一关闭控制消息可使用额外一个保留名额。没有自动重试超时写入，也没有更改 SQLite 的持久性设置。

文件预算约束 HTTP 传输，直到响应流完成、取消或清理后归还；R2 等后端已提交但尚未结算的写入仍由原有会话状态、writer 标记、配额保留及 reconcile 处理。不要把“4 个 HTTP 传输”解释成全部后端未结算写入绝对最多 4 个。

## 6. 升级、回退与停止服务

本版未追加数据库迁移，旧 `0000`–`0006` 保持原样；租户、函数、版本、业务数据、日志、Key 与文件对象布局沿用 v0.6。

自托管上线前使用项目既有停服联合备份保存 SQLite 与文件树；更新源码/镜像及配置后启动。保持个人/租户身份映射、ADMIN_TOKEN、OIDC 设置和原持久数据卷。不要向已运行数据库手工改写租户并发触发器。

按原方案先验证 4 槽，再根据成功吞吐、尾延迟、拒绝和资源情况考虑 6、8。降低槽位需重启；SIGTERM/SIGINT 先关闭新请求准入、拒绝尚未执行的内存任务，已运行请求按原有宽限时间结束，随后终止剩余 Worker 与关闭数据库。未完成内存队列不跨重启恢复。

回退等待策略可将 `EXECUTION_QUEUE_LIMIT=0` 后重新部署，租户配额和数据库保护仍在。入口保护有显式开关，但关闭后需理解失去前置过载保护。回到 v0.6 源码无需降级 schema；仍应保留备份、原数据卷，并让调用方知道 v0.6 不提供 v0.7 新增状态/队列指标。回退不等同于撤销业务写入。

## 7. 验收与容量结论

### 7.1 已完成的验证

- 最终全量单元测试 **324 项通过，0 失败、0 跳过**；TypeScript 检查与自托管生产构建通过。
- 原有四套真实 Node HTTP 回归通过，覆盖函数与数据 CRUD、文件、函数上传 SDK、多租户 OIDC、CAS 和重启持久化。
- 新增真实 Node HTTP 并发回归通过：同租户跨 Key/函数共享额度、另一租户准入、等待期间不持租约、排队取消/过期没有迟到写入、运行中取消与后续能力撤销、慢请求体前置拒绝、可信来源限频及独立指标准入。
- 原有两套 Cloudflare workerd 回归与新增并发专项通过，使用真实 QuickJS WASM、D1、R2；验证两个 isolate 的租约竞争与请求间隔离。调度授权由全局队列协调，而实际执行、AbortController 和计时器在原始请求自己的 I/O 上下文内创建，避免前一请求结束破坏后一请求的执行。
- 数据库 Worker 测试使用真实 SQLite 写锁，验证超时工作仍占在途预算、迟到确认后才归还预算、写入不被自动重试，以及关闭时保留控制消息名额。
- 控制台新增说明和性能卡片完成宽屏、350px 窄屏合成布局检查，窄屏没有整体横向溢出。临时样例已移除；预览缺少真实站点登录身份，未将布局检查当作登录后的浏览器完整验收。

### 7.2 本地短测记录（2026-11-01）

三组负载按顺序执行，使用生产编译 Worker、正常认证 HTTP、8 个独立租户、4 个执行槽；保留每租户 2 并发、60 次/分钟，没有扩大租户或来源限频。mixed 按 25% 空函数、50% 数据读取、25% CAS 写入组成；compute 在沙箱内分配并触碰 16 MiB 内存，再执行 100,000 次循环。

| 场景 | 业务成功 / 尝试 | 成功 QPS（含排空） | 所有请求 P95 / P99 | 503 繁忙 | 服务进程已观察 RSS 峰值 |
| --- | ---: | ---: | ---: | ---: | ---: |
| mixed，15 秒，8 次/秒，队列 8 | 120 / 120 | 7.990 | 32 / 38 ms | 0 | 174.73 MiB |
| compute，8 秒，32 次/秒，加 32 个突发，队列 0 | 259 / 288 | 32.266 | 164 / 224 ms | 29 | 262.95 MiB |
| 相同 compute，队列 8 | 268 / 288 | 33.419 | 200 / 300 ms | 20 | 268.58 MiB |

这一次对照中，队列 8 多完成 9 次业务、减少 9 次繁忙拒绝，同时增加尾延迟；仅成功请求的 P95 从 46 ms 增至 201 ms。成功 QPS 的分子包含初始突发，分母包含排空时间，因此 compute 的数值可以超过固定到达部分的 32 次/秒。不能据此推断一般业务的提升比例或稳态最大吞吐。

三组均没有 429、500、504、网络错误、业务响应校验错误或客户端跳过；最终执行、等待和租约各阶段计数均归零。两个 compute 样本各完成一次正常 Worker 轮转。平均服务 CPU 核使用量分别为 0.128、0.779、0.937；客户端开始提交的最大延迟分别为 1.828、11.644、62.643 ms，短样本存在调度噪声。

环境为 Node v24.22.1 / Linux x64 / Intel Xeon Platinum 8573C，9 个逻辑 CPU、availableParallelism=8，cgroup 预算 8 CPU / 8 GiB。**该环境不是目标 4 核 6GB 主机，也不是线上 Cloudflare 托管环境。** RSS 是服务进程采样最大值，不能当作整机或容器内存上限。

原始报告保留环境、错误、各租户结果、时延口径、资源采样及源码指纹：

- [mixed 报告](concurrency-benchmark-v0.7.json)
- [关闭队列报告](concurrency-queue-off-v0.7.json)
- [开启队列报告](concurrency-queue-on-v0.7.json)

三组源码指纹均为 `00661d3939f53280b13b693de7d1748ed6d624d3c759fe7f3630428a2e826238`。报告在正式发布提交之前生成，因此记录的 `gitHead` 是 v0.6 基线，`workingTreeDirty=true`；实际测试的是带上述指纹的 v0.7 工作树，不能把基线提交误读成压测代码版本。最终发布提交由 Sites 工作流生成并写入交付源码包的 `SOURCE_REVISION.txt`。

### 7.3 仍需在目标环境完成的容量验证

可复现步骤与报告口径详见 [压测指南](concurrency-benchmark-guide-v0.7.md)。目标主机需按 2、4、6、8 槽每档 10–15 分钟、候选配置 30–60 分钟验证，并加入真实业务数据量、1000 条日志裁剪、文件混合、多个 Worker 轮换和磁盘情况。本地短测不能证明目标 4C6G 的机器极限或长期 99.9% SLO；限流/繁忙响应不计成功 QPS。

本次更新部署到既有私密 Sites；4 槽 / 3 CPU / 4 GiB 是交付的自托管配置。未在本环境启动 Docker 容器，也未在指定 4C6G 主机或真实第三方 OIDC 提供方上执行验收。

## 8. 实现依据

- `lib/execution-scheduler.ts`、`lib/tenant-gateway.ts`：租户轮转、独立排队期限、原子准入、租约与能力生命周期。
- `lib/ingress.ts`、`lib/hosted-admission.ts`、`deploy/server.ts`、`deploy/proxy.ts`：前置入口与流边界。
- `lib/sandbox-core.ts`、`lib/cloudflare-sandbox.ts`、`deploy/sandbox-pool.ts`：每次独立沙箱、取消与可信执行状态。
- `deploy/database-client.ts`：已投递工作预算、超时未知结果与关闭控制消息。
- [Cloudflare Request.signal 兼容开关](https://developers.cloudflare.com/workers/configuration/compatibility-flags/#enable-requestsignal-for-incoming-requests)：本版构建启用 `enable_request_signal`；通过代理后的取消仍取决于外层传递行为。
- [Node.js 24 HTTP 文档](https://nodejs.org/download/release/latest-v24.x/docs/api/http.html)：请求/响应流、连接关闭与超时行为。
