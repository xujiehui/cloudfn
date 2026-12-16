import { Config, Overview, User, date } from "../api";
import { Breadcrumb } from "../components/Layout";
import { Badge } from "../components/UI";
export function AdminPage({
  overview,
  config,
  user,
  busy,
  changeUser,
  retry,
}: {
  overview: Overview | null;
  config: Config;
  user: User;
  busy: boolean;
  changeUser: (account: User) => void;
  retry: (id: string) => void;
}) {
  if (!user.admin)
    return (
      <div className="cf-panel">
        <h1>需要管理员权限</h1>
        <p className="cf-muted">当前账户没有访问运维管理的权限。</p>
      </div>
    );
  if (!overview)
    return (
      <p role="status" className="cf-muted">
        正在读取运维信息…
      </p>
    );
  return (
    <>
      <Breadcrumb title="运维管理" />
      <div className="cf-page-heading">
        <div>
          <h1>运维管理</h1>
          <p>
            当前环境：{config.environment === "production" ? "生产" : "测试"}
          </p>
        </div>
      </div>
      <div className="cf-admin-stats">
        {[
          ["用户", overview.users],
          ["证书", overview.certificates],
          ["排队任务", overview.queuedJobs],
          ["运行任务", overview.runningJobs],
          ["失败任务", overview.failedJobs],
          ["待清理 DNS", overview.pendingDNSCleanup],
          ["邮件失败", overview.failedMail],
        ].map(([label, value]) => (
          <div className="cf-panel cf-stat" key={label}>
            <span>{label}</span>
            <strong>{value}</strong>
          </div>
        ))}
      </div>
      <section className="cf-panel">
        <h2>账户</h2>
        {overview.accounts.map((account) => (
          <div className="cf-admin-row" key={account.id}>
            <div>
              <strong>{account.email}</strong>
              <p className="cf-muted">
                {account.admin ? "管理员" : "普通用户"}
              </p>
            </div>
            <Badge status={account.disabled ? "disabled" : "verified"} />
            <button
              type="button"
              className="cf-action"
              disabled={busy || account.id === user.id}
              onClick={() => changeUser(account)}
            >
              {account.disabled ? "恢复账户" : "停用账户"}
            </button>
          </div>
        ))}
      </section>
      <section className="cf-panel cf-spacing">
        <h2>失败任务</h2>
        {overview.failedTasks.length ? (
          overview.failedTasks.map((job) => (
            <div className="cf-task" key={job.id}>
              <div>
                <strong>{job.id}</strong>
                <p className="error-text">{job.error}</p>
                <p>
                  {job.kind} · {date(job.createdAt)}
                </p>
              </div>
              <button
                type="button"
                className="cf-action"
                disabled={busy}
                onClick={() => retry(job.id)}
              >
                重试任务
              </button>
            </div>
          ))
        ) : (
          <p className="cf-muted">暂无失败任务。</p>
        )}
      </section>
      <section className="cf-panel cf-spacing">
        <h2>最近审计记录</h2>
        {overview.audit.length ? (
          <div className="cf-audit-list">
            {overview.audit.map((item, index) => (
              <div key={index}>
                <span>{date(item.at)}</span>
                <strong>{item.action}</strong>
                <code>{item.target}</code>
              </div>
            ))}
          </div>
        ) : (
          <p className="cf-muted">暂无审计记录。</p>
        )}
      </section>
    </>
  );
}
