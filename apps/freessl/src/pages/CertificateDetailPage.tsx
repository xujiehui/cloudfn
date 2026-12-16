import { useEffect, useRef, useState } from "react";
import {
  BookOpen,
  ChevronRight,
  Download,
  FolderDown,
  KeyRound,
  RefreshCw,
} from "lucide-react";
import { api, APIError, Certificate, Job, date } from "../api";
import { CNAMERecords, ManualDNSPanel } from "../components/DNSForms";
import { Badge, Empty, JobList, Note } from "../components/UI";
import { DetailTab, href } from "../hooks/useRoute";

const files = [
  "bundle.zip",
  "cert.pem",
  "chain.pem",
  "fullchain.pem",
  "privkey.pem",
];
export function CertificateDetailPage({
  id,
  tab,
  refreshKey,
  busy,
  report,
  download,
  action,
  updateRenew,
  checkDNS,
}: {
  id: string;
  tab?: DetailTab;
  refreshKey: number;
  busy: boolean;
  report: (error: unknown) => void;
  download: (c: Certificate, version: string, file: string) => void;
  action: (c: Certificate, action: "reissue" | "revoke") => void;
  updateRenew: (c: Certificate, value: boolean) => Promise<boolean>;
  checkDNS: (c: Certificate) => Promise<void>;
}) {
  const [certificate, setCertificate] = useState<Certificate | null>(null);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [error, setError] = useState("");
  const [missing, setMissing] = useState(false);
  const pendingRenew = useRef<boolean | null>(null);
  useEffect(() => {
    let active = true;
    async function load() {
      try {
        const [current, taskList] = await Promise.all([
          api<Certificate>(`/api/certificates/${encodeURIComponent(id)}`),
          api<Job[]>(`/api/jobs?certificateId=${encodeURIComponent(id)}`),
        ]);
        if (active) {
          setCertificate(
            pendingRenew.current === null
              ? current
              : { ...current, autoRenew: pendingRenew.current },
          );
          setJobs(taskList);
          setError("");
          setMissing(false);
        }
      } catch (e) {
        if (!active) return;
        if (e instanceof APIError && e.status === 401) report(e);
        else {
          setError(e instanceof Error ? e.message : "读取失败，请稍后重试。");
          setMissing(e instanceof APIError && e.status === 404);
        }
      }
    }
    void load();
    const timer = setInterval(() => {
      if (!document.hidden) void load();
    }, 3000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [id, refreshKey, report]);
  if (missing)
    return (
      <Empty
        title="无法查看这张证书"
        text="证书不存在，或当前账户没有访问权限。"
      />
    );
  if (!certificate)
    return error ? (
      <Note tone="error">{error}</Note>
    ) : (
      <p className="cf-muted" role="status">
        正在读取证书…
      </p>
    );
  const c = certificate;
  const latest = c.versions.find((v) => v.id === c.latestVersion);
  const downloadable = latest && !latest.revoked;
  const currentTab =
    tab ||
    (c.status === "waiting_dns"
      ? "dns"
      : c.status === "issued"
        ? "overview"
        : "tasks");
  const task = jobs.find(
    (job) => !["succeeded", "cancelled"].includes(job.status),
  );
  const renderDNS = () =>
    c.validationMethod === "cname" ? (
      <div className="cf-detail-grid">
        <section className="cf-panel" aria-label="CNAME 委托验证">
          <h2>添加 CNAME 委托记录</h2>
          <CNAMERecords entries={c.delegations} report={report} />
          {c.status === "waiting_dns" && (
            <button
              className="cf-action primary cf-spacing"
              disabled={busy}
              onClick={() => void checkDNS(c)}
            >
              <RefreshCw size={17} />
              检查 CNAME 并继续签发
            </button>
          )}
        </section>
        <aside className="cf-panel">
          <h2>配置一次，持续续期</h2>
          <p className="cf-muted">
            请持续保留这条 CNAME。移除解析生效或在平台撤销后，将停止后续签发。
          </p>
          <div className="cf-spacing">
            <Note>续期后仍需自行安装新证书和配套私钥。</Note>
          </div>
          <a className="cf-link cf-spacing" href={href("guide")}>
            查看配置指南 →
          </a>
        </aside>
      </div>
    ) : c.validationMethod === "manual_dns" ? (
      <section className="cf-panel">
        <ManualDNSPanel
          certificate={c}
          busy={busy}
          report={report}
          check={() => checkDNS(c)}
        />
      </section>
    ) : (
      <section className="cf-panel">
        <h2>DNS API 授权</h2>
        <p className="cf-muted">
          平台使用已绑定的 DNS
          授权自动验证域名，每次签发与续期仍会重新检查权限。
        </p>
        <dl className="cf-kv">
          {c.bindings.map((binding) => (
            <div className="cf-binding" key={binding.domain}>
              <dt>
                <code>{binding.domain}</code>
              </dt>
              <dd>已绑定 DNS 授权</dd>
            </div>
          ))}
        </dl>
        <a className="cf-action cf-spacing" href={href("credentials")}>
          <KeyRound size={17} />
          管理 DNS 授权
        </a>
      </section>
    );
  return (
    <section aria-label="证书详情">
      <div className="cf-breadcrumb">
        <a href={href("certificates")}>我的证书</a>
        <ChevronRight size={14} />
        <span>证书详情</span>
      </div>
      <div className="cf-detail-heading">
        <div className="cf-heading-line">
          <h1>{c.name}</h1>
          <Badge status={c.status} />
        </div>
        <div className="cf-domain-tags">
          {c.domains.map((domain) => (
            <code key={domain}>{domain}</code>
          ))}
        </div>
      </div>
      <div className="cf-spacing">
        {c.status === "waiting_dns" ? (
          <Note tone="warning">
            <b>等待你配置 DNS</b>
            <p>申请已保存。添加解析记录后，点击检查继续签发。</p>
            {c.error && <p>{c.error}</p>}
          </Note>
        ) : c.error ? (
          <Note tone="error">
            <b>签发需要处理</b>
            <p>{c.error}</p>
            <p>
              {c.validationMethod === "dns_api"
                ? "请检查凭据是否有效，以及所需 DNS 区域的查询、创建和删除记录权限。"
                : c.validationMethod === "cname"
                  ? "请检查 CNAME 是否仍指向本人目标，且没有同名 TXT 或代理记录。"
                  : "请检查全部 TXT 是否同时保留并已传播，过期后重新申请。"}{" "}
              CAA 需允许 letsencrypt.org；遇 CA 限流时请等待任务指定时间。
            </p>
            {latest && <p>已有证书版本仍保留，可在下方下载。</p>}
          </Note>
        ) : c.status === "issued" ? (
          <Note tone="success">
            <b>证书已签发，可以下载安装</b>
            {c.validationMethod === "manual_dns"
              ? "此证书需要手动续期，平台会发送临期提醒。"
              : c.autoRenew
                ? "自动续期已开启。"
                : "自动续期已关闭。"}
            平台完成续期后，仍需安装新证书和配套私钥。
          </Note>
        ) : c.status === "revoked" ? (
          <Note tone="warning">
            此证书已吊销，请重新申请并替换服务器上的文件。
          </Note>
        ) : (
          <Note>
            <b>{task?.stage || "申请已提交"}</b>
            任务在后台执行，你可以离开页面，稍后通过此链接继续查看。
          </Note>
        )}
      </div>
      {error && (
        <div className="cf-spacing">
          <Note tone="error">{error}</Note>
        </div>
      )}
      <div className="cf-detail-actions">
        {downloadable && (
          <button
            className="cf-action primary"
            disabled={busy}
            onClick={() => download(c, latest.id, "bundle.zip")}
          >
            <Download size={17} />
            下载证书
          </button>
        )}
        {c.status !== "revoked" && (
          <button
            className="cf-action"
            disabled={busy}
            onClick={() => action(c, "reissue")}
          >
            <RefreshCw size={17} />
            重新签发
          </button>
        )}
        {latest && c.status !== "revoked" && (
          <button
            className="cf-action quiet danger"
            disabled={busy}
            onClick={() => action(c, "revoke")}
          >
            吊销所有版本
          </button>
        )}
      </div>
      <nav className="cf-tabs" aria-label="证书详情分区">
        {(
          [
            ["overview", "概览"],
            ["dns", "DNS 验证"],
            ["tasks", "任务记录"],
            ["versions", "证书版本"],
          ] as const
        ).map(([value, label]) => (
          <a
            className={`cf-tab ${currentTab === value ? "active" : ""}`}
            href={href("detail", id, value)}
            key={value}
            aria-current={currentTab === value ? "page" : undefined}
          >
            {label}
          </a>
        ))}
      </nav>
      {currentTab === "overview" && (
        <div className="cf-detail-stack">
          {downloadable && (
            <section className="cf-panel">
              <div className="cf-download-icon">
                <FolderDown size={22} />
              </div>
              <h2>下载并安装证书</h2>
              <p className="cf-muted">
                完整文件包，适用于 Nginx、Apache 等常见服务器。
              </p>
              <ul className="cf-file-list">
                {files.slice(1).map((file) => (
                  <li key={file}>{file}</li>
                ))}
              </ul>
              <div className="cf-download-links">
                <button
                  className="cf-action primary"
                  disabled={busy}
                  onClick={() => download(c, latest.id, "bundle.zip")}
                >
                  <Download size={17} />
                  下载 ZIP 文件包
                </button>
                <a className="cf-action" href={href("guide")}>
                  <BookOpen size={17} />
                  查看安装指南
                </a>
              </div>
              <p className="cf-help">私钥下载需要近期邮箱验证。</p>
            </section>
          )}
          <div className="cf-detail-grid">
            <div className="cf-panel">
              <h2>证书信息</h2>
              <dl className="cf-kv">
                <dt>签发机构</dt>
                <dd>Let's Encrypt</dd>
                <dt>密钥类型</dt>
                <dd>{c.keyType === "ec256" ? "ECDSA P-256" : "RSA-2048"}</dd>
                <dt>验证方式</dt>
                <dd>
                  {
                    {
                      cname: "CNAME 委托",
                      dns_api: "DNS API 授权",
                      manual_dns: "手动 TXT 验证",
                    }[c.validationMethod]
                  }
                </dd>
                <dt>签发时间</dt>
                <dd>{latest ? date(latest.createdAt) : "等待签发"}</dd>
                <dt>到期时间</dt>
                <dd>{latest ? date(latest.notAfter) : "尚未签发"}</dd>
                <dt>
                  {c.validationMethod === "manual_dns"
                    ? "建议重新申请"
                    : "计划续期"}
                </dt>
                <dd>{date(c.renewAt)}</dd>
              </dl>
            </div>
            <div className="cf-panel">
              <h2>续期与安装</h2>
              <div className="cf-settings-row">
                <div>
                  自动续期
                  <p>
                    {c.validationMethod === "manual_dns"
                      ? "手动验证需重新申请"
                      : "需要持续保留有效 DNS 授权"}
                  </p>
                </div>
                {c.validationMethod === "manual_dns" ? (
                  <span className="cf-muted">不支持</span>
                ) : (
                  <label className="cf-switch">
                    <input
                      type="checkbox"
                      checked={c.autoRenew}
                      disabled={busy || c.status === "revoked"}
                      aria-label="自动续期"
                      onChange={(e) => {
                        const value = e.target.checked;
                        pendingRenew.current = value;
                        setCertificate((old) =>
                          old ? { ...old, autoRenew: value } : old,
                        );
                        void updateRenew(c, value).then((success) => {
                          pendingRenew.current = null;
                          if (!success)
                            setCertificate((old) =>
                              old ? { ...old, autoRenew: c.autoRenew } : old,
                            );
                        });
                      }}
                    />
                    <span />
                  </label>
                )}
              </div>
              <p className="cf-help cf-spacing">
                下载后请安装完整证书链和配套私钥。自动续期不会替换你服务器上的证书。
              </p>
            </div>
          </div>
        </div>
      )}
      {currentTab === "dns" && renderDNS()}
      {currentTab === "tasks" && <JobList title="任务记录" jobs={jobs} />}
      {currentTab === "versions" && (
        <section className="cf-panel">
          <h2>证书版本</h2>
          {c.versions.length ? (
            c.versions.map((version) => (
              <article className="cf-version" key={version.id}>
                <div className="cf-version-head">
                  <h3>
                    {version.id === c.latestVersion ? "当前版本" : "历史版本"}
                  </h3>
                  <span
                    className={`cf-pill ${version.revoked ? "bad" : version.notAfter * 1000 <= Date.now() ? "waiting" : "good"}`}
                  >
                    {version.revoked
                      ? "已吊销"
                      : version.notAfter * 1000 <= Date.now()
                        ? "已过期"
                        : "有效"}
                  </span>
                </div>
                <p>
                  {date(version.createdAt)} · 有效至 {date(version.notAfter)}
                </p>
                {!version.revoked && (
                  <div className="cf-download-links">
                    {files.map((file) => (
                      <button
                        className={`cf-action ${file === "bundle.zip" ? "primary" : ""}`}
                        key={file}
                        disabled={busy}
                        onClick={() => download(c, version.id, file)}
                      >
                        <Download size={15} />
                        {file === "bundle.zip" ? "下载 ZIP" : file}
                      </button>
                    ))}
                  </div>
                )}
              </article>
            ))
          ) : (
            <p className="cf-muted">签发完成后将在这里提供证书文件。</p>
          )}
          <p className="cf-help">
            包含私钥的下载需要近期邮箱验证，并记录下载审计。
          </p>
        </section>
      )}
    </section>
  );
}
