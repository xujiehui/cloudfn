import { useEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, Check } from "lucide-react";
import { Binding, Config, Credential, providers } from "../api";
import { Breadcrumb } from "../components/Layout";
import { Busy, Note } from "../components/UI";
import { Method } from "./HomePage";

export type Application = {
  validationMethod: Method;
  name: string;
  keyType: string;
  autoRenew: boolean;
  bindings: Binding[];
};
type Draft = {
  name: string;
  text: string;
  method: Method;
  keyType: string;
  autoRenew: boolean;
  step: number;
  choices: Record<string, string>;
  request?: { payload: string; key: string };
};
function loadDraft(key: string): Partial<Draft> {
  try {
    const value = JSON.parse(sessionStorage.getItem(key) || "{}");
    if (!value || typeof value !== "object") return {};
    return value;
  } catch {
    return {};
  }
}
function normalize(text: string): string[] {
  return [
    ...new Set(
      text
        .split(/[\s,，]+/)
        .filter(Boolean)
        .map((input) => {
          const wildcard = input.startsWith("*.");
          const raw = input.replace(/^\*\./, "").replace(/\.$/, "");
          if (!raw || /[/:?#@\s*]/.test(raw))
            throw Error("请填写域名，不包含协议、端口或路径。");
          const domain = new URL(`https://${raw}`).hostname.toLowerCase();
          if (
            !domain.includes(".") ||
            domain.length > 253 ||
            /^\d+(\.\d+){3}$/.test(domain) ||
            domain
              .split(".")
              .some(
                (label) =>
                  !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label),
              )
          )
            throw Error("请填写有效的公开域名。");
          return (wildcard ? "*." : "") + domain;
        }),
    ),
  ];
}
export function ApplyPage({
  userId,
  initialDomain,
  initialMethod,
  config,
  credentials,
  busy,
  submit,
}: {
  userId: string;
  initialDomain: string;
  initialMethod?: Method;
  config: Config;
  credentials: Credential[];
  busy: boolean;
  submit: (input: Application, key: string) => Promise<boolean>;
}) {
  const storageKey = `freessl-application:${userId}`;
  const [saved] = useState(() => loadDraft(storageKey));
  const [name, setName] = useState(
    typeof saved.name === "string" ? saved.name : "",
  );
  const [text, setText] = useState(
    initialDomain || (typeof saved.text === "string" ? saved.text : ""),
  );
  const preferred = initialMethod || saved.method || "cname";
  const [method, setMethod] = useState<Method>(
    preferred === "cname" && !config.cnameDelegationAvailable
      ? "manual_dns"
      : ["cname", "manual_dns", "dns_api"].includes(preferred)
        ? preferred
        : "cname",
  );
  const [keyType, setKeyType] = useState(
    saved.keyType === "ec256" ? "ec256" : "rsa2048",
  );
  const [autoRenew, setAutoRenew] = useState(saved.autoRenew !== false);
  const [step, setStep] = useState(
    initialDomain ? 1 : [1, 2, 3].includes(saved.step || 0) ? saved.step! : 1,
  );
  const [choices, setChoices] = useState<Record<string, string>>(
    saved.choices && typeof saved.choices === "object" ? saved.choices : {},
  );
  const [accepted, setAccepted] = useState(false);
  const [error, setError] = useState("");
  const request = useRef<Draft["request"]>(
    saved.request &&
      typeof saved.request.key === "string" &&
      typeof saved.request.payload === "string"
      ? saved.request
      : undefined,
  );
  const draftRef = useRef<Draft | undefined>(undefined);
  const maxDomains = config.maxDomains;
  let domains: string[] = [];
  let domainError = "";
  try {
    domains = normalize(text);
  } catch (e) {
    domainError = e instanceof Error ? e.message : "请检查域名格式。";
  }
  function matches(domain: string) {
    const base = domain.replace(/^\*\./, "");
    return credentials
      .filter(
        (c) => !c.disabled && (base === c.zone || base.endsWith("." + c.zone)),
      )
      .sort((a, b) => b.zone.length - a.zone.length);
  }
  function selected(domain: string) {
    const choice = choices[domain];
    return (
      matches(domain).find((c) => c.id === choice)?.id ||
      matches(domain)[0]?.id ||
      ""
    );
  }
  const methodName = {
    cname: "CNAME 委托",
    dns_api: "DNS API 授权",
    manual_dns: "手动 TXT 验证",
  }[method];
  useEffect(() => {
    const draft = {
      name,
      text,
      method,
      keyType,
      autoRenew,
      step,
      choices,
      request: request.current,
    };
    draftRef.current = draft;
    try {
      sessionStorage.setItem(storageKey, JSON.stringify(draft));
    } catch {
      /* Browser storage can be disabled. */
    }
  }, [name, text, method, keyType, autoRenew, step, choices, storageKey]);
  function validateDomains() {
    if (!name.trim()) return "请填写证书名称。";
    if (domainError) return domainError;
    if (!domains.length || domains.length > maxDomains)
      return `请填写 1–${maxDomains} 个域名。`;
    for (const domain of domains) {
      const firstDot = domain.indexOf(".");
      if (
        !domain.startsWith("*.") &&
        firstDot !== -1 &&
        domains.includes("*" + domain.slice(firstDot))
      )
        return `${domain} 已被通配符覆盖，请移除重复域名。`;
    }
    return "";
  }
  async function next() {
    const problem =
      validateDomains() ||
      (method === "dns_api" &&
      step >= 2 &&
      domains.some((domain) => !selected(domain))
        ? "请为每个域名选择对应的 DNS 授权。"
        : "") ||
      (method === "cname" && !config.cnameDelegationAvailable
        ? "CNAME 委托暂未开放，请选择其他方式。"
        : "");
    if (problem) {
      setError(problem);
      if (step === 3) setStep(1);
      return;
    }
    setError("");
    if (step < 3) {
      setStep(step + 1);
      return;
    }
    if (!accepted) {
      setError("请阅读并同意服务条款及私钥托管说明。");
      return;
    }
    const input: Application = {
      name: name.trim(),
      validationMethod: method,
      keyType,
      autoRenew: method !== "manual_dns" && autoRenew,
      bindings: domains.map((domain) => ({
        domain,
        credentialId: method === "dns_api" ? selected(domain) : "",
      })),
    };
    const payload = JSON.stringify(input);
    if (request.current?.payload !== payload)
      request.current = { payload, key: crypto.randomUUID() };
    try {
      sessionStorage.setItem(
        storageKey,
        JSON.stringify({ ...draftRef.current, request: request.current }),
      );
    } catch {
      /* An in-memory key still protects retries. */
    }
    if (await submit(input, request.current.key)) {
      try {
        sessionStorage.removeItem(storageKey);
      } catch {
        /* No persistent draft when storage is unavailable. */
      }
    }
  }
  return (
    <>
      <Breadcrumb title="申请证书" />
      <div className="cf-page-heading">
        <div>
          <h1>申请免费证书</h1>
          <p>一次申请，保护你的域名与服务。</p>
        </div>
      </div>
      <ol className="cf-steps" aria-label="申请步骤">
        {["填写域名", "验证方式", "确认并提交"].map((label, index) => (
          <li
            className={`cf-step ${step === index + 1 ? "active" : step > index + 1 ? "done" : ""}`}
            key={label}
            aria-current={step === index + 1 ? "step" : undefined}
          >
            <span className="cf-step-circle">
              {step > index + 1 ? <Check size={16} /> : index + 1}
            </span>
            <span>{label}</span>
          </li>
        ))}
      </ol>
      <div className="cf-application-layout">
        <form
          className="cf-panel application-form"
          onSubmit={(e) => {
            e.preventDefault();
            void next();
          }}
          aria-label="证书申请"
        >
          {step === 1 && (
            <>
              <h2>填写证书信息</h2>
              <p className="cf-help">
                为网站、应用或服务申请可信的 HTTPS 证书。
              </p>
              <label className="cf-field">
                <span>证书名称</span>
                <input
                  required
                  maxLength={80}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="如：我的网站"
                />
              </label>
              <label className="cf-field">
                <span>需要保护的域名</span>
                <textarea
                  aria-label="需要保护的域名"
                  required
                  rows={4}
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  placeholder={"example.com\n*.example.com"}
                  spellCheck={false}
                />
              </label>
              <p className="cf-help">
                每行一个域名，最多 {maxDomains} 个。通配符不包含根域名；已有
                *.example.com 时无需重复添加 www.example.com。
              </p>
              <label className="cf-field">
                <span>密钥类型</span>
                <select
                  aria-label="密钥类型"
                  value={keyType}
                  onChange={(e) => setKeyType(e.target.value)}
                >
                  <option value="rsa2048">RSA-2048 · 兼容性优先</option>
                  <option value="ec256">ECDSA P-256 · 更小的密钥</option>
                </select>
              </label>
            </>
          )}
          {step === 2 && (
            <>
              <h2>选择 DNS 验证方式</h2>
              <p className="cf-help">
                根据配置习惯选择，签发后的证书同样可信。
              </p>
              {(
                [
                  {
                    value: "cname",
                    title: "CNAME 委托",
                    text: "无需提供 API 密钥；添加一次解析，保留即可自动续期。",
                  },
                  {
                    value: "dns_api",
                    title: "DNS API 授权",
                    text: "使用最小权限授权，由平台完成 DNS 验证并自动续期。",
                  },
                  {
                    value: "manual_dns",
                    title: "手动 TXT 验证",
                    text: "自行添加 TXT 记录；每次续期都需要重新进行验证。",
                  },
                ] as const
              ).map((item) => (
                <label
                  key={item.value}
                  className={`cf-choice ${method === item.value ? "selected" : ""}`}
                >
                  <input
                    type="radio"
                    name="validationMethod"
                    value={item.value}
                    checked={method === item.value}
                    disabled={
                      item.value === "cname" && !config.cnameDelegationAvailable
                    }
                    onChange={() => setMethod(item.value)}
                  />
                  <span className="cf-choice-text">
                    <span className="cf-choice-title">
                      {item.title}
                      {item.value === "cname" && (
                        <span className="cf-pill">
                          {config.cnameDelegationAvailable
                            ? "推荐"
                            : "暂未开放"}
                        </span>
                      )}
                    </span>
                    <span className="cf-choice-desc">{item.text}</span>
                  </span>
                </label>
              ))}
              {method === "dns_api" && (
                <>
                  {!credentials.length && (
                    <div className="cf-spacing">
                      <Note tone="warning">
                        尚无可用 DNS 授权。先在另一标签页
                        <a
                          href="#/dns/credentials"
                          target="_blank"
                          rel="noreferrer"
                        >
                          添加授权
                        </a>
                        ，返回后选择对应区域。
                      </Note>
                    </div>
                  )}
                  {domains.map((domain) => (
                    <label className="cf-field" key={domain}>
                      <span>
                        <code>{domain}</code> 的 DNS 授权
                      </span>
                      <select
                        required
                        value={selected(domain)}
                        onChange={(e) =>
                          setChoices({ ...choices, [domain]: e.target.value })
                        }
                      >
                        <option value="">请选择覆盖此域名的授权</option>
                        {matches(domain).map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.name} · {providers[c.provider]}
                          </option>
                        ))}
                      </select>
                    </label>
                  ))}
                </>
              )}
              <div className="cf-spacing">
                <Note>
                  {method === "cname"
                    ? "添加 CNAME 即授予平台持续签发权限。移除解析生效或在平台撤销后，可停止后续签发。"
                    : method === "dns_api"
                      ? "仅使用覆盖所需区域的限定权限凭据。平台加密保存授权，后续签发与续期仍会检查 DNS 权限。"
                      : "手动验证不支持自动续期；平台提供临期提醒，你需要重新申请并添加新的 TXT。"}
                </Note>
              </div>
            </>
          )}
          {step === 3 && (
            <>
              <h2>确认申请信息</h2>
              <p className="cf-help">确认域名和验证方式后，继续配置 DNS。</p>
              <div className="cf-review-domains">
                {domains.map((domain) => (
                  <code key={domain}>{domain}</code>
                ))}
              </div>
              <dl className="cf-kv">
                <dt>证书名称</dt>
                <dd>{name}</dd>
                <dt>验证方式</dt>
                <dd>{methodName}</dd>
                <dt>密钥类型</dt>
                <dd>{keyType === "rsa2048" ? "RSA-2048" : "ECDSA P-256"}</dd>
                <dt>签发机构</dt>
                <dd>Let's Encrypt</dd>
              </dl>
              {method !== "manual_dns" ? (
                <label className="cf-check">
                  <input
                    type="checkbox"
                    checked={autoRenew}
                    onChange={(e) => setAutoRenew(e.target.checked)}
                  />
                  <span>开启自动续期与邮件通知</span>
                </label>
              ) : (
                <p className="cf-help cf-spacing">
                  手动 TXT 模式需要到期前重新申请，平台会发送临期提醒。
                </p>
              )}
              <div className="cf-spacing">
                <Note>
                  证书私钥由平台加密托管。签发和续期后，仍需下载并安装新证书及配套私钥。
                </Note>
              </div>
              <label className="cf-check">
                <input
                  required
                  type="checkbox"
                  checked={accepted}
                  onChange={(e) => setAccepted(e.target.checked)}
                />
                <span>
                  我拥有这些域名的控制权，同意
                  <a href="#/terms" target="_blank" rel="noreferrer">
                    服务条款
                  </a>
                  、
                  <a
                    href="https://letsencrypt.org/repository/"
                    target="_blank"
                    rel="noreferrer"
                  >
                    CA 订户协议
                  </a>
                  及私钥托管，并会自行安装证书。
                </span>
              </label>
            </>
          )}
          {error && (
            <p className="error-text cf-spacing" role="alert">
              {error}
            </p>
          )}
          <div className="cf-form-footer">
            {step > 1 ? (
              <button
                type="button"
                className="cf-action"
                disabled={busy}
                onClick={() => {
                  setError("");
                  setStep(step - 1);
                }}
              >
                <ArrowLeft size={17} />
                上一步
              </button>
            ) : (
              <span className="cf-muted">共 3 步</span>
            )}
            <button type="submit" className="cf-action primary" disabled={busy}>
              {step < 3
                ? "下一步"
                : method === "cname"
                  ? "获取 CNAME 委托记录"
                  : method === "manual_dns"
                    ? "获取 TXT 验证记录"
                    : "提交并自动签发"}
              {step < 3 ? <ArrowRight size={17} /> : <Busy active={busy} />}
            </button>
          </div>
          <p className="cf-help">
            每天最多 {config.dailyOrders} 次新签或手动重签；自动续期单独计额。
          </p>
        </form>
        <aside className="cf-application-aside">
          <div className="cf-panel">
            <h3>申请概览</h3>
            <dl className="cf-kv">
              <dt>域名数量</dt>
              <dd>
                {domains.length} / {maxDomains}
              </dd>
              <dt>验证方式</dt>
              <dd>{methodName}</dd>
              <dt>密钥类型</dt>
              <dd>{keyType === "rsa2048" ? "RSA-2048" : "ECDSA P-256"}</dd>
            </dl>
            <div className="cf-spacing">
              <Note>CNAME 委托无需提供用户 API 密钥。</Note>
            </div>
          </div>
        </aside>
      </div>
    </>
  );
}
