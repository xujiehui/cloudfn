import {
  ArrowRight,
  ArrowUpRight,
  Check,
  Link2,
  ShieldCheck,
} from "lucide-react";
import { useState } from "react";
export type Method = "cname" | "dns_api" | "manual_dns";
export function HomePage({
  apply,
  cnameAvailable,
}: {
  apply: (domain: string, method: Method) => void;
  cnameAvailable: boolean;
}) {
  const [domain, setDomain] = useState("");
  return (
    <main id="main-content">
      <section className="cf-hero cf-wrap">
        <div>
          <div className="cf-eyebrow">
            <ShieldCheck size={18} />
            免费证书 · Let's Encrypt
          </div>
          <h1>免费申请 SSL 证书</h1>
          <p className="cf-hero-subtitle">
            从申请到续期，清楚每一步。
            <br />
            为你的域名启用可信赖的 HTTPS。
          </p>
          <div className="cf-benefits">
            <span>
              <Check size={16} />
              免用户 API 密钥
            </span>
            <span>
              <Check size={16} />
              支持通配符
            </span>
            <span>
              <Check size={16} />
              自动续期
            </span>
          </div>
        </div>
        <form
          className="cf-apply-box"
          onSubmit={(e) => {
            e.preventDefault();
            apply(domain.trim(), cnameAvailable ? "cname" : "manual_dns");
          }}
        >
          <h2>从你的域名开始</h2>
          <label className="cf-field">
            <span>需要保护的域名</span>
            <input
              required
              value={domain}
              onChange={(e) => setDomain(e.target.value)}
              placeholder="example.com 或 *.example.com"
              autoComplete="off"
            />
          </label>
          <div className="cf-start-choice">
            <Link2 size={18} />
            <span>
              <b>{cnameAvailable ? "CNAME 委托验证" : "手动 DNS 验证"}</b>
              {cnameAvailable
                ? "添加一次解析，免密钥自动续期"
                : "自行添加 TXT，无需 API 密钥"}
            </span>
            {cnameAvailable && <span className="cf-pill">推荐</span>}
          </div>
          <button className="cf-action primary full" type="submit">
            申请免费证书
            <ArrowRight size={17} />
          </button>
          <p className="cf-help">免费使用，无需信用卡。提交前完成邮箱验证。</p>
        </form>
      </section>
      <section className="cf-home-section cf-wrap">
        <div className="cf-section-heading">
          <h2>选择适合你的验证方式</h2>
          <p>三种方式，同样获得公开可信的证书。</p>
        </div>
        <div className="cf-method-grid">
          {(
            [
              {
                method: "cname",
                title: "CNAME 委托",
                text: "无需交出 API 密钥。保留一条解析，即可由平台自动签发与续期。",
                label: "免密钥自动续期",
              },
              {
                method: "dns_api",
                title: "DNS API 授权",
                text: "连接已有 DNS 授权，自动完成验证。适合管理多个域名的用户。",
                label: "连接 DNS 平台",
              },
              {
                method: "manual_dns",
                title: "手动 TXT 验证",
                text: "自行添加 TXT，无需平台授权。每次续期需要重新验证域名。",
                label: "手动 DNS 验证",
              },
            ] as const
          ).map((item) => (
            <article
              className={`cf-method-card ${item.method === "cname" ? "recommended" : ""}`}
              key={item.method}
            >
              <div className="cf-method-head">
                <h3>{item.title}</h3>
                {item.method === "cname" && (
                  <span className="cf-pill">
                    {cnameAvailable ? "推荐" : "暂未开放"}
                  </span>
                )}
              </div>
              <p>{item.text}</p>
              <button
                className="cf-link"
                type="button"
                disabled={item.method === "cname" && !cnameAvailable}
                onClick={() => apply(domain, item.method)}
              >
                {item.label}
                <ArrowUpRight size={16} />
              </button>
            </article>
          ))}
        </div>
      </section>
      <section className="cf-process">
        <div className="cf-home-section cf-wrap">
          <div className="cf-section-heading">
            <h2>三步，完成申请与安装</h2>
          </div>
          <div className="cf-process-grid">
            {[
              ["填写域名", "支持单域名、多域名及通配符，选择适合的验证方式。"],
              [
                "验证并签发",
                "按页面指引配置 DNS，实时查看验证状态与签发结果。",
              ],
              [
                "下载并安装",
                "下载证书及私钥，安装到服务器。续期后也需重新安装。",
              ],
            ].map(([title, text], index) => (
              <div className="cf-process-item" key={title}>
                <span>0{index + 1}</span>
                <h3>{title}</h3>
                <p>{text}</p>
              </div>
            ))}
          </div>
        </div>
      </section>
      <section className="cf-home-section cf-wrap">
        <h2>开始前，你可能想了解</h2>
        <details>
          <summary>自动续期后，服务器上的证书会自动更新吗？</summary>
          <p>
            平台会签发新版本并发送邮件。你仍需下载新证书和配套私钥，再安装到自己的服务器。
          </p>
        </details>
        <details>
          <summary>CNAME 委托是否需要提供 DNS API 密钥？</summary>
          <p>
            不需要。添加页面分配的 CNAME
            并持续保留即可；移除解析生效或在平台撤销后，将停止后续签发。
          </p>
        </details>
        <details>
          <summary>通配符能保护根域名吗？</summary>
          <p>
            *.example.com 不包含
            example.com。需要保护根域名时，请将二者一并申请。
          </p>
        </details>
      </section>
    </main>
  );
}
