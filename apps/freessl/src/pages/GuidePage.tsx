import { useState } from "react";
import { BookOpen } from "lucide-react";
import { Note } from "../components/UI";
type Topic = "cname" | "dns_api" | "manual_dns" | "install";
export function GuidePage() {
  const [topic, setTopic] = useState<Topic>("cname");
  const [server, setServer] = useState("nginx");
  return (
    <section className="cf-guide cf-wrap">
      <div className="cf-page-heading">
        <div>
          <div className="cf-eyebrow">
            <BookOpen size={18} />
            使用指南
          </div>
          <h1>从域名验证，到证书安装</h1>
          <p>选择验证方式，按步骤完成配置。</p>
        </div>
      </div>
      <nav className="cf-guide-tabs" aria-label="指南分类">
        {(
          [
            ["cname", "CNAME 委托"],
            ["dns_api", "DNS API 授权"],
            ["manual_dns", "手动 TXT"],
            ["install", "安装与续期"],
          ] as const
        ).map(([value, label]) => (
          <button
            type="button"
            className={`cf-action ${value === topic ? "primary" : ""}`}
            aria-pressed={value === topic}
            key={value}
            onClick={() => setTopic(value)}
          >
            {label}
          </button>
        ))}
      </nav>
      <article className="cf-panel">
        {topic === "cname" && (
          <>
            <h2>免密钥自动续期：CNAME 委托</h2>
            <ol>
              <li>在申请向导选择 CNAME 委托，提交后打开证书的“DNS 验证”页。</li>
              <li>
                将完整记录名称和目标添加到 DNS 控制台，类型为
                CNAME。若平台自动补全后缀，填写对应的相对主机名。
              </li>
              <li>
                等待解析生效，点击“检查 CNAME
                并继续签发”。平台显示实际后台进度。
              </li>
            </ol>
            <Note>
              CNAME 不能与同名 TXT 或其他记录共存；Cloudflare 请选择“仅 DNS”。
            </Note>
            <p>
              根域名与对应通配符共用一条委托；其他子域名各有独立记录。支持 CNAME
              的 DNS 平台均可使用，无需提供用户 API 密钥。
            </p>
            <h3>保留与撤销</h3>
            <p>
              保留 CNAME
              供平台自动续期。移除解析生效或在平台撤销委托，将停止后续签发；已签发证书不会自动失效，如有需要请另外吊销。续期后请下载并安装新证书及私钥。
            </p>
          </>
        )}
        {topic === "dns_api" && (
          <>
            <h2>创建限定权限的 DNS 授权</h2>
            <p>
              实际 DNS 服务商可能与域名注册商不同。仅授权所需 DNS
              区域，避免使用主账号密钥。
            </p>
            <h3>腾讯云 DNSPod</h3>
            <p>
              在腾讯云 CAM 创建子账号凭据，为所需域名授予
              DescribeDomainList、DescribeRecordList、CreateRecord 和
              DeleteRecord 等区域查询及记录权限。CAM 域名资源须使用 DNSPod
              官方要求的数字 DomainId，填写 SecretId 和 SecretKey。
            </p>
            <h3>阿里云 DNS</h3>
            <p>
              使用 RAM 子用户 AccessKey，授予所需区域的
              DescribeDomains、DescribeDomainRecords、AddDomainRecord 和
              DeleteDomainRecord 权限；列表操作按厂商要求授权查询范围。
            </p>
            <h3>Cloudflare</h3>
            <p>
              使用指定 Zone 的 API Token，授予 Zone → Zone → Read 和 Zone → DNS
              → Edit，不要使用 Global API Key。
            </p>
            <Note>
              以厂商当前权限文档为准。保存后点击“测试授权”，平台会写入随机
              TXT、检查传播并准确清理。多域名证书可组合不同平台的授权。
            </Note>
            <h3>常见问题</h3>
            <p>
              DNS 权限失效、传播延迟、CAA 限制和供应商限流会显示在任务中。CAA
              应允许 letsencrypt.org。更新授权后按提示重试，不要连续重复申请。
            </p>
          </>
        )}
        {topic === "manual_dns" && (
          <>
            <h2>自行添加 TXT 验证记录</h2>
            <ol>
              <li>选择“手动 TXT 验证”，填写域名并提交申请。</li>
              <li>
                在“DNS 验证”页复制全部 TXT
                记录，相同名称的多个值必须同时保留，每个值分别添加。
              </li>
              <li>
                使用默认 TTL，等待传播后点击“检查 TXT
                并继续签发”。未生效可稍后重试，同一任务不重复下单。
              </li>
              <li>签发后仅删除页面列出的本次准确 TXT 值，保留其他记录。</li>
            </ol>
            <Note tone="warning">
              申请最长等待 24 小时，并受 CA
              更短有效期限制。过期后重新签发，使用新记录。
            </Note>
            <p>
              手动 TXT 模式无法自动续期。到期前需重新申请、添加 TXT
              并安装新证书；平台会发送临期提醒。
            </p>
          </>
        )}
        {topic === "install" && (
          <>
            <h2>下载与安装证书</h2>
            <p>
              下载前需要 10 分钟内验证过邮箱。ZIP 包含
              cert.pem（证书）、chain.pem（中间证书链）、fullchain.pem（完整链）和
              privkey.pem（私钥）。
            </p>
            <label className="cf-field">
              <span>服务器类型</span>
              <select
                value={server}
                onChange={(e) => setServer(e.target.value)}
              >
                <option value="nginx">Nginx</option>
                <option value="apache">Apache</option>
              </select>
            </label>
            <pre>
              <code>
                {server === "nginx"
                  ? "ssl_certificate /etc/nginx/tls/fullchain.pem;\nssl_certificate_key /etc/nginx/tls/privkey.pem;\n\n# 检查配置通过后重载\nnginx -t && nginx -s reload"
                  : "SSLCertificateFile /etc/apache2/tls/fullchain.pem\nSSLCertificateKeyFile /etc/apache2/tls/privkey.pem\n\n# 检查配置后，按服务器部署方式重载 Apache"}
              </code>
            </pre>
            <p>
              私钥仅授予服务器所需读取权限。安装后检查域名、有效期和完整信任链。
            </p>
            <h3>自动续期与后续维护</h3>
            <p>
              保持 DNS 授权有效。平台按 CA
              建议窗口或证书实际生命周期安排续期，邮件通知成功或失败。
            </p>
            <Note tone="warning">
              自动续期不会替换服务器上的证书。每次续期后，都需要下载并安装新证书和配套私钥。
            </Note>
            <p>
              停用 DNS
              授权会阻止后续签发，已有证书不会因此自动吊销。如怀疑私钥泄露，请吊销所有版本并重新申请。
            </p>
          </>
        )}
      </article>
    </section>
  );
}
