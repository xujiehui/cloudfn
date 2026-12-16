import React, { FormEvent, useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  ArrowDownToLine,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronRight,
  CircleHelp,
  Clock3,
  ExternalLink,
  Fingerprint,
  Globe2,
  KeyRound,
  LayoutDashboard,
  LoaderCircle,
  LockKeyhole,
  LogOut,
  Mail,
  Plus,
  RefreshCw,
  ShieldCheck,
  Shield,
  Sparkles,
  TerminalSquare,
  TriangleAlert,
  X,
} from "lucide-react";
import {
  api,
  APIError,
  Binding,
  Certificate,
  Config,
  Credential,
  DNSDelegation,
  date,
  Job,
  ManualDNS,
  Overview,
  providers,
  User,
} from "./api";
import "./styles.css";

type View =
  | "home"
  | "certificates"
  | "credentials"
  | "delegations"
  | "apply"
  | "guide"
  | "privacy"
  | "terms"
  | "admin";
const stateLabels: Record<string, string> = {
  issued: "已签发",
  pending: "等待签发",
  waiting_dns: "等待 DNS 配置",
  failed: "需要处理",
  revoked: "已吊销",
  queued: "等待处理",
  running: "执行中",
  succeeded: "已完成",
  cancelled: "已取消",
  verified: "已验证",
  unchecked: "待验证",
  error: "需检查",
  disabled: "已停用",
};
function Badge({ status }: { status: string }) {
  return (
    <span
      className={`badge ${["issued", "verified", "succeeded"].includes(status) ? "good" : ["error", "failed", "revoked"].includes(status) ? "bad" : ""}`}
    >
      <span />
      {stateLabels[status] || status}
    </span>
  );
}
function Busy({ active }: { active: boolean }) {
  return active ? (
    <LoaderCircle size={16} className="spin" />
  ) : (
    <ArrowRight size={16} />
  );
}
function Modal({
  title,
  children,
  close,
}: {
  title: string;
  children: React.ReactNode;
  close: () => void;
}) {
  const ref = React.useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => {
      dialog?.close();
    };
  }, []);
  return (
    <dialog ref={ref} className="modal" onCancel={close}>
      <div className="modal-head">
        <h2>{title}</h2>
        <button className="icon-button" onClick={close} aria-label="关闭">
          <X size={20} />
        </button>
      </div>
      {children}
    </dialog>
  );
}
function App() {
  const [view, setView] = useState<View>("home");
  const [entryMethod, setEntryMethod] = useState<
    "dns_api" | "manual_dns" | "cname"
  >();
  const [delegations, setDelegations] = useState<DNSDelegation[]>([]);
  const [user, setUser] = useState<User | null>(null);
  const [config, setConfig] = useState<Config | null>(null);
  const [credentials, setCredentials] = useState<Credential[]>([]);
  const [certificates, setCertificates] = useState<Certificate[]>([]);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [overview, setOverview] = useState<Overview | null>(null);
  const [auth, setAuth] = useState(false);
  const [email, setEmail] = useState("");
  const [challenge, setChallenge] = useState("");
  const [code, setCode] = useState("");
  const [resendAt, setResendAt] = useState(0);
  const [clock, setClock] = useState(Date.now());
  useEffect(() => {
    if (!auth) return;
    const timer = setInterval(() => setClock(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [auth]);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [domain, setDomain] = useState("");
  const [editCredential, setEditCredential] = useState<
    Credential | "new" | null
  >(null);
  const [selected, setSelected] = useState<Certificate | null>(null);
  const [loaded, setLoaded] = useState(false);
  const report = useCallback((error: unknown) => {
    if (
      error instanceof APIError &&
      (error.status === 401 || error.code === "recent_login_required")
    ) {
      setAuth(true);
      if (error.status === 401) setUser(null);
    }
    setNotice(error instanceof Error ? error.message : "请求失败，请重试");
  }, []);
  const refresh = useCallback(async () => {
    const [ds, cs, js, cnames] = await Promise.all([
      api<Credential[]>("/api/dns-credentials"),
      api<Certificate[]>("/api/certificates"),
      api<Job[]>("/api/jobs"),
      api<DNSDelegation[]>("/api/dns-delegations"),
    ]);
    setDelegations(cnames);
    setCredentials(ds);
    setCertificates(cs);
    setJobs(js);
    setSelected((old) =>
      old ? cs.find((c) => c.id === old.id) || null : null,
    );
  }, []);
  useEffect(() => {
    Promise.all([
      api<Config>("/api/config").then(setConfig),
      api<User>("/api/auth/me")
        .then((u) => {
          setUser(u);
          setEmail(u.email);
        })
        .catch((e) => {
          if (!(e instanceof APIError && e.status === 401)) report(e);
        }),
    ])
      .catch(report)
      .finally(() => setLoaded(true));
  }, [report]);
  useEffect(() => {
    if (!user) return;
    refresh().catch(report);
    const interval = setInterval(() => {
      if (!document.hidden) refresh().catch(report);
    }, 5000);
    return () => clearInterval(interval);
  }, [user, refresh, report]);
  useEffect(() => {
    if (view === "admin" && user?.admin)
      api<Overview>("/api/admin/overview").then(setOverview).catch(report);
  }, [view, user, jobs, report]);
  async function act(work: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    try {
      await work();
    } catch (e) {
      report(e);
    } finally {
      setBusy(false);
    }
  }
  function navigate(next: View) {
    if (
      ["apply", "certificates", "credentials", "delegations", "admin"].includes(
        next,
      ) &&
      !user
    )
      setAuth(true);
    setView(next);
    window.scrollTo({ top: 0, behavior: "smooth" });
  }
  async function sendCode(event: FormEvent) {
    event.preventDefault();
    await act(async () => {
      const result = await api<{ challengeId: string }>(
        "/api/auth/code",
        "POST",
        { email },
      );
      setChallenge(result.challengeId);
      setResendAt(Date.now() + 60000);
      setNotice("验证码已发送，请查看邮箱。");
    });
  }
  async function login(event: FormEvent) {
    event.preventDefault();
    await act(async () => {
      const u = await api<User>("/api/auth/verify", "POST", {
        challengeId: challenge,
        code,
      });
      setUser(u);
      setEmail(u.email);
      setAuth(false);
      setChallenge("");
      setCode("");
      setNotice("邮箱验证成功。");
    });
  }
  async function certificateAction(
    c: Certificate,
    action: "reissue" | "revoke",
  ) {
    if (
      action === "revoke" &&
      !window.confirm("吊销后，此证书的所有已签发版本将失效。确定继续？")
    )
      return;
    await act(async () => {
      await api(
        `/api/certificates/${c.id}/${action}`,
        "POST",
        {},
        crypto.randomUUID(),
      );
      await refresh();
      setNotice(
        action === "revoke" ? "吊销任务已提交。" : "重新签发任务已提交。",
      );
    });
  }
  async function download(c: Certificate, version: string, file: string) {
    await act(async () => {
      const response = await fetch(
        `/api/certificates/${c.id}/versions/${version}/download?file=${encodeURIComponent(file)}`,
        { credentials: "same-origin" },
      );
      if (!response.ok) {
        const data = await response.json();
        throw new APIError(data.code, data.message, response.status);
      }
      const url = URL.createObjectURL(await response.blob());
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = file;
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    });
  }
  const activeCredentials = credentials.filter((c) => !c.disabled);
  const protectedView = [
    "apply",
    "certificates",
    "credentials",
    "delegations",
    "admin",
  ].includes(view);
  const latest = selected?.versions.find(
    (v) => v.id === selected.latestVersion,
  );
  return (
    <>
      <header className="site-header">
        <div className="header-inner">
          <button className="brand" onClick={() => navigate("home")}>
            <img src="/brand/cloudfn-mark.svg" alt="" />
            <span>
              CloudFn <b>FreeSSL</b>
            </span>
          </button>
          <nav aria-label="主导航">
            <button
              className={view === "home" ? "active" : ""}
              onClick={() => navigate("home")}
            >
              首页
            </button>
            <button
              className={view === "certificates" ? "active" : ""}
              onClick={() => navigate("certificates")}
            >
              证书管理
            </button>
            <button
              className={view === "guide" ? "active" : ""}
              onClick={() => navigate("guide")}
            >
              使用指南
            </button>
            {user?.admin && (
              <button onClick={() => navigate("admin")}>运维</button>
            )}
          </nav>
          <div className="header-actions">
            {user ? (
              <>
                <span className="user-email" title={user.email}>
                  {user.email}
                </span>
                <button
                  className="icon-button"
                  aria-label="退出登录"
                  onClick={() =>
                    act(async () => {
                      await api("/api/auth/logout", "POST", {});
                      setUser(null);
                      setCertificates([]);
                      setCredentials([]);
                      setDelegations([]);
                      setJobs([]);
                      setSelected(null);
                      setView("home");
                    })
                  }
                >
                  <LogOut size={18} />
                </button>
              </>
            ) : (
              <button className="button small" onClick={() => setAuth(true)}>
                登录 / 注册 <ArrowRight size={15} />
              </button>
            )}
          </div>
        </div>
      </header>
      {notice && (
        <div className="toast" role="status">
          <span>{notice}</span>
          <button
            className="icon-button"
            aria-label="关闭提示"
            onClick={() => setNotice("")}
          >
            <X size={17} />
          </button>
        </div>
      )}
      {config?.environment === "staging" && (
        <div className="environment">
          <TriangleAlert size={15} />{" "}
          当前为测试签发环境，下载的证书不受浏览器信任。
        </div>
      )}
      <main>
        {view === "home" && (
          <>
            <section className="hero wrap">
              <div className="hero-copy">
                <div className="eyebrow">
                  <span className="status-dot" /> FREE CERTIFICATES. LESS WORRY.
                </div>
                <h1>
                  为每一个想法，
                  <br />
                  加一份<span>安全。</span>
                </h1>
                <p className="hero-description">
                  让 HTTPS 成为创造的起点。
                  <br />
                  免费申请 SSL 证书，自动签发与续期，
                  <br className="desktop-break" />
                  为你的域名，留住每一份信任。
                </p>
                <form
                  className="quick-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    navigate("apply");
                  }}
                >
                  <Globe2 size={20} />
                  <input
                    type="text"
                    aria-label="申请证书的域名"
                    placeholder="输入你的域名，如 example.com"
                    value={domain}
                    onChange={(e) => setDomain(e.target.value)}
                  />
                  <button className="button" type="submit">
                    申请免费证书 <ArrowRight size={17} />
                  </button>
                </form>
                <p className="fine-print">
                  无需提供 API 密钥，也可以{" "}
                  <button
                    className="text-button"
                    onClick={() => {
                      setEntryMethod("manual_dns");
                      navigate("apply");
                    }}
                  >
                    手动 DNS 验证 <ArrowRight size={14} />
                  </button>
                </p>
                {config?.cnameDelegationAvailable && (
                  <p className="fine-print">
                    <button
                      className="text-button"
                      onClick={() => {
                        setEntryMethod("cname");
                        navigate("apply");
                      }}
                    >
                      CNAME 委托 · 免密钥自动续期 <ArrowRight size={14} />
                    </button>
                  </p>
                )}
                <div className="hero-checks">
                  <span>
                    <Check size={15} /> 支持通配符
                  </span>
                  <span>
                    <Check size={15} /> 自动续期
                  </span>
                  <span>
                    <Check size={15} /> 无需信用卡
                  </span>
                </div>
              </div>
              <div className="hero-art" aria-hidden="true">
                <div className="art-orbit orbit-one" />
                <div className="art-orbit orbit-two" />
                <div className="floating-lock">
                  <LockKeyhole size={25} />
                </div>
                <div className="certificate-preview">
                  <div className="preview-top">
                    <span className="preview-brand">
                      <ShieldCheck size={20} /> CloudFn FreeSSL
                    </span>
                    <span className="preview-dots">•••</span>
                  </div>
                  <div className="shield-emblem">
                    <ShieldCheck size={66} strokeWidth={1.35} />
                  </div>
                  <div className="preview-label">SSL / TLS CERTIFICATE</div>
                  <h3>让信任，自然发生。</h3>
                  <div className="preview-divider" />
                  <div className="preview-row">
                    <span>保护范围</span>
                    <b>你的域名及其子域名</b>
                  </div>
                  <div className="preview-row">
                    <span>签发机构</span>
                    <b>Let’s Encrypt</b>
                  </div>
                  <div className="preview-row">
                    <span>续期方式</span>
                    <span className="preview-auto">
                      <RefreshCw size={13} /> 自动续期
                    </span>
                  </div>
                  <div className="preview-footer">
                    <span className="status-dot" /> 从第一次连接，开始守护。
                  </div>
                </div>
                <div className="floating-check">
                  <CheckCircle2 size={20} />
                  <div>
                    <strong>少一点维护</strong>
                    <span>多一点安心</span>
                  </div>
                </div>
              </div>
            </section>
            <section className="provider-strip wrap">
              <span>连接你熟悉的 DNS 平台</span>
              <div>
                腾讯云 <b>DNSPod</b>
              </div>
              <div>
                阿里云 <b>DNS</b>
              </div>
              <div>
                <Globe2 size={21} /> <b>Cloudflare</b>
              </div>
            </section>
            <section className="section wrap">
              <div className="section-heading">
                <div>
                  <div className="eyebrow">SECURE BY DEFAULT</div>
                  <h2>
                    把复杂留给我们，
                    <br />
                    把时间留给创造。
                  </h2>
                </div>
                <p>
                  从申请到续期，让证书管理更清晰。
                  <br />
                  小站点、大想法，都值得被认真保护。
                </p>
              </div>
              <div className="feature-grid">
                {[
                  [
                    ShieldCheck,
                    "免费，且受到信任",
                    "使用 Let’s Encrypt 公共可信证书，支持单域名、多域名和通配符。",
                  ],
                  [
                    RefreshCw,
                    "续期，提前安排",
                    "授权 DNS 后自动完成签发与续期，成功或异常都会通过邮件通知。",
                  ],
                  [
                    Fingerprint,
                    "密钥，妥善保护",
                    "DNS 授权与证书私钥加密保存，私钥下载前需要近期邮箱验证。",
                  ],
                ].map(([Icon, title, text]) => {
                  const I = Icon as typeof Shield;
                  return (
                    <article className="feature-card" key={String(title)}>
                      <div className="feature-icon">
                        <I size={24} />
                      </div>
                      <h3>{String(title)}</h3>
                      <p>{String(text)}</p>
                    </article>
                  );
                })}
              </div>
            </section>
            <section className="steps-section">
              <div className="wrap">
                <div className="eyebrow">THREE STEPS TO HTTPS</div>
                <h2>
                  从你的域名，
                  <br />
                  到安全的连接。
                </h2>
                <div className="steps">
                  <article>
                    <span>01</span>
                    <h3>添加域名与 DNS 授权</h3>
                    <p>验证邮箱，输入域名，连接域名所在的 DNS 平台。</p>
                  </article>
                  <article>
                    <span>02</span>
                    <h3>自动验证并签发</h3>
                    <p>平台完成 DNS 验证，展示实时任务状态与处理结果。</p>
                  </article>
                  <article>
                    <span>03</span>
                    <h3>下载，安装，再出发</h3>
                    <p>
                      下载证书和私钥安装到服务器；后续续期成功也需重新安装。
                    </p>
                  </article>
                </div>
                <button
                  className="text-button"
                  onClick={() => navigate("guide")}
                >
                  查看完整安装指南 <ArrowRight size={17} />
                </button>
              </div>
            </section>
            <section className="section wrap faq">
              <div>
                <div className="eyebrow">GOOD QUESTIONS</div>
                <h2>
                  开始之前，
                  <br />
                  你可能想知道。
                </h2>
              </div>
              <div className="faq-list">
                <details>
                  <summary>免费证书可以用于正式网站吗？</summary>
                  <p>
                    生产环境签发的 Let’s Encrypt
                    证书可用于正式网站。测试环境证书仅用于验证流程，不受浏览器信任。证书的实际有效期由
                    CA 决定。
                  </p>
                </details>
                <details>
                  <summary>自动续期后，我的网站会自动更新吗？</summary>
                  <p>
                    需要你将新证书和配套私钥安装到服务器。首版提供自动签发、续期和通知，不会连接你的服务器自动部署。
                  </p>
                </details>
                <details>
                  <summary>可以不提供 DNS API 密钥吗？</summary>
                  <p>
                    可以。选择 CNAME
                    委托，添加一次解析即可自动签发和续期；也可以选择手动
                    TXT，在每次签发时自行添加记录。API 授权适合希望直接管理原
                    DNS 区域的用户。
                  </p>
                </details>
                <details>
                  <summary>通配符是否包含根域名？</summary>
                  <p>
                    *.example.com 保护一级子域名，不包含
                    example.com；需要将两个域名一起添加到证书申请中。
                  </p>
                </details>
              </div>
            </section>
            <section className="final-cta wrap">
              <Sparkles size={26} />
              <h2>你的下一个想法，值得安全启程。</h2>
              <p>从一个域名开始，让每一次连接都有信任。</p>
              <button className="button" onClick={() => navigate("apply")}>
                申请免费证书 <ArrowRight size={17} />
              </button>
            </section>
          </>
        )}
        {protectedView && !user && (
          <section className="wrap section sign-in-state">
            <ShieldCheck size={48} />
            <h1>{loaded ? "从验证邮箱开始" : "正在连接服务…"}</h1>
            <p>登录后管理你的 DNS 授权、申请与续期状态。</p>
            <button className="button" onClick={() => setAuth(true)}>
              邮箱登录 <ArrowRight size={17} />
            </button>
          </section>
        )}
        {protectedView && user && (
          <div className="console-layout wrap">
            <aside className="sidebar">
              <div className="eyebrow">MY WORKSPACE</div>
              <button
                className={view === "certificates" ? "selected" : ""}
                onClick={() => navigate("certificates")}
              >
                <LayoutDashboard size={18} /> 我的证书
              </button>
              <button
                className={view === "credentials" ? "selected" : ""}
                onClick={() => navigate("credentials")}
              >
                <KeyRound size={18} /> DNS 授权
              </button>
              <button
                className={view === "delegations" ? "selected" : ""}
                onClick={() => navigate("delegations")}
              >
                <Globe2 size={18} /> CNAME 委托
              </button>
              <button
                className={view === "apply" ? "selected" : ""}
                onClick={() => navigate("apply")}
              >
                <Plus size={18} /> 申请证书
              </button>
              <button onClick={() => navigate("guide")}>
                <CircleHelp size={18} /> 安装指南
              </button>
              {user.admin && (
                <button
                  className={view === "admin" ? "selected" : ""}
                  onClick={() => navigate("admin")}
                >
                  <TerminalSquare size={18} /> 运维管理
                </button>
              )}
              <div className="sidebar-tip">
                <ShieldCheck size={20} />
                <p>自动续期成功后，请记得下载安装新证书。</p>
              </div>
            </aside>
            <section className="console-content">
              {view === "certificates" && (
                <>
                  <div className="page-heading">
                    <div>
                      <div className="eyebrow">CERTIFICATES</div>
                      <h1>我的证书</h1>
                      <p>每一份信任，都清楚可见。</p>
                    </div>
                    <button
                      className="button"
                      onClick={() => navigate("apply")}
                    >
                      <Plus size={17} /> 申请证书
                    </button>
                  </div>
                  <div className="stats">
                    <div>
                      <span>有效证书</span>
                      <strong>
                        {
                          certificates.filter(
                            (c) =>
                              c.status !== "revoked" &&
                              c.versions.some(
                                (v) =>
                                  v.id === c.latestVersion &&
                                  !v.revoked &&
                                  v.notAfter * 1000 > Date.now(),
                              ),
                          ).length
                        }
                        <small> / 10</small>
                      </strong>
                    </div>
                    <div>
                      <span>已签发</span>
                      <strong>
                        {
                          certificates.filter((c) => c.status === "issued")
                            .length
                        }
                      </strong>
                    </div>
                    <div>
                      <span>自动续期</span>
                      <strong>
                        {
                          certificates.filter(
                            (c) => c.autoRenew && c.status !== "revoked",
                          ).length
                        }
                      </strong>
                    </div>
                  </div>
                  {certificates.length ? (
                    <div className="certificate-list">
                      {certificates.map((c) => (
                        <button
                          className="certificate-row"
                          key={c.id}
                          onClick={() => setSelected(c)}
                        >
                          <div className="cert-icon">
                            <ShieldCheck size={24} />
                          </div>
                          <div className="cert-row-main">
                            <h3>{c.name}</h3>
                            <p>{c.domains.join(" · ")}</p>
                            <span>
                              {c.versions[0]
                                ? `有效至 ${date(c.versions[0].notAfter)}`
                                : "提交申请后，签发任务将在后台执行"}
                            </span>
                          </div>
                          <Badge status={c.status} />
                          <ChevronRight size={18} />
                        </button>
                      ))}
                    </div>
                  ) : (
                    <Empty
                      icon={<ShieldCheck size={38} />}
                      title="给你的第一个域名加一份保护"
                      text="申请成功后，可以在这里查看证书、下载文件并管理续期。"
                      action={() => navigate("apply")}
                      label="申请免费证书"
                    />
                  )}
                  <JobList jobs={jobs} />
                </>
              )}
              {view === "credentials" && (
                <>
                  <div className="page-heading">
                    <div>
                      <div className="eyebrow">DNS CONNECTIONS</div>
                      <h1>DNS 授权</h1>
                      <p>连接域名，让验证与续期自动完成。</p>
                    </div>
                    <button
                      className="button"
                      onClick={() => setEditCredential("new")}
                    >
                      <Plus size={17} /> 添加授权
                    </button>
                  </div>
                  <div className="info-note">
                    <KeyRound size={19} />
                    <span>
                      请创建仅覆盖所需 DNS 区域的子账号或 API
                      Token，按指南授予查询、添加与删除记录权限。
                    </span>
                    <button
                      className="text-button"
                      onClick={() => navigate("guide")}
                    >
                      权限指南 <ArrowRight size={15} />
                    </button>
                  </div>
                  {credentials.length ? (
                    <div className="credential-grid">
                      {credentials.map((c) => (
                        <article className="panel credential-card" key={c.id}>
                          <div className="credential-top">
                            <div className="feature-icon">
                              <Globe2 size={22} />
                            </div>
                            <Badge
                              status={c.disabled ? "disabled" : c.status}
                            />
                          </div>
                          <h3>{c.name}</h3>
                          <p>{c.zone}</p>
                          <div className="subtle">
                            {providers[c.provider]} · 凭据已加密保存
                          </div>
                          {c.error && <p className="error-text">{c.error}</p>}
                          <div className="card-actions">
                            <button onClick={() => setEditCredential(c)}>
                              更新凭据
                            </button>
                            {!c.disabled && (
                              <>
                                <button
                                  disabled={busy}
                                  onClick={() =>
                                    act(async () => {
                                      await api(
                                        `/api/dns-credentials/${c.id}/test`,
                                        "POST",
                                        {},
                                        crypto.randomUUID(),
                                      );
                                      await refresh();
                                      setNotice(
                                        "验证任务已提交，将写入并清理一条测试 TXT 记录。",
                                      );
                                    })
                                  }
                                >
                                  测试授权
                                </button>
                                <button
                                  disabled={busy}
                                  className="danger-text"
                                  onClick={() => {
                                    if (
                                      window.confirm(
                                        "停用后，使用此授权的证书将无法继续签发或续期。确定停用？",
                                      )
                                    )
                                      act(async () => {
                                        await api(
                                          `/api/dns-credentials/${c.id}`,
                                          "DELETE",
                                          {},
                                        );
                                        await refresh();
                                      });
                                  }}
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
                    <Empty
                      icon={<KeyRound size={38} />}
                      title="先连接你的 DNS 平台"
                      text="支持腾讯云 DNSPod、阿里云 DNS 和 Cloudflare。"
                      action={() => setEditCredential("new")}
                      label="添加 DNS 授权"
                    />
                  )}
                  <JobList jobs={jobs.filter((j) => j.kind === "validate")} />
                </>
              )}
              {view === "delegations" && (
                <>
                  <div className="page-heading">
                    <div>
                      <div className="eyebrow">CNAME DELEGATION</div>
                      <h1>CNAME 委托</h1>
                      <p>添加一次解析，由平台自动签发与续期。</p>
                    </div>
                  </div>
                  <DelegationManager
                    entries={delegations}
                    available={!!config?.cnameDelegationAvailable}
                    busy={busy}
                    report={report}
                    create={(domain) =>
                      act(async () => {
                        await api("/api/dns-delegations", "POST", { domain });
                        await refresh();
                        setNotice(
                          "请在 DNS 控制台添加生成的 CNAME，再测试委托。",
                        );
                      })
                    }
                    test={(id) =>
                      act(async () => {
                        await api(
                          `/api/dns-delegations/${id}/test`,
                          "POST",
                          {},
                          crypto.randomUUID(),
                        );
                        await refresh();
                        setNotice("CNAME 与 TXT 校验任务已提交。");
                      })
                    }
                    revoke={(id) =>
                      act(async () => {
                        if (
                          !window.confirm(
                            "撤销后，使用此委托的证书将停止自动续期。确认撤销？",
                          )
                        )
                          return;
                        await api(`/api/dns-delegations/${id}`, "DELETE", {});
                        await refresh();
                        setNotice(
                          "委托已撤销，请在 DNS 控制台移除对应 CNAME。",
                        );
                      })
                    }
                  />
                  <JobList
                    jobs={jobs.filter((j) => j.kind === "validate_delegation")}
                  />
                </>
              )}
              {view === "apply" && (
                <>
                  <div className="page-heading">
                    <div>
                      <div className="eyebrow">A NEW CERTIFICATE</div>
                      <h1>申请免费证书</h1>
                      <p>选择 CNAME 委托、API 授权，或手动 TXT 验证。</p>
                    </div>
                  </div>
                  <CertificateForm
                    initialDomain={domain}
                    initialMethod={entryMethod}
                    cnameAvailable={!!config?.cnameDelegationAvailable}
                    credentials={activeCredentials}
                    busy={busy}
                    submit={(input, requestKey) =>
                      act(async () => {
                        const result = await api<{ id: string; jobId: string }>(
                          "/api/certificates",
                          "POST",
                          input,
                          requestKey,
                        );
                        setDomain("");
                        await refresh();
                        navigate("certificates");
                        if (input.validationMethod !== "dns_api") {
                          setSelected(
                            await api<Certificate>(
                              `/api/certificates/${result.id}`,
                            ),
                          );
                          setNotice(
                            input.validationMethod === "cname"
                              ? "请添加详情中的 CNAME，完成后即可自动签发与续期。"
                              : "申请已提交，正在生成需要手动添加的 TXT 记录。",
                          );
                        } else
                          setNotice("申请已提交，后台将验证域名并签发证书。");
                      })
                    }
                  />
                </>
              )}
              {view === "admin" && user.admin && overview && (
                <>
                  <div className="page-heading">
                    <div>
                      <div className="eyebrow">OPERATIONS</div>
                      <h1>运维管理</h1>
                      <p>
                        当前环境：
                        {config?.environment === "production" ? "生产" : "测试"}
                      </p>
                    </div>
                  </div>
                  <div className="stats">
                    {[
                      ["用户", overview.users],
                      ["证书", overview.certificates],
                      ["排队任务", overview.queuedJobs],
                      ["运行任务", overview.runningJobs],
                      ["失败任务", overview.failedJobs],
                      ["待清理 DNS", overview.pendingDNSCleanup],
                      ["邮件失败", overview.failedMail],
                    ].map(([label, value]) => (
                      <div key={String(label)}>
                        <span>{label}</span>
                        <strong>{value}</strong>
                      </div>
                    ))}
                  </div>
                  <h2>账户</h2>
                  <div className="panel">
                    {overview.accounts.map((u) => (
                      <div className="admin-row" key={u.id}>
                        <span>{u.email}</span>
                        <Badge status={u.disabled ? "disabled" : "verified"} />
                        <button
                          className="text-button"
                          disabled={busy || u.id === user.id}
                          onClick={() =>
                            act(async () => {
                              await api(`/api/admin/users/${u.id}`, "POST", {
                                disabled: !u.disabled,
                              });
                              setOverview(
                                await api<Overview>("/api/admin/overview"),
                              );
                            })
                          }
                        >
                          {u.disabled ? "恢复账户" : "停用账户"}
                        </button>
                      </div>
                    ))}
                  </div>
                  <h2>失败任务</h2>
                  {overview.failedTasks.length ? (
                    <div className="panel job-list">
                      {overview.failedTasks.map((job) => (
                        <div key={job.id}>
                          <div>
                            <strong>{job.id}</strong>
                            <p className="error-text">{job.error}</p>
                            <span>
                              {job.kind} · {date(job.createdAt)}
                            </span>
                          </div>
                          <button
                            className="text-button"
                            disabled={busy}
                            onClick={() =>
                              act(async () => {
                                await api(
                                  `/api/admin/jobs/${job.id}/retry`,
                                  "POST",
                                  {},
                                );
                                setOverview(
                                  await api<Overview>("/api/admin/overview"),
                                );
                                setNotice("任务已重新排队。");
                              })
                            }
                          >
                            重试任务
                          </button>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="subtle">暂无失败任务。</p>
                  )}
                  <h2>最近审计记录</h2>
                  <div className="panel audit-list">
                    {overview.audit.map((item, i) => (
                      <div key={i}>
                        <span>{date(item.at)}</span>
                        <b>{item.action}</b>
                        <code>{item.target}</code>
                      </div>
                    ))}
                  </div>
                </>
              )}
            </section>
          </div>
        )}
        {view === "guide" && <Guide />}
        {(view === "privacy" || view === "terms") && (
          <section className="legal wrap section">
            <div className="eyebrow">CLOUDFN FREESSL</div>
            <h1>{view === "privacy" ? "隐私说明" : "服务条款"}</h1>
            {config?.operatorName && <p>服务提供者：{config.operatorName}</p>}
            {view === "privacy" ? (
              <>
                <h2>处理哪些信息</h2>
                <p>
                  本站处理登录邮箱、登录会话、DNS
                  授权、申请域名、证书及其私钥、任务状态、下载与管理操作审计。登录验证码只保存带密钥的摘要，DNS
                  凭据和私钥加密保存。
                </p>
                <h2>信息用于什么</h2>
                <p>
                  邮箱用于登录验证、证书通知和服务联系；DNS
                  授权用于验证域名控制权以及签发、续期和清理记录。签发过程中域名及
                  CSR 会交给 Let’s
                  Encrypt。公开可信证书中的域名会出现在公开证书透明度日志中。
                </p>
                <h2>托管与下载</h2>
                <p>
                  本站托管并可解密 DNS 凭据、证书私钥及 ACME
                  账户密钥，以提供自动签发和证书下载。请仅提供限定区域的最小权限凭据。你可以在
                  DNS 平台撤销授权，并在本站停用对应凭据。使用 CNAME
                  委托时无需提供用户 DNS
                  密钥，平台保存域名、专属委托目标和验证状态；可移除 CNAME
                  并在本站撤销委托。
                </p>
                <h2>数据与账户</h2>
                <p>
                  证书历史和审计记录用于追踪签发与下载。停用账户会撤销会话并停止后台签发任务，已有证书和记录不会自动删除。如需处理个人资料，请通过下方邮箱联系服务维护者。
                </p>
              </>
            ) : (
              <>
                <h2>服务范围</h2>
                <p>
                  本站提供免费 DV 证书申请、自动续期、文件下载和邮件通知。证书由
                  Let’s Encrypt 按其规则验证及签发。申请即表示接受该 CA 当前的{" "}
                  <a
                    href="https://letsencrypt.org/repository/"
                    target="_blank"
                    rel="noreferrer"
                  >
                    订户协议和政策
                  </a>
                  ，并授权本站代为操作必要的 ACME 账户及 DNS 验证。
                </p>
                <h2>CNAME 委托授权</h2>
                <p>
                  添加平台指定的 CNAME
                  并提交验证，表示授权平台通过该记录为对应域名签发与自动续期证书。平台只在自己的验证区维护临时
                  TXT。移除 CNAME
                  生效后或在平台撤销委托，可停止后续签发；已签发证书不会因此自动失效，如需使其失效请另行吊销。平台不要求提交用户
                  DNS API 密钥。
                </p>
                <h2>申请与安装责任</h2>
                <p>
                  你应拥有所申请域名的合法控制权，不得使用他人凭据或利用服务冒充他人。证书签发与续期成功后，需要你将新证书和配套私钥安装到自己的服务器，并确认配置正确。本站首版不自动部署证书。
                </p>
                <h2>有效期与可用性</h2>
                <p>
                  证书有效期、签发限制和验证要求由 CA 决定。DNS 权限失效、网络或
                  CA
                  故障都可能导致签发与续期失败，请关注通知和任务状态。公开试用有账户与申请配额。
                </p>
              </>
            )}
            <p className="info-note">
              联系邮箱：
              {config?.contact ? (
                <a href={`mailto:${config.contact}`}>{config.contact}</a>
              ) : (
                "请稍后重试获取服务联系信息"
              )}
            </p>
            {user && (
              <button
                className="text-button danger-text"
                onClick={() => {
                  if (
                    window.confirm(
                      "停用后将退出登录并停止签发任务，历史记录会保留。确定停用账户？",
                    )
                  )
                    act(async () => {
                      await api("/api/auth/disable", "POST", {});
                      setUser(null);
                      setView("home");
                      setNotice("账户已停用。");
                    });
                }}
              >
                停用我的账户
              </button>
            )}
          </section>
        )}
      </main>
      <footer className="site-footer">
        <div className="wrap">
          <div className="footer-top">
            <button className="brand" onClick={() => navigate("home")}>
              <img src="/brand/cloudfn-mark.svg" alt="" />
              <span>
                CloudFn <b>FreeSSL</b>
              </span>
            </button>
            <p>让连接更安全，让创造更轻松。</p>
            <div>
              <button onClick={() => navigate("guide")}>使用指南</button>
              <button onClick={() => navigate("privacy")}>隐私说明</button>
              <button onClick={() => navigate("terms")}>服务条款</button>
              <a href="https://www.cloudfn.cn" target="_blank" rel="noreferrer">
                CloudFn <ExternalLink size={13} />
              </a>
            </div>
          </div>
          <div className="footer-bottom">
            <span>© {new Date().getFullYear()} CloudFn</span>
            <a
              href="https://beian.miit.gov.cn/"
              target="_blank"
              rel="noreferrer"
            >
              粤ICP备2026157753号-2
            </a>
            <span>Built for a safer web.</span>
          </div>
        </div>
      </footer>
      {auth && (
        <Modal
          title={user ? "重新验证邮箱" : "登录 CloudFn FreeSSL"}
          close={() => setAuth(false)}
        >
          <p className="subtle">使用邮箱验证码登录，首次验证将创建账户。</p>
          <form onSubmit={sendCode}>
            <label>
              邮箱地址
              <input
                required
                type="email"
                autoComplete="email"
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value);
                  setChallenge("");
                }}
                disabled={!!user}
              />
            </label>
            <button
              className="button secondary full"
              disabled={busy || clock < resendAt}
              type="submit"
            >
              <Mail size={16} />
              {clock < resendAt
                ? `${Math.ceil((resendAt - clock) / 1000)} 秒后可重发`
                : challenge
                  ? "重新发送验证码"
                  : "发送验证码"}
            </button>
          </form>
          {challenge && (
            <form onSubmit={login}>
              <label>
                8 位验证码
                <input
                  required
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  pattern="[0-9]{8}"
                  maxLength={8}
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                />
              </label>
              <button className="button full" type="submit" disabled={busy}>
                验证并登录 <Busy active={busy} />
              </button>
            </form>
          )}
          <p className="fine-print">
            继续即表示同意{" "}
            <button
              onClick={() => {
                setAuth(false);
                navigate("terms");
              }}
            >
              服务条款
            </button>{" "}
            和{" "}
            <button
              onClick={() => {
                setAuth(false);
                navigate("privacy");
              }}
            >
              隐私说明
            </button>
            。
          </p>
        </Modal>
      )}
      {editCredential && (
        <CredentialForm
          existing={editCredential === "new" ? null : editCredential}
          busy={busy}
          close={() => setEditCredential(null)}
          submit={(input) =>
            act(async () => {
              const existing = editCredential === "new" ? null : editCredential;
              await api(
                existing
                  ? `/api/dns-credentials/${existing.id}`
                  : "/api/dns-credentials",
                existing ? "PUT" : "POST",
                input,
              );
              setEditCredential(null);
              await refresh();
              setNotice("授权已加密保存，可点击测试授权检查 DNS 写入权限。");
            })
          }
        />
      )}
      {selected && (
        <Modal title={selected.name} close={() => setSelected(null)}>
          <div className="detail-heading">
            <Badge status={selected.status} />
            <span>
              {selected.keyType === "ec256" ? "ECDSA P-256" : "RSA 2048"}
            </span>
          </div>
          <div className="domain-chips">
            {selected.domains.map((d) => (
              <code key={d}>{d}</code>
            ))}
          </div>
          {selected.error && (
            <div className="info-note error-text">{selected.error}</div>
          )}
          {selected.validationMethod === "cname" && (
            <section className="manual-dns-panel" aria-label="CNAME 委托验证">
              <h3>CNAME 委托验证</h3>
              <CNAMERecords entries={selected.delegations} report={report} />
              {selected.status === "waiting_dns" && (
                <button
                  className="button full"
                  disabled={busy}
                  onClick={() =>
                    act(async () => {
                      await api(
                        `/api/certificates/${selected.id}/cname-delegations/check`,
                        "POST",
                        {},
                      );
                      await refresh();
                      setNotice("已安排检查 CNAME 委托，解析生效后继续签发。");
                    })
                  }
                >
                  检查 CNAME 并继续签发 <Busy active={busy} />
                </button>
              )}
              <p className="field-help">
                请持续保留 CNAME 以支持自动续期。移除解析生效后或在“CNAME
                委托”页面撤销后，平台将停止使用该委托签发。续期后仍需下载安装新证书。
              </p>
            </section>
          )}
          {selected.validationMethod === "manual_dns" && (
            <ManualDNSPanel
              certificate={selected}
              busy={busy}
              report={report}
              check={() =>
                act(async () => {
                  await api(
                    `/api/certificates/${selected.id}/dns-challenges/check`,
                    "POST",
                    {},
                  );
                  await refresh();
                  setNotice("TXT 检查已提交，解析就绪后将继续签发。");
                })
              }
            />
          )}
          <dl className="detail-grid">
            <dt>证书有效期</dt>
            <dd>{latest ? date(latest.notAfter) : "等待签发"}</dd>
            <dt>
              {selected.validationMethod === "manual_dns"
                ? "建议重新申请"
                : "计划续期"}
            </dt>
            <dd>{date(selected.renewAt)}</dd>
            <dt>自动续期</dt>
            <dd>
              {selected.validationMethod === "manual_dns" ? (
                "手动 DNS 验证，到期前需重新添加 TXT"
              ) : (
                <label className="check-label">
                  <input
                    type="checkbox"
                    checked={selected.autoRenew}
                    disabled={busy || selected.status === "revoked"}
                    onChange={(e) => {
                      const autoRenew = e.target.checked;
                      setSelected({ ...selected, autoRenew });
                      act(async () => {
                        try {
                          await api(
                            `/api/certificates/${selected.id}`,
                            "PATCH",
                            {
                              autoRenew,
                            },
                          );
                        } finally {
                          await refresh();
                        }
                      });
                    }}
                  />{" "}
                  已{selected.autoRenew ? "开启" : "关闭"}
                </label>
              )}
            </dd>
          </dl>
          <div className="info-note">
            <TriangleAlert size={18} />
            <span>
              {selected.validationMethod === "manual_dns"
                ? "下载后请安装完整证书链和配套私钥。此证书需要手动续期，平台会发送临期提醒。"
                : "下载后请安装完整证书链和配套私钥。自动续期不会替换你服务器上的证书。"}
            </span>
          </div>
          <h3>证书版本</h3>
          {selected.versions.length ? (
            selected.versions.map((v) => (
              <div className="version" key={v.id}>
                <div>
                  <strong>
                    {v.id === selected.latestVersion ? "当前版本" : "历史版本"}{" "}
                    {v.revoked ? "· 已吊销" : ""}
                  </strong>
                  <span>
                    {date(v.createdAt)} · 有效至 {date(v.notAfter)}
                  </span>
                </div>
                {!v.revoked && (
                  <div className="download-buttons">
                    {[
                      "bundle.zip",
                      "cert.pem",
                      "chain.pem",
                      "fullchain.pem",
                      "privkey.pem",
                    ].map((file) => (
                      <button
                        key={file}
                        disabled={busy}
                        onClick={() => download(selected, v.id, file)}
                      >
                        <ArrowDownToLine size={13} />
                        {file === "bundle.zip" ? "下载 ZIP" : file}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            ))
          ) : (
            <p className="subtle">任务完成后将在这里显示可下载的证书文件。</p>
          )}
          <div className="card-actions">
            <button
              disabled={busy || selected.status === "revoked"}
              onClick={() => certificateAction(selected, "reissue")}
            >
              重新签发
            </button>
            {latest && selected.status !== "revoked" && (
              <button
                className="danger-text"
                disabled={busy}
                onClick={() => certificateAction(selected, "revoke")}
              >
                吊销所有版本
              </button>
            )}
          </div>
        </Modal>
      )}
    </>
  );
}
function Empty({
  icon,
  title,
  text,
  action,
  label,
}: {
  icon: React.ReactNode;
  title: string;
  text: string;
  action: () => void;
  label: string;
}) {
  return (
    <div className="empty-state">
      {icon}
      <h2>{title}</h2>
      <p>{text}</p>
      <button className="button secondary" onClick={action}>
        {label} <ArrowRight size={16} />
      </button>
    </div>
  );
}
function JobList({ jobs }: { jobs: Job[] }) {
  return (
    <section className="job-section">
      <h2>
        <Clock3 size={19} /> 最近任务
      </h2>
      {jobs.length ? (
        <div className="panel job-list">
          {jobs.slice(0, 12).map((j) => (
            <div key={j.id}>
              <div>
                <strong>
                  {{
                    issue: "证书签发",
                    renew: "自动续期",
                    reissue: "重新签发",
                    revoke: "证书吊销",
                    validate: "DNS 授权测试",
                    validate_delegation: "CNAME 委托测试",
                  }[j.kind] || j.kind}
                </strong>
                <span>
                  {j.stage} · {date(j.createdAt)}
                </span>
                {j.error && <p className="error-text">{j.error}</p>}
                {j.status === "queued" && j.error && (
                  <span>下次尝试：{date(j.nextAt)}</span>
                )}
              </div>
              <Badge status={j.status} />
            </div>
          ))}
        </div>
      ) : (
        <p className="subtle">暂无任务。</p>
      )}
    </section>
  );
}
type CredentialInput = {
  name: string;
  provider: string;
  zone: string;
  secrets: Record<string, string>;
};
function CredentialForm({
  existing,
  busy,
  close,
  submit,
}: {
  existing: Credential | null;
  busy: boolean;
  close: () => void;
  submit: (input: CredentialInput) => void;
}) {
  const [provider, setProvider] = useState(existing?.provider || "dnspod");
  const [name, setName] = useState(existing?.name || "");
  const [zone, setZone] = useState(existing?.zone || "");
  const [secrets, setSecrets] = useState<Record<string, string>>({});
  const fields =
    provider === "cloudflare"
      ? [["apiToken", "API Token"]]
      : provider === "alidns"
        ? [
            ["accessKeyId", "AccessKey ID"],
            ["accessKeySecret", "AccessKey Secret"],
          ]
        : [
            ["secretId", "SecretId"],
            ["secretKey", "SecretKey"],
          ];
  return (
    <Modal title={existing ? "更新 DNS 凭据" : "添加 DNS 授权"} close={close}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit({ name, provider, zone, secrets });
        }}
      >
        <label>
          授权名称
          <input
            required
            maxLength={80}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="如：个人网站域名"
          />
        </label>
        <label>
          DNS 平台
          <select
            value={provider}
            disabled={!!existing}
            onChange={(e) => {
              setProvider(e.target.value);
              setSecrets({});
            }}
          >
            {Object.entries(providers).map(([key, value]) => (
              <option key={key} value={key}>
                {value}
              </option>
            ))}
          </select>
        </label>
        <label>
          DNS 区域域名
          <input
            required
            value={zone}
            disabled={!!existing}
            onChange={(e) => setZone(e.target.value)}
            placeholder="example.com，不含 https:// 或 *."
          />
        </label>
        <div className="info-note">
          <KeyRound size={18} />
          <span>
            {provider === "cloudflare"
              ? "使用限定该 Zone 的 API Token，授予 Zone:Read 和 DNS:Edit。"
              : "使用限定该域名区域的子账号凭据，授予区域查询、记录查询、新增和删除权限。"}{" "}
            凭据只写入，不回显。
          </span>
        </div>
        {fields.map(([key, label]) => (
          <label key={key}>
            {label}
            <input
              required
              type="password"
              minLength={8}
              maxLength={4096}
              autoComplete="off"
              value={secrets[key] || ""}
              onChange={(e) =>
                setSecrets({ ...secrets, [key]: e.target.value })
              }
            />
          </label>
        ))}
        <button className="button full" type="submit" disabled={busy}>
          加密保存授权 <Busy active={busy} />
        </button>
      </form>
    </Modal>
  );
}
function CNAMERecords({
  entries,
  report,
}: {
  entries: DNSDelegation[];
  report: (error: unknown) => void;
}) {
  const [copied, setCopied] = useState("");
  async function copy(value: string, label: string) {
    try {
      await navigator.clipboard.writeText(value.replace(/\.$/, ""));
      setCopied(label);
    } catch {
      report(new Error("复制失败，请手动选择并复制记录内容。"));
    }
  }
  return (
    <div className="cname-records">
      <p>
        在 DNS 控制台添加以下
        CNAME。若控制台自动补全域名后缀，请填写对应的相对主机名。CNAME
        不能与同名 TXT 或其他记录共存；Cloudflare 请选择“仅 DNS”。
      </p>
      {entries.map((d, i) => (
        <article className="manual-txt-record cname-record" key={d.id}>
          <div className="credential-top">
            <strong>{d.domain}</strong>
            <Badge status={d.disabled ? "disabled" : d.status} />
          </div>
          <dl>
            <dt>记录类型</dt>
            <dd>CNAME</dd>
            <dt>记录名称</dt>
            <dd>
              <code>{d.name.replace(/\.$/, "")}</code>
              <button
                className="text-button"
                type="button"
                aria-label={`复制 CNAME 名称 ${i + 1}`}
                onClick={() => copy(d.name, `名称 ${i + 1}`)}
              >
                复制
              </button>
            </dd>
            <dt>记录目标</dt>
            <dd>
              <code>{d.target.replace(/\.$/, "")}</code>
              <button
                className="text-button"
                type="button"
                aria-label={`复制 CNAME 目标 ${i + 1}`}
                onClick={() => copy(d.target, `目标 ${i + 1}`)}
              >
                复制
              </button>
            </dd>
          </dl>
          {d.error && <p className="error-text">{d.error}</p>}
        </article>
      ))}
      {copied && (
        <p className="field-help" role="status">
          已复制{copied}
        </p>
      )}
    </div>
  );
}
function DelegationManager({
  entries,
  available,
  busy,
  report,
  create,
  test,
  revoke,
}: {
  entries: DNSDelegation[];
  available: boolean;
  busy: boolean;
  report: (error: unknown) => void;
  create: (domain: string) => Promise<void>;
  test: (id: string) => Promise<void>;
  revoke: (id: string) => Promise<void>;
}) {
  const [domain, setDomain] = useState("");
  return (
    <>
      <div className="info-note">
        委托仅允许平台完成证书 DNS 验证。请持续保留
        CNAME；平台会按证书实际有效期自动安排续期，完成后仍需你下载安装。
      </div>
      {available ? (
        <form
          className="panel"
          onSubmit={(e) => {
            e.preventDefault();
            void create(domain);
          }}
        >
          <label>
            委托域名
            <input
              required
              value={domain}
              onChange={(e) => setDomain(e.target.value)}
              placeholder="example.com 或 *.example.com"
            />
          </label>
          <button className="button" disabled={busy} type="submit">
            生成 CNAME 委托
          </button>
        </form>
      ) : (
        <p className="subtle">平台验证区尚未配置，CNAME 委托暂未开放。</p>
      )}
      {entries.map((d) => (
        <section className="panel" key={d.id}>
          <CNAMERecords entries={[d]} report={report} />
          {!d.disabled && (
            <div className="card-actions">
              <button
                disabled={busy || !available}
                onClick={() => void test(d.id)}
              >
                测试委托
              </button>
              <button
                className="danger-text"
                disabled={busy}
                onClick={() => void revoke(d.id)}
              >
                撤销委托
              </button>
            </div>
          )}
        </section>
      ))}
    </>
  );
}
function ManualDNSPanel({
  certificate,
  busy,
  check,
  report,
}: {
  certificate: Certificate;
  busy: boolean;
  check: () => Promise<void>;
  report: (error: unknown) => void;
}) {
  const [data, setData] = useState<ManualDNS | null>(null);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState("");
  useEffect(() => {
    let active = true;
    setData(null);
    async function load() {
      try {
        const result = await api<ManualDNS>(
          `/api/certificates/${certificate.id}/dns-challenges`,
        );
        if (active) {
          setData(result);
          setError("");
        }
      } catch (e) {
        if (active)
          setError(e instanceof Error ? e.message : "无法读取 TXT 记录");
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
  }, [certificate.id]);
  async function copy(value: string, label: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(label);
    } catch {
      report(new Error("复制失败，请手动选择并复制记录内容。"));
    }
  }
  const completed = data?.status === "succeeded";
  const expired = !!data?.expiresAt && data.expiresAt * 1000 <= Date.now();
  return (
    <section className="manual-dns-panel" aria-label="手动 DNS 验证">
      <h3>手动 DNS 验证</h3>
      {error && (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
      {!data?.records.length ? (
        <p className="subtle">
          正在生成 TXT 验证记录，请稍候。刷新页面后也可以继续。
        </p>
      ) : (
        <>
          <p>
            {completed
              ? "签发已完成，可删除下列本次添加的 TXT，请保留其他记录。"
              : "请在域名的 DNS 控制台添加下列全部 TXT 记录。相同名称的多个值需要同时保留，每个值添加为一条记录。"}
          </p>
          <p className="field-help">
            以下是完整记录名称；若 DNS
            控制台自动添加域名后缀，请填写对应的相对主机名。TTL 使用默认值即可。
          </p>
          {data.records.map((record, index) => (
            <article
              className="manual-txt-record"
              key={`${record.name}:${record.value}`}
            >
              <strong>
                {record.domain} · {record.purpose}
              </strong>
              <dl>
                <dt>记录类型</dt>
                <dd>TXT</dd>
                <dt>记录名称</dt>
                <dd>
                  <code>{record.name.replace(/\.$/, "")}</code>
                  <button
                    type="button"
                    className="text-button"
                    aria-label={`复制记录名称 ${index + 1}`}
                    onClick={() =>
                      copy(record.name.replace(/\.$/, ""), `名称 ${index + 1}`)
                    }
                  >
                    复制
                  </button>
                </dd>
                <dt>记录值</dt>
                <dd>
                  <code>{record.value}</code>
                  <button
                    type="button"
                    className="text-button"
                    aria-label={`复制记录值 ${index + 1}`}
                    onClick={() => copy(record.value, `记录值 ${index + 1}`)}
                  >
                    复制
                  </button>
                </dd>
              </dl>
            </article>
          ))}
          {copied && (
            <p className="fine-print" role="status">
              已复制{copied}
            </p>
          )}
          {!completed && (
            <>
              <p className="fine-print">
                本次验证有效至 {date(data.expiresAt)}
                。解析传播可能需要几分钟；记录尚未生效时可以稍后再次检查。
              </p>
              {expired ? (
                <p className="error-text">
                  本次验证已过期，请点击“重新签发”获取新的记录。
                </p>
              ) : (
                <button
                  className="button full"
                  disabled={busy || data.status !== "waiting_dns"}
                  onClick={async () => {
                    await check();
                    setData((old) =>
                      old ? { ...old, status: "queued" } : old,
                    );
                  }}
                >
                  检查 TXT 并继续签发{" "}
                  <Busy
                    active={
                      busy ||
                      data.status === "running" ||
                      data.status === "queued"
                    }
                  />
                </button>
              )}
            </>
          )}
        </>
      )}
    </section>
  );
}

function CertificateForm({
  initialDomain,
  initialMethod,
  cnameAvailable,
  credentials,
  busy,
  submit,
}: {
  initialDomain: string;
  initialMethod?: "dns_api" | "manual_dns" | "cname";
  cnameAvailable: boolean;
  credentials: Credential[];
  busy: boolean;
  submit: (
    input: {
      validationMethod: "dns_api" | "manual_dns" | "cname";
      name: string;
      keyType: string;
      autoRenew: boolean;
      bindings: Binding[];
    },
    requestKey: string,
  ) => void;
}) {
  const [name, setName] = useState("");
  const [validationMethod, setValidationMethod] = useState<
    "dns_api" | "manual_dns" | "cname"
  >(
    initialMethod ||
      (credentials.length
        ? "dns_api"
        : cnameAvailable
          ? "cname"
          : "manual_dns"),
  );
  const [text, setText] = useState(initialDomain);
  const [keyType, setKeyType] = useState("rsa2048");
  const [autoRenew, setAutoRenew] = useState(true);
  const [accepted, setAccepted] = useState(false);
  const [choices, setChoices] = useState<Record<string, string>>({});
  const request = React.useRef<{ payload: string; key: string } | null>(null);
  const domains = [
    ...new Set(
      text
        .split(/[\s,，]+/)
        .map((d) => d.trim())
        .filter(Boolean),
    ),
  ];
  const matches = (d: string) =>
    credentials
      .filter((c) => {
        try {
          const input = d.toLowerCase().replace(/^\*\./, "").replace(/\.$/, "");
          const base = new URL(`https://${input}`).hostname;
          return base === c.zone || base.endsWith("." + c.zone);
        } catch {
          return false;
        }
      })
      .sort((a, b) => b.zone.length - a.zone.length);
  const selected = (d: string) => choices[d] || matches(d)[0]?.id || "";
  return (
    <form
      className="panel application-form"
      onSubmit={(e) => {
        e.preventDefault();
        const input = {
          validationMethod,
          name,
          keyType,
          autoRenew: validationMethod !== "manual_dns" && autoRenew,
          bindings: domains.map((domain) => ({
            domain,
            credentialId:
              validationMethod !== "dns_api" ? "" : selected(domain),
          })),
        };
        const payload = JSON.stringify(input);
        if (request.current?.payload !== payload)
          request.current = { payload, key: crypto.randomUUID() };
        submit(input, request.current.key);
      }}
    >
      <div className="form-step">
        <span>01</span>
        <div>
          <h2>填写证书信息</h2>
          <p>每张证书最多包含 10 个域名。</p>
        </div>
      </div>
      <label>
        证书名称
        <input
          required
          maxLength={80}
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="如：我的网站"
        />
      </label>
      <label>
        需要保护的域名
        <textarea
          required
          rows={4}
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={"example.com\n*.example.com"}
        />
      </label>
      <p className="field-help">
        每行一个域名。通配符不包含根域名，需要保护根域名时请一并添加。 已有
        *.example.com 时，无需再添加 www.example.com 等一级子域名。
      </p>
      <div className="form-step">
        <span>02</span>
        <div>
          <h2>选择 DNS 验证方式</h2>
          <p>CNAME 委托无需提供密钥，添加一次解析即可自动续期。</p>
        </div>
      </div>
      <label>
        验证方式
        <select
          value={validationMethod}
          onChange={(e) =>
            setValidationMethod(
              e.target.value as "dns_api" | "manual_dns" | "cname",
            )
          }
        >
          <option value="cname" disabled={!cnameAvailable}>
            CNAME 委托 · 免密钥自动续期{!cnameAvailable ? "（暂未开放）" : ""}
          </option>
          <option value="dns_api">自动 DNS 授权 · 支持自动续期</option>
          <option value="manual_dns">手动 DNS 验证 · 自行添加 TXT</option>
        </select>
      </label>
      {validationMethod === "cname" ? (
        <div className="info-note">
          提交后为每个域名生成专属 CNAME。你在 DNS
          控制台添加一次并保持解析，平台即获得持续签发和自动续期的授权；移除
          CNAME 或在平台撤销可停止后续签发。签发与续期后需自行下载安装。
        </div>
      ) : validationMethod === "manual_dns" ? (
        <div className="info-note">
          无需 DNS API 密钥。提交后将显示 TXT 记录，添加解析后点击“检查 TXT
          并继续签发”。到期前需要重新申请并添加新的 TXT，平台会发送临期提醒。
        </div>
      ) : (
        domains.map((d) => (
          <label className="binding-row" key={d}>
            <code>{d}</code>
            <select
              required
              value={selected(d)}
              onChange={(e) => setChoices({ ...choices, [d]: e.target.value })}
            >
              <option value="">请选择覆盖此域名的授权</option>
              {matches(d).map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name} · {providers[c.provider]}
                </option>
              ))}
            </select>
          </label>
        ))
      )}
      {validationMethod === "dns_api" && domains.length === 0 && (
        <p className="subtle">填写域名后，在这里选择 DNS 授权。</p>
      )}
      <div className="form-step">
        <span>03</span>
        <div>
          <h2>签发选项</h2>
          <p>平台托管私钥，并生成可下载的证书文件。</p>
        </div>
      </div>
      <label>
        密钥类型
        <select value={keyType} onChange={(e) => setKeyType(e.target.value)}>
          <option value="rsa2048">RSA 2048 · 兼容性优先</option>
          <option value="ec256">ECDSA P-256 · 更小的密钥</option>
        </select>
      </label>
      {validationMethod !== "manual_dns" && (
        <label className="check-label">
          <input
            type="checkbox"
            checked={autoRenew}
            onChange={(e) => setAutoRenew(e.target.checked)}
          />{" "}
          开启自动续期与邮件通知
        </label>
      )}
      <label className="check-label">
        <input
          required
          type="checkbox"
          checked={accepted}
          onChange={(e) => setAccepted(e.target.checked)}
        />{" "}
        我拥有这些域名的控制权，同意服务条款、CA
        订户协议及私钥托管；续期后会自行下载安装。
      </label>
      <button
        className="button full"
        type="submit"
        disabled={
          busy ||
          (validationMethod === "cname" && !cnameAvailable) ||
          domains.length === 0 ||
          domains.length > 10 ||
          (validationMethod === "dns_api" && domains.some((d) => !selected(d)))
        }
      >
        {validationMethod === "cname"
          ? "获取 CNAME 委托记录"
          : validationMethod === "manual_dns"
            ? "获取 TXT 验证记录"
            : "提交并自动签发"}{" "}
        <Busy active={busy} />
      </button>
      <p className="fine-print">
        每天最多 3 次新签或手动重签。签发结果以 CA 验证为准。
      </p>
    </form>
  );
}
function Guide() {
  return (
    <section className="guide wrap section">
      <div className="eyebrow">GET STARTED</div>
      <h1>让你的域名，安全连接。</h1>
      <p className="lead">从 DNS 授权，到证书安装，一步一步来。</p>
      <article className="panel">
        <h2>免密钥自动续期：CNAME 委托</h2>
        <p>
          申请时选择 CNAME 委托，将页面显示的完整记录名称和目标添加到 DNS
          控制台，类型为
          CNAME。根域名和对应通配符共用一条委托；其他子域名各有独立记录。支持添加
          CNAME 的 DNS 平台均可使用，无需提供用户 API 密钥。
        </p>
        <p>
          CNAME 不能与同名 TXT 或其他记录共存，Cloudflare 请选择“仅
          DNS”。确认解析后点击检查继续签发，并持续保留 CNAME
          供平台自动续期。移除 CNAME
          或在平台撤销委托后停止后续签发，已经下载的证书仍需按需吊销。续期完成后请下载并安装新证书与私钥。
        </p>
      </article>
      <article className="panel">
        <h2>1. 创建限定权限的 DNS 凭据</h2>
        <p>
          DNS
          服务商可能和域名注册商不同，请按实际解析平台选择。凭据必须能够访问域名的权威
          DNS 区域。
        </p>
        <h3>腾讯云 DNSPod</h3>
        <p>
          在腾讯云 CAM 创建子账号 API 密钥，限定所需域名资源，授予 DNSPod 的
          DescribeDomainList、DescribeDomain、DescribeRecordList、CreateRecord
          和 DeleteRecord 权限。填写 SecretId 和 SecretKey。
        </p>
        <h3>阿里云 DNS</h3>
        <p>
          使用 RAM 子用户 AccessKey，授予所需区域的
          DescribeDomains、DescribeDomainRecords、AddDomainRecord 和
          DeleteDomainRecord 权限；部分列表操作需要按厂商规则授权查询范围。
        </p>
        <h3>Cloudflare</h3>
        <p>
          创建 API Token，选择指定 Zone，授予 Zone → Zone → Read 和 Zone → DNS →
          Edit。不要使用 Global API Key。
        </p>
        <p>
          请在云平台核对当前权限粒度，以平台文档为准。保存授权后点击“测试授权”，平台会写入一条随机
          TXT 记录、等待传播并清理。
        </p>
      </article>
      <article className="panel">
        <h2>2. 提交域名并等待签发</h2>
        <p>
          输入名称、域名、密钥类型，为每个域名选择 DNS 授权。*.example.com
          不包含 example.com，也不包含 a.b.example.com。平台通过 DNS-01
          验证，无需开放用户服务器的 80 端口。
        </p>
        <p>
          DNS 传播可能需要数分钟。任务中可查看进度与错误。CAA 记录应允许
          letsencrypt.org；凭据失效或 DNS API
          限流时，按任务提示修复。验证记录只清理平台本次创建的值。
        </p>
      </article>
      <article className="panel">
        <h2>手动 DNS 验证</h2>
        <p>
          不提供 API 密钥时，在申请页选择“手动 DNS
          验证”，提交后打开证书详情，复制并添加全部 TXT 记录。
          相同记录名称的多个值需要同时保留。等待解析生效后点击“检查 TXT
          并继续签发”；未生效时可以稍后重试。 申请最长保留 24
          小时，过期后需重新签发并使用新记录。
        </p>
        <p>
          签发成功后可以删除详情页列出的本次
          TXT，请保留其他记录。手动验证的证书无法自动续期，
          到期前需重新申请、添加新的 TXT 并下载安装新证书。平台会发送临期提醒。
        </p>
      </article>
      <article className="panel">
        <h2>3. 下载并安装</h2>
        <p>
          下载前需要 10 分钟内验证过邮箱。ZIP 包包含
          cert.pem（站点证书）、chain.pem（中间证书链）、fullchain.pem（完整链）和
          privkey.pem（私钥）。
        </p>
        <h3>Nginx</h3>
        <pre>
          <code>
            {
              "ssl_certificate /etc/nginx/tls/fullchain.pem;\nssl_certificate_key /etc/nginx/tls/privkey.pem;\n# 检查配置通过后重载\nnginx -t && nginx -s reload"
            }
          </code>
        </pre>
        <h3>Apache</h3>
        <pre>
          <code>
            {
              "SSLCertificateFile /etc/apache2/tls/fullchain.pem\nSSLCertificateKeyFile /etc/apache2/tls/privkey.pem"
            }
          </code>
        </pre>
        <p>
          私钥文件仅授予服务所需读取权限。安装后在浏览器检查证书域名、有效期及完整链。
        </p>
      </article>
      <article className="panel">
        <h2>4. 自动续期与后续维护</h2>
        <p>
          开启自动续期后保持 DNS 授权有效。平台按 CA
          的建议窗口或证书实际生命周期安排续期，邮件通知成功或失败。续期生成新的证书及私钥，请将配套文件一同安装到服务器。
        </p>
        <p>
          停用 DNS
          授权会停止依赖它的签发和续期；已有证书不会因此自动吊销。如果怀疑私钥泄露，请在证书详情中吊销所有版本并重新申请。
        </p>
      </article>
    </section>
  );
}

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
