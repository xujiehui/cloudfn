# v0.7 HTTP 并发验证与压测脚本

> Monorepo 路径说明：本文件位于 `docs/platform/`。文中的平台内部路径（`deploy/`、`lib/`、`tests/`、`scripts/` 等）相对于 `apps/platform/`；先在仓库根完成 `pnpm install --frozen-lockfile` 与 `pnpm run build:packages`。需要直接运行下文脚本时，先 `cd apps/platform`。

本文对应 `scripts/benchmark-concurrency.mjs` 和 `tests/concurrency-http.mjs` 的实际接口。它们用于验证 v0.7 的入口保护、租户调度、取消和资源边界，并为目标服务器收集完整 HTTP 样本。

本地短测结果不等于 4 vCPU / 6GB 主机容量，也不等于 Sites / Cloudflare 托管部署的容量。目标机结论需要在目标硬件、实际容器配额和业务负载下重新测量。

## 1. 前提与隔离范围

在项目根目录运行，要求 Node.js 24 及已安装的项目依赖。先构建自托管产物：

```bash
pnpm run build:selfhost
```

脚本启动生产编译版 QuickJS Worker 和真实 Node HTTP 服务；通过部署管理员 Bearer 身份正常创建团队、函数和限定函数/生产环境的应用 Key。每次运行使用新的随机管理员令牌、临时 SQLite 数据库、临时文件目录及仅绑定 `127.0.0.1` 的端口，退出时关闭子进程并删除这些临时数据。

脚本不接收外部服务 URL 或已有数据库路径，不连接线上站点，不通过 SQL 修改租户额度，不伪造用户或租户身份。应用 Key 和管理员令牌只用于本次进程及临时数据库；报告不保存令牌、租户 ID、业务请求体或源码正文。

同一管理员最多拥有 10 个空间，包含其个人空间。因此脚本最多创建 9 个测试团队。调用始终保留每租户 **2 个执行名额、60 次/分钟** 的真实限制。

## 2. 运行 HTTP 回归验证

```bash
node tests/concurrency-http.mjs
```

该脚本验证以下具有业务意义的边界：

- 同租户不同 Key、不同函数合并计算执行与等待额度；多建 Key 不能绕过限制。
- 租户 A 有两个正在运行、两个正在等待的请求时，另一个租户仍能利用可用槽位执行。
- 等待请求没有数据库执行租约；队列溢出、排队超时和排队取消不会在稍后执行函数或写入测试标记。
- 运行中请求在完成第一笔写入后被客户端取消：第一笔写入仍保留，后续能力调用被阻止，Worker 和租约能恢复。
- 普通 HTTP 在途额度在昂贵鉴权之前生效；未完成登录请求体占满额度时，后续请求得到受控拒绝。断连后在途额度释放，独立运维指标接口仍可读取。
- 未配置可信代理时，伪造不同 `X-Forwarded-For` 不能绕过 socket 来源限频。
- 应用 Key 和未认证请求不能读取全站运维指标。

执行场景使用 **200ms 排队期限**，便于稳定触发超时边界；默认部署排队期限仍为 500ms。测试函数有不超过 700ms 的合成计算，运行在原有 1 秒 CPU/指令预算内。此脚本是故障与边界验收，不是吞吐跑分。

调度器单元测试另外覆盖精确的队列条数、字节预算、轮转公平、租约拒绝重试、停机和生命周期交错；HTTP 测试不试图在负载下复刻所有内部状态。

## 3. 运行固定到达率压测

默认运行 4 槽、8 个团队、15 秒固定每秒 8 个请求的混合负载：

```bash
node scripts/benchmark-concurrency.mjs
```

显式等价命令：

```bash
node scripts/benchmark-concurrency.mjs \
  --concurrency 4 \
  --tenants 8 \
  --duration 15 \
  --rate 8 \
  --profile mixed \
  --output ../../docs/platform/concurrency-benchmark-v0.7.json
```

### 全部命令行选项

| 选项 | 默认值 | 可用范围 / 含义 |
| --- | --- | --- |
| `--concurrency` | `4` | 整数 1–8；本次 Node 执行池容量 |
| `--tenants` | `8` | 整数 1–9；通过 HTTP 合法创建的团队数 |
| `--duration` | `15` | 整数 1–3600；固定到达率提交窗口，单位秒；排空时间另计 |
| `--rate` | `8` | 大于 0、至多 1000；每秒计划提交请求数，可用小数 |
| `--profile` | `mixed` | `noop`、`read`、`write`、`mixed`、`operations` 或 `compute` |
| `--burst` | `0` | 整数 0–1024；固定到达负载开始前立即提交的额外请求数 |
| `--queue-wait-ms` | `500` | 整数 1–5000；调度队列最大等待期限 |
| `--queue-limit` | `8` | 整数 0–128；全局等待条数；0 表示无等待名额 |
| `--source-rate-limit` | `600` | 整数 1–1000000；同一来源入口每分钟请求数 |
| `--global-rate-limit` | `6000` | 整数 1–1000000；进程入口每分钟请求数 |
| `--output` | `../../docs/platform/concurrency-benchmark-v0.7.json` | JSON 报告路径；相对路径以平台目录 `apps/platform/` 解析，支持绝对路径 |

固定参数同时写入报告：租户等待 2 条、排队载荷 2MiB、普通 HTTP 在途 64、文件传输名额 4、HTTP 连接上限 256、来源表最多 4096 项、JSON 请求体总读取期限 15 秒/空闲期限 5 秒。入口保护保持启用，可信代理列表为空。

每次运行先顺序配置函数与 Key，再为每个租户预热调用一次。配置与预热使用真实入口，因此会消耗对应限频额度。所有团队通过本机回环地址发请求，共享同一个入口来源预算。

### 工作负载

| 名称 | 实际工作 |
| --- | --- |
| `noop` | 返回小 JSON，校验函数执行成功与序列号 |
| `read` | 从真实生产命名空间读取预置 JSON |
| `write` | 先读取最多 32 个复用业务 key 中的一个，再按其 revision 条件写入；冲突按错误统计，不自动重试 |
| `mixed` | 按计划序列形成 25% 小 JSON、50% 真实读取、25% 条件写入 |
| `operations` | 每次执行 16 次真实读取，分为 4 批、每批并行 4 次，保持原有能力操作限制 |
| `compute` | 在函数中分配并触及 16MiB 数组，再完成有界计算，返回校验信息 |

写入使用有限 key 集合，长测不会仅因不断创建测试 key 耗尽 2000 key 配额。数据库调用、调用日志、租户身份与权限校验、租约取得及释放都经过正式请求路径。

## 4. 对照实验

### 有队列与立即拒绝

在相同机器、相同应用版本和相同参数下分别运行，不并行执行两个压测进程：

```bash
node scripts/benchmark-concurrency.mjs \
  --duration 8 --rate 32 --concurrency 4 --tenants 8 \
  --profile compute --burst 32 --queue-limit 0 \
  --output ../../docs/platform/concurrency-queue-off-v0.7.json

node scripts/benchmark-concurrency.mjs \
  --duration 8 --rate 32 --concurrency 4 --tenants 8 \
  --profile compute --burst 32 --queue-limit 8 \
  --output ../../docs/platform/concurrency-queue-on-v0.7.json
```

这组是短突发对照示例，不预先保证队列一定提高某个百分比。应同时比较业务成功数、503 分类、所有请求延迟、成功请求延迟、排队期限命中和 CPU/RSS。短队列以有限等待吸收突发；它不会增加 CPU 核数或绕过每租户配额。

### 目标机逐档与持稳

原实施方案要求在 **2、4、6、8 槽**下逐档测试，每档 10–15 分钟；最终候选配置再连续观察 30–60 分钟。示例先使用 8 个团队、每秒 6 个请求，使正常负载留出每租户 60 次/分钟的空间：

```bash
node scripts/benchmark-concurrency.mjs \
  --duration 600 --rate 6 --concurrency 4 --tenants 8 \
  --profile mixed --output ../../docs/platform/target-4slots-10min.json

node scripts/benchmark-concurrency.mjs \
  --duration 1800 --rate 6 --concurrency 4 --tenants 8 \
  --profile mixed --output ../../docs/platform/target-candidate-30min.json
```

其他档位修改 `--concurrency`，保持其他条件一致。先完成当前档位，再根据成功吞吐、拒绝、尾延迟、CPU、RSS 和错误情况决定下一档。记录 CPU 型号、实际容器限制、磁盘类型、剩余空间、网络与系统活动。该脚本直接运行 Node，不替调用方创建 3 CPU/4GiB 容器资源限制；若需要验证容器配额，应在相应受限测试环境内运行并核对报告的 cgroup 读数。

持续请求超过所有合法测试租户的总额度时，429 应按预期出现。该结果证明限额行为，不代表测出了硬件极限。脚本允许显式调整粗粒度入口限频以单独观察下层瓶颈，但不会调整租户 60 次/分钟或 2 并发配额；配置差异会完整记录。

## 5. 如何读取报告

报告格式为 `cloudfn-concurrency-benchmark-v1`。

| 字段 | 口径 |
| --- | --- |
| `application` | 服务健康接口版本、Git HEAD、工作树是否有改动、源码及生产 Worker SHA-256 指纹 |
| `environment` | 实际 Node/平台/CPU/内存信息，以及当前可读取的 cgroup CPU/内存/Swap 原始值；读不到时为 null |
| `configuration` | 此次测试服务的明确入口与队列参数 |
| `result.scheduled` / `attempted` / `clientSkipped` | 计划到达数、实际发出的请求数、压测客户端因自身在途上限未发出的请求数 |
| `successfulResponses` | HTTP 200，且业务 `ok` 与请求序列号核对通过的响应数 |
| `successfulQpsIncludingDrain` | 业务成功数除以固定提交窗口到最后一个请求结束的时间，包含排空；不包含后续等待采样循环收尾的时间 |
| `statusCounts` / `errorCodeCounts` | HTTP 状态及有限错误码分类；429/503/504/500 不计入业务成功 |
| `networkErrors` / `invalidSuccessBodies` | 连接/响应读取失败，以及 2xx 但业务成功校验不通过的数量 |
| `latencyMs.allCompletedRequests` | 所有已发出并结束的尝试，包含拒绝和网络失败的耗时 |
| `latencyMs.businessSuccesses` | 仅业务成功样本耗时；不能替代上面的所有请求分布 |
| `latencyMs.fromScheduledArrival` | 从计划到达时刻到请求结束，包含压测客户端自身调度延迟 |
| `latencyMs.loadGeneratorStartLag` | 实际发起时间相对计划到达时刻的延迟 |
| `serverTimingMs` | 响应中实际出现的 gateway、排队、执行与日志时段；有包含关系，不能直接求和 |
| `gatewayDatabase` | 有相关响应头的样本中，完整网关路径的 DB 接口调用数与 SQL 语句数；不是数据库 Worker 排队耗时 |
| `resources` | 运维指标起止快照及约每秒采样，已观察到的服务 RSS 峰值与实际观察窗口的平均 CPU 核使用量 |
| `tenants` | 按测试租户序号统计成功/拒绝/失败；不保存租户身份或 Key |

延迟采用固定内存直方图，所有样本都计入，最近秩百分位精度为 1ms。30 秒及以上进入显式溢出桶，同时保留实际最大值。小样本的 P99 通常接近最大值，不是长期尾延迟证明。

客户端最多保留 256 个在途请求；若 `clientSkipped` 非零、开始延迟持续增加，或请求总量没有按计划发出，该轮不能作为设定到达率下的容量结论。压测客户端和服务运行在同一台机器，CPU 竞争同样需要考虑。

## 6. 本轮能证明与仍需验证的事项

HTTP 回归和本地短测能验证本版的入口保护、等待/执行分离、可信租户汇总预算、取消与资源回收，并提供当前环境下的样本。它们不自动证明生产 99.9% 成功率、目标主机的最终容量、多实例调度能力、文件传输饱和容量或磁盘耗尽恢复。

目标业务上线前的容量报告还应包含真实业务比例、足够的日志与数据规模、长时资源曲线、多个 Worker 轮转周期、文件混合流量和故障恢复。超过 8 槽的实验仍属后续阶段，不能用内存预算推导值代替实测。
