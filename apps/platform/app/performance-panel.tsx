import { Clock3, Gauge } from "lucide-react";
import type { InvocationPerformance } from "@cloudfn/contracts/performance";

function elapsed(value: number) {
  return Number.isFinite(value) && value >= 0
    ? `${new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 }).format(value)} ms`
    : "—";
}

export default function PerformancePanel({ performance: metrics, clientElapsedMs }: {
  performance?: InvocationPerformance | null;
  clientElapsedMs?: number | null;
}) {
  if (!metrics && clientElapsedMs == null) return null;
  const execution = metrics?.execution;
  const completion = metrics?.completion;
  const stages: [string, number | undefined][] = [
    ["读取函数与代码", metrics?.timings.codeLoadMs],
    ["调用限流", metrics?.timings.rateLimitMs],
    ["执行适配器", metrics?.timings.executeMs],
    ["等待执行名额", execution?.queueWaitMs],
    ["取得执行租约", execution?.leaseAcquireMs],
    ["释放执行租约", execution?.leaseReleaseMs],
    ["写入调用日志", completion?.logCommitMs],
    ["静态代码校验", execution?.staticValidationMs],
    ["创建沙箱上下文", execution?.sandboxInitMs],
    ["模块求值", execution?.moduleEvalMs],
    ["handler 与等待", execution?.handlerMs],
    ["释放沙箱", execution?.cleanupMs],
  ];
  return <section className="performance-panel" aria-label="调用性能">
    <div className="mini-heading"><h3><Gauge size={14} />调用性能</h3><span>{metrics?.clock === "io-coarse" ? "I/O 粗粒度计时" : "单调时钟计时"}</span></div>
    <div className="performance-summary">
      {clientElapsedMs != null && <div><span>浏览器请求耗时</span><strong>{elapsed(clientElapsedMs)}</strong></div>}
      {metrics && <>
        <div><span>{completion ? "服务响应就绪" : "日志提交前耗时"}</span><strong>{elapsed(completion?.responseReadyMs ?? metrics.timings.beforeLogMs)}</strong></div>
        <div><span>{completion ? "数据库调用" : "日志提交前数据库调用"}</span><strong>{completion?.dbCalls ?? metrics.database.calls}<small> 次 / {completion?.dbStatements ?? metrics.database.statements} 条 SQL</small></strong></div>
      </>}
    </div>
    {metrics && <details className="performance-details"><summary><Clock3 size={13} />查看阶段耗时与复用情况</summary>
      <div className="performance-flags">
        {execution?.validationCacheHit !== undefined && <span>静态校验：{execution.validationCacheHit ? "缓存命中" : "本次解析"}</span>}
        {execution?.workerReused !== undefined && <span>执行线程：{execution.workerReused ? "复用" : "首次任务"}</span>}
        {execution?.engineCold !== undefined && <span>引擎：{execution.engineCold ? "初始化 / 等待" : "已就绪"}</span>}
      </div>
      <dl>{stages.filter(([, value]) => typeof value === "number" && Number.isFinite(value)).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{elapsed(value!)}</dd></div>)}</dl>
      <p>执行适配器包含排队、租约与内部沙箱阶段，各项不应直接相加。排队期限与执行期限分别计算。handler 耗时包含等待存储操作，每次调用仍创建独立沙箱。</p>
      {metrics.clock === "io-coarse" && <p>托管运行时的时钟可能仅在 I/O 后推进；显示为 0 不代表没有开销。这些数据不能作为精确 CPU 用时。</p>}
      <p>{completion ? "响应就绪为服务内部耗时，不包含平台鉴权、响应序列化与网络传输。" : "历史记录保存于日志提交前，不包含本次日志写入、响应序列化和网络传输。"}{clientElapsedMs != null ? "浏览器请求耗时包含响应接收与解析，不包含后续界面刷新。" : ""}</p>
      <p>这里的数据库计数属于函数服务内部。响应的 Server-Timing 另含 gateway_db_calls 与 gateway_db_statements，覆盖身份、授权和租约等网关操作。</p>
    </details>}
  </section>;
}
