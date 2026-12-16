import { Config, User } from "../api";
export function LegalPage({
  view,
  config,
  user,
  disable,
}: {
  view: "privacy" | "terms";
  config: Config | null;
  user: User | null;
  disable: () => void;
}) {
  return (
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
            授权用于验证域名控制权以及签发、续期和清理记录。签发过程中域名及 CSR
            会交给 Let’s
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
            本站提供免费 DV 证书申请、自动续期、文件下载和邮件通知。证书由 Let’s
            Encrypt 按其规则验证及签发。申请即表示接受该 CA 当前的{" "}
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
            证书有效期、签发限制和验证要求由 CA 决定。DNS 权限失效、网络或 CA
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
        <button className="cf-action danger" onClick={disable}>
          停用我的账户
        </button>
      )}
    </section>
  );
}
