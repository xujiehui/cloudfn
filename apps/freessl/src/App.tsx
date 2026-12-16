import { FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { ArrowRight, LogOut, ShieldCheck, X } from "lucide-react";
import {
  api,
  APIError,
  Certificate,
  Config,
  Credential,
  DNSDelegation,
  Job,
  Overview,
  User,
} from "./api";
import { Footer, Header, MobileNavigation, Sidebar } from "./components/Layout";
import { Busy, Empty, Modal, Note } from "./components/UI";
import { CredentialForm, CredentialInput } from "./components/DNSForms";
import { href, navigate, useRoute } from "./hooks/useRoute";
import { HomePage, Method } from "./pages/HomePage";
import { Application, ApplyPage } from "./pages/ApplyPage";
import { CertificatesPage } from "./pages/CertificatesPage";
import { CertificateDetailPage } from "./pages/CertificateDetailPage";
import { CredentialsPage, DelegationsPage } from "./pages/DNSPages";
import { GuidePage } from "./pages/GuidePage";
import { LegalPage } from "./pages/LegalPage";
import { AdminPage } from "./pages/AdminPage";

type Confirmation = {
  title: string;
  text: string;
  label: string;
  work: () => Promise<void>;
};
export default function App() {
  const route = useRoute();
  const [config, setConfig] = useState<Config | null>(null);
  const [user, setUser] = useState<User | null>(null);
  const currentUser = useRef<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [dataReady, setDataReady] = useState(false);
  const [credentials, setCredentials] = useState<Credential[]>([]);
  const [certificates, setCertificates] = useState<Certificate[]>([]);
  const [delegations, setDelegations] = useState<DNSDelegation[]>([]);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [overview, setOverview] = useState<Overview | null>(null);
  const [notice, setNotice] = useState("");
  const [dataError, setDataError] = useState("");
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const [menu, setMenu] = useState(false);
  const [auth, setAuth] = useState(false);
  const [email, setEmail] = useState("");
  const [challenge, setChallenge] = useState("");
  const [code, setCode] = useState("");
  const [authError, setAuthError] = useState("");
  const [resendAt, setResendAt] = useState(0);
  const [clock, setClock] = useState(Date.now());
  const pending = useRef<{
    work: () => Promise<void>;
    owner: string | null;
  } | null>(null);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [editCredential, setEditCredential] = useState<
    Credential | "new" | null
  >(null);
  const [entryDomain, setEntryDomain] = useState("");
  const [entryMethod, setEntryMethod] = useState<Method>();
  const [entryKey, setEntryKey] = useState(0);
  const [refreshKey, setRefreshKey] = useState(0);
  const protectedView = [
    "certificates",
    "detail",
    "apply",
    "credentials",
    "delegations",
    "admin",
  ].includes(route.page);
  const report = useCallback((error: unknown) => {
    if (
      error instanceof APIError &&
      (error.status === 401 || error.code === "recent_login_required")
    ) {
      if (error.status === 401) {
        currentUser.current = null;
        setUser(null);
        setDataReady(false);
        setEditCredential(null);
      }
      setAuth(true);
    }
    setNotice(error instanceof Error ? error.message : "请求失败，请重试。");
  }, []);
  const refresh = useCallback(async () => {
    const owner = currentUser.current;
    if (!owner) return;
    try {
      const [cs, ds, cnames, js] = await Promise.all([
        api<Certificate[]>("/api/certificates"),
        api<Credential[]>("/api/dns-credentials"),
        api<DNSDelegation[]>("/api/dns-delegations"),
        api<Job[]>("/api/jobs"),
      ]);
      if (currentUser.current !== owner) return;
      setCertificates(cs);
      setCredentials(ds);
      setDelegations(cnames);
      setJobs(js);
      setDataReady(true);
      setDataError("");
    } catch (error) {
      if (currentUser.current === owner) {
        setDataError(
          error instanceof Error ? error.message : "无法读取账户数据。",
        );
        report(error);
      }
    }
  }, [report]);
  useEffect(() => {
    let active = true;
    Promise.all([
      api<Config>("/api/config").then((value) => {
        if (active) setConfig(value);
      }),
      api<User>("/api/auth/me")
        .then((value) => {
          if (active) {
            currentUser.current = value.id;
            setUser(value);
            setEmail(value.email);
          }
        })
        .catch((error) => {
          if (active && !(error instanceof APIError && error.status === 401))
            report(error);
        }),
    ])
      .catch((error) => {
        if (active) report(error);
      })
      .finally(() => {
        if (active) setLoaded(true);
      });
    return () => {
      active = false;
    };
  }, [report]);
  useEffect(() => {
    if (!user) return;
    void refresh();
    const timer = setInterval(() => {
      if (!document.hidden) void refresh();
    }, 5000);
    return () => clearInterval(timer);
  }, [user, refresh]);
  useEffect(() => {
    if (!auth) return;
    const timer = setInterval(() => setClock(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [auth]);
  useEffect(() => {
    setMenu(false);
  }, [route.page, route.id, route.tab]);
  useEffect(() => {
    if (loaded && protectedView && !user) setAuth(true);
  }, [loaded, protectedView, user]);
  useEffect(() => {
    if (route.page !== "admin" || !user?.admin) return;
    let active = true;
    api<Overview>("/api/admin/overview")
      .then((value) => {
        if (active) setOverview(value);
      })
      .catch(report);
    return () => {
      active = false;
    };
  }, [route.page, user, refreshKey, jobs, report]);
  async function run(
    work: () => Promise<void>,
    resume = true,
  ): Promise<boolean> {
    if (running.current) return false;
    running.current = true;
    setBusy(true);
    try {
      await work();
      setRefreshKey((key) => key + 1);
      void refresh();
      return true;
    } catch (error) {
      if (
        resume &&
        error instanceof APIError &&
        (error.status === 401 || error.code === "recent_login_required")
      )
        pending.current = { work, owner: currentUser.current };
      report(error);
      return false;
    } finally {
      running.current = false;
      setBusy(false);
    }
  }
  function clearAccount() {
    currentUser.current = null;
    setUser(null);
    setCertificates([]);
    setCredentials([]);
    setDelegations([]);
    setJobs([]);
    setOverview(null);
    setEditCredential(null);
    setConfirmation(null);
    setAuth(false);
    setAuthError("");
    setChallenge("");
    setCode("");
    setResendAt(0);
    setDataReady(false);
    pending.current = null;
    setEntryDomain("");
    setEntryMethod(undefined);
    navigate("home");
  }
  function showAuth() {
    pending.current = null;
    setAuthError("");
    setAuth(true);
    setMenu(false);
  }
  async function sendCode(event: FormEvent) {
    event.preventDefault();
    setAuthError("");
    await run(async () => {
      const result = await api<{ challengeId: string }>(
        "/api/auth/code",
        "POST",
        { email },
      ).catch((error) => {
        setAuthError(
          error instanceof Error ? error.message : "发送失败，请重试。",
        );
        throw error;
      });
      setChallenge(result.challengeId);
      setResendAt(Date.now() + 60000);
      setClock(Date.now());
      setNotice("验证码已发送，请查看邮箱。");
    }, false);
  }
  async function login(event: FormEvent) {
    event.preventDefault();
    setAuthError("");
    let verified: User | null = null;
    const continuation = pending.current;
    const successful = await run(async () => {
      const value = await api<User>("/api/auth/verify", "POST", {
        challengeId: challenge,
        code,
      }).catch((error) => {
        setAuthError(
          error instanceof Error ? error.message : "验证失败，请重试。",
        );
        throw error;
      });
      verified = value;
      currentUser.current = value.id;
      setUser(value);
      setEmail(value.email);
      setAuth(false);
      setChallenge("");
      setCode("");
      setNotice("邮箱验证成功。");
    }, false);
    if (successful && verified) {
      pending.current = null;
      if (
        continuation &&
        (!continuation.owner || continuation.owner === (verified as User).id)
      )
        await run(continuation.work);
      else if (continuation) setNotice("已切换账户，原操作已取消。");
    }
  }
  function confirm(
    title: string,
    text: string,
    label: string,
    work: () => Promise<void>,
  ) {
    setConfirmation({ title, text, label, work });
  }
  function certificateAction(c: Certificate, action: "reissue" | "revoke") {
    const key = crypto.randomUUID();
    confirm(
      action === "revoke" ? "吊销所有证书版本" : "重新签发证书",
      action === "revoke"
        ? "吊销后，所有已签发版本将失效。服务器需要安装重新申请的证书，此操作无法撤销。"
        : `将为 ${c.domains.join("、")} 创建新的签发任务，并占用一次新签或手动重签额度。`,
      action === "revoke" ? "确认吊销所有版本" : "确认重新签发",
      async () => {
        await api(`/api/certificates/${c.id}/${action}`, "POST", {}, key);
        setNotice(
          action === "revoke" ? "吊销任务已提交。" : "重新签发任务已提交。",
        );
      },
    );
  }
  function download(c: Certificate, version: string, file: string) {
    void run(async () => {
      const response = await fetch(
        `/api/certificates/${c.id}/versions/${version}/download?file=${encodeURIComponent(file)}`,
        { credentials: "same-origin" },
      );
      if (!response.ok) {
        const data = await response.json().catch(() => {
          throw new APIError(
            "download_unavailable",
            "文件暂时无法下载，请稍后重试。",
            response.status,
          );
        });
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
  async function apply(input: Application, key: string) {
    return run(async () => {
      const result = await api<{ id: string; jobId: string }>(
        "/api/certificates",
        "POST",
        input,
        key,
      );
      setEntryDomain("");
      setEntryMethod(undefined);
      navigate(
        "detail",
        result.id,
        input.validationMethod === "dns_api" ? "tasks" : "dns",
      );
      setNotice(
        input.validationMethod === "dns_api"
          ? "申请已提交，后台将验证域名并签发。"
          : "申请已保存，请按 DNS 验证页面配置解析。",
      );
    });
  }
  async function saveCredential(input: CredentialInput) {
    await run(async () => {
      const existing = editCredential === "new" ? null : editCredential;
      await api(
        existing
          ? `/api/dns-credentials/${existing.id}`
          : "/api/dns-credentials",
        existing ? "PUT" : "POST",
        input,
      );
      setEditCredential(null);
      setNotice("授权已加密保存，可点击测试授权检查 DNS 写入权限。");
    });
  }
  const logout = () => {
    void run(async () => {
      await api("/api/auth/logout", "POST", {});
      clearAccount();
      setNotice("");
    }, false);
  };
  const closeAuth = () => {
    if (!busy) {
      setAuth(false);
      setChallenge("");
      setCode("");
      setAuthError("");
      pending.current = null;
    }
  };
  const disableAccount = () =>
    confirm(
      "停用我的账户",
      "停用后将退出登录并停止后台签发，历史证书和审计记录会保留。",
      "确认停用账户",
      async () => {
        await api("/api/auth/disable", "POST", {});
        clearAccount();
        setNotice("账户已停用。");
      },
    );
  const body = !loaded ? (
    <div className="cf-wrap cf-loading" role="status">
      正在连接服务…
    </div>
  ) : !config ? (
    <div className="cf-wrap cf-loading">
      <Note tone="error">无法读取站点配置，请刷新页面后重试。</Note>
    </div>
  ) : route.page === "home" ? (
    <HomePage
      cnameAvailable={config.cnameDelegationAvailable}
      apply={(domain, method) => {
        setEntryDomain(domain);
        setEntryMethod(method);
        setEntryKey((key) => key + 1);
        navigate("apply");
        if (!user) setAuth(true);
      }}
    />
  ) : protectedView ? (
    !user ? (
      <main id="main-content" className="cf-wrap cf-signin">
        <ShieldCheck size={38} />
        <h1>从验证邮箱开始</h1>
        <p>登录后继续申请，管理 DNS 授权与证书文件。</p>
        <button className="cf-action primary" onClick={showAuth}>
          邮箱登录
          <ArrowRight size={17} />
        </button>
      </main>
    ) : (
      <div className="cf-workspace">
        <Sidebar page={route.page} user={user} menu={menu} />
        <main className="cf-main" id="main-content">
          {!dataReady ? (
            <div className="cf-loading">
              {dataError ? (
                <>
                  <Note tone="error">{dataError}</Note>
                  <button
                    className="cf-action cf-spacing"
                    onClick={() => void refresh()}
                  >
                    重新读取
                  </button>
                </>
              ) : (
                <p role="status">正在读取账户数据…</p>
              )}
            </div>
          ) : (
            <>
              {route.page === "certificates" && (
                <CertificatesPage
                  certificates={certificates}
                  jobs={jobs}
                  config={config}
                  download={download}
                />
              )}
              {route.page === "apply" && (
                <ApplyPage
                  key={`${user.id}:${entryKey}`}
                  userId={user.id}
                  initialDomain={entryDomain}
                  initialMethod={entryMethod}
                  config={config}
                  credentials={credentials.filter((c) => !c.disabled)}
                  busy={busy}
                  submit={apply}
                />
              )}
              {route.page === "detail" && route.id && (
                <CertificateDetailPage
                  key={route.id}
                  id={route.id}
                  tab={route.tab}
                  refreshKey={refreshKey}
                  busy={busy}
                  report={report}
                  download={download}
                  action={certificateAction}
                  updateRenew={(c, value) => {
                    return run(async () => {
                      await api(`/api/certificates/${c.id}`, "PATCH", {
                        autoRenew: value,
                      });
                    });
                  }}
                  checkDNS={async (c) => {
                    await run(async () => {
                      await api(
                        `/api/certificates/${c.id}/${c.validationMethod === "cname" ? "cname-delegations" : "dns-challenges"}/check`,
                        "POST",
                        {},
                      );
                      setNotice("DNS 检查已提交，解析就绪后将继续签发。");
                    });
                  }}
                />
              )}
              {route.page === "credentials" && (
                <CredentialsPage
                  entries={credentials}
                  jobs={jobs}
                  busy={busy}
                  edit={setEditCredential}
                  test={(c) => {
                    const key = crypto.randomUUID();
                    void run(async () => {
                      await api(
                        `/api/dns-credentials/${c.id}/test`,
                        "POST",
                        {},
                        key,
                      );
                      setNotice("验证任务已提交，将写入并清理一条测试 TXT。");
                    });
                  }}
                  disable={(c) =>
                    confirm(
                      "停用 DNS 授权",
                      "停用后，依赖此授权的证书将无法继续签发或续期。已有证书不会自动吊销。",
                      "确认停用",
                      async () => {
                        await api(`/api/dns-credentials/${c.id}`, "DELETE", {});
                        setNotice("DNS 授权已停用。");
                      },
                    )
                  }
                />
              )}
              {route.page === "delegations" && (
                <DelegationsPage
                  entries={delegations}
                  jobs={jobs}
                  available={config.cnameDelegationAvailable}
                  busy={busy}
                  report={report}
                  create={async (domain) => {
                    await run(async () => {
                      await api("/api/dns-delegations", "POST", { domain });
                      setNotice(
                        "请在 DNS 控制台添加生成的 CNAME，再测试委托。",
                      );
                    });
                  }}
                  test={async (id) => {
                    const key = crypto.randomUUID();
                    await run(async () => {
                      await api(
                        `/api/dns-delegations/${id}/test`,
                        "POST",
                        {},
                        key,
                      );
                      setNotice("CNAME 与 TXT 检查任务已提交。");
                    });
                  }}
                  revoke={async (id) => {
                    confirm(
                      "撤销 CNAME 委托",
                      "撤销后，关联证书将停止自动续期。已有证书不会自动失效，请在 DNS 控制台移除对应 CNAME。",
                      "确认撤销",
                      async () => {
                        await api(`/api/dns-delegations/${id}`, "DELETE", {});
                        setNotice("委托已撤销，请移除对应 CNAME。");
                      },
                    );
                  }}
                />
              )}
              {route.page === "admin" && (
                <AdminPage
                  overview={overview}
                  config={config}
                  user={user}
                  busy={busy}
                  changeUser={(account) =>
                    confirm(
                      account.disabled ? "恢复账户" : "停用账户",
                      account.disabled
                        ? "恢复后，该用户可以重新登录使用服务。"
                        : "将撤销此用户的会话并停止签发任务，历史记录会保留。",
                      account.disabled ? "确认恢复" : "确认停用",
                      async () => {
                        await api(`/api/admin/users/${account.id}`, "POST", {
                          disabled: !account.disabled,
                        });
                      },
                    )
                  }
                  retry={(id) => {
                    void run(async () => {
                      await api(`/api/admin/jobs/${id}/retry`, "POST", {});
                      setNotice("任务已重新排队。");
                    });
                  }}
                />
              )}
            </>
          )}
        </main>
      </div>
    )
  ) : (
    <main id="main-content">
      {route.page === "guide" ? (
        <GuidePage />
      ) : route.page === "terms" || route.page === "privacy" ? (
        <LegalPage
          view={route.page}
          config={config}
          user={user}
          disable={disableAccount}
        />
      ) : (
        <div className="cf-wrap cf-loading">
          <Empty
            title="页面不存在"
            text="请检查链接，或返回我的证书。"
            label="我的证书"
            action={() => navigate("certificates")}
          />
        </div>
      )}
    </main>
  );
  return (
    <div className="freessl-app">
      <a
        href="#main-content"
        className="cf-skip-link"
        onClick={(e) => {
          e.preventDefault();
          const main = document.getElementById("main-content");
          main?.setAttribute("tabindex", "-1");
          main?.focus();
        }}
      >
        跳到主要内容
      </a>
      <Header
        page={route.page}
        user={user}
        menu={menu}
        toggleMenu={() => setMenu(!menu)}
        login={showAuth}
        logout={logout}
      />
      {menu && !(protectedView && user) && (
        <MobileNavigation
          user={user}
          login={showAuth}
          logout={logout}
          close={() => setMenu(false)}
        />
      )}
      {menu && protectedView && user && (
        <div className="cf-mobile-account">
          <span>{user.email}</span>
          <button className="cf-action" onClick={logout}>
            <LogOut size={16} />
            退出登录
          </button>
        </div>
      )}
      {notice && (
        <div className="cf-toast" role="status">
          <span>{notice}</span>
          <button
            className="cf-close"
            onClick={() => setNotice("")}
            aria-label="关闭提示"
          >
            <X size={18} />
          </button>
        </div>
      )}
      {config?.environment === "staging" && (
        <div className="cf-environment">
          当前为测试签发环境，证书不受浏览器信任。
        </div>
      )}
      {body}
      <Footer />
      {auth && (
        <Modal
          title={user ? "重新验证邮箱" : "登录 CloudFn FreeSSL"}
          close={closeAuth}
        >
          <p className="cf-muted">
            {pending.current
              ? "完成邮箱验证后，将继续刚才的操作。"
              : "使用邮箱验证码登录，首次验证将创建账户。"}
          </p>
          {authError && (
            <p className="error-text cf-spacing" role="alert">
              {authError}
            </p>
          )}
          <form onSubmit={sendCode}>
            <label className="cf-field">
              <span>邮箱地址</span>
              <input
                required
                type="email"
                autoComplete="email"
                value={email}
                readOnly={!!user || !!challenge}
                onChange={(e) => setEmail(e.target.value)}
              />
            </label>
            <button
              className="cf-action full cf-spacing"
              disabled={busy || resendAt > clock}
              type="submit"
            >
              {resendAt > clock
                ? `${Math.ceil((resendAt - clock) / 1000)} 秒后可重发`
                : challenge
                  ? "重新发送验证码"
                  : "发送验证码"}
            </button>
          </form>
          {challenge && (
            <form onSubmit={login}>
              <label className="cf-field">
                <span>8 位验证码</span>
                <input
                  required
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  pattern="[0-9]{8}"
                  maxLength={8}
                  value={code}
                  onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
                />
              </label>
              <button
                className="cf-action primary full cf-spacing"
                type="submit"
                disabled={busy || code.length !== 8}
              >
                验证并登录
                <Busy active={busy} />
              </button>
            </form>
          )}
          <p className="cf-help cf-spacing">
            登录表示同意
            <a href={href("terms")} onClick={closeAuth}>
              服务条款
            </a>
            和
            <a href={href("privacy")} onClick={closeAuth}>
              隐私说明
            </a>
            。
          </p>
        </Modal>
      )}
      {editCredential && (
        <CredentialForm
          existing={editCredential === "new" ? null : editCredential}
          busy={busy}
          close={() => {
            if (!busy) setEditCredential(null);
          }}
          submit={(input) => void saveCredential(input)}
        />
      )}
      {confirmation && (
        <Modal title={confirmation.title} close={() => setConfirmation(null)}>
          <p className="cf-muted">{confirmation.text}</p>
          <div className="cf-detail-actions">
            <button className="cf-action" onClick={() => setConfirmation(null)}>
              取消
            </button>
            <button
              className="cf-action primary"
              onClick={() => {
                const work = confirmation.work;
                setConfirmation(null);
                void run(work);
              }}
            >
              {confirmation.label}
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}
