import { useState, useEffect } from "react";
import { KeyRound } from "lucide-react";
import {
  api,
  Certificate,
  Credential,
  DNSDelegation,
  ManualDNS,
  date,
  providers,
} from "../api";
import { Badge, Busy, Modal } from "./UI";

export type CredentialInput = {
  name: string;
  provider: string;
  zone: string;
  secrets: Record<string, string>;
};
export function CredentialForm({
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
        <button
          className="cf-action primary full"
          type="submit"
          disabled={busy}
        >
          加密保存授权 <Busy active={busy} />
        </button>
      </form>
    </Modal>
  );
}
export function CNAMERecords({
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
export function DelegationManager({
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
          className="cf-panel"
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
          <button className="cf-action primary" disabled={busy} type="submit">
            生成 CNAME 委托
          </button>
        </form>
      ) : (
        <p className="subtle">平台验证区尚未配置，CNAME 委托暂未开放。</p>
      )}
      {entries.map((d) => (
        <section className="cf-panel" key={d.id}>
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
export function ManualDNSPanel({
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
                  className="cf-action primary full"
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
