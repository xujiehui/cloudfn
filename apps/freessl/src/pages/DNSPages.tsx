import { Globe2, KeyRound, Plus } from "lucide-react";
import { Credential, DNSDelegation, Job, providers } from "../api";
import { Breadcrumb } from "../components/Layout";
import { Badge, Empty, JobList, Note } from "../components/UI";
import { DelegationManager } from "../components/DNSForms";
import { href } from "../hooks/useRoute";

export function CredentialsPage({
  entries,
  jobs,
  busy,
  edit,
  test,
  disable,
}: {
  entries: Credential[];
  jobs: Job[];
  busy: boolean;
  edit: (c: Credential | "new") => void;
  test: (c: Credential) => void;
  disable: (c: Credential) => void;
}) {
  return (
    <>
      <Breadcrumb title="DNS API 授权" />
      <div className="cf-page-heading">
        <div>
          <h1>DNS API 授权</h1>
          <p>连接域名区域，由平台完成自动验证和续期。</p>
        </div>
        <button className="cf-action primary" onClick={() => edit("new")}>
          <Plus size={17} />
          添加授权
        </button>
      </div>
      <Note>
        使用仅覆盖所需 DNS 区域的最小权限凭据。授权加密保存，不回显。
        <a href={href("guide")}>查看权限指南 →</a>
      </Note>
      {entries.length ? (
        <div className="cf-credential-grid">
          {entries.map((c) => (
            <article className="cf-panel credential-card" key={c.id}>
              <div className="credential-top">
                <Globe2 size={22} />
                <Badge status={c.disabled ? "disabled" : c.status} />
              </div>
              <h2>{c.name}</h2>
              <p>
                <code>{c.zone}</code>
              </p>
              <p className="cf-muted">
                {providers[c.provider]} · 凭据已加密保存
              </p>
              {c.error && <p className="error-text cf-spacing">{c.error}</p>}
              <div className="cf-detail-actions">
                <button className="cf-action" onClick={() => edit(c)}>
                  更新凭据
                </button>
                {!c.disabled && (
                  <>
                    <button
                      className="cf-action"
                      disabled={busy}
                      onClick={() => test(c)}
                    >
                      测试授权
                    </button>
                    <button
                      className="cf-action quiet danger"
                      disabled={busy}
                      onClick={() => disable(c)}
                    >
                      停用
                    </button>
                  </>
                )}
              </div>
            </article>
          ))}
        </div>
      ) : (
        <div className="cf-spacing">
          <Empty
            title="连接你的 DNS 平台"
            text="支持腾讯云 DNSPod、阿里云 DNS 和 Cloudflare；也可以选择免密钥的 CNAME 委托。"
            label="添加 DNS 授权"
            action={() => edit("new")}
          />
        </div>
      )}
      <JobList jobs={jobs.filter((j) => j.kind === "validate")} />
    </>
  );
}
export function DelegationsPage({
  entries,
  jobs,
  available,
  busy,
  report,
  create,
  test,
  revoke,
}: {
  entries: DNSDelegation[];
  jobs: Job[];
  available: boolean;
  busy: boolean;
  report: (e: unknown) => void;
  create: (domain: string) => Promise<void>;
  test: (id: string) => Promise<void>;
  revoke: (id: string) => Promise<void>;
}) {
  return (
    <>
      <Breadcrumb title="CNAME 委托" />
      <div className="cf-page-heading">
        <div>
          <h1>CNAME 委托</h1>
          <p>添加一次解析，无需提供用户 API 密钥。</p>
        </div>
        <KeyRound size={23} />
      </div>
      <div className="cf-dns-manager">
        <DelegationManager
          entries={entries}
          available={available}
          busy={busy}
          report={report}
          create={create}
          test={test}
          revoke={revoke}
        />
      </div>
      <JobList jobs={jobs.filter((j) => j.kind === "validate_delegation")} />
    </>
  );
}
