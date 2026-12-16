import { useState } from "react";
import {
  ArrowUpRight,
  Download,
  Plus,
  Search,
  ShieldCheck,
} from "lucide-react";
import { Certificate, Config, Job, date } from "../api";
import { Breadcrumb } from "../components/Layout";
import { Badge, Empty, JobList } from "../components/UI";
import { href, navigate } from "../hooks/useRoute";

export function CertificatesPage({
  certificates,
  jobs,
  config,
  download,
}: {
  certificates: Certificate[];
  jobs: Job[];
  config: Config;
  download: (certificate: Certificate, version: string, file: string) => void;
}) {
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("all");
  const filtered = certificates.filter(
    (c) =>
      (status === "all" || c.status === status) &&
      `${c.name} ${c.domains.join(" ")}`
        .toLowerCase()
        .includes(search.toLowerCase()),
  );
  const valid = certificates.filter((c) =>
    c.versions.some(
      (v) =>
        v.id === c.latestVersion &&
        !v.revoked &&
        v.notAfter * 1000 > Date.now(),
    ),
  );
  return (
    <>
      <Breadcrumb title="我的证书" />
      <div className="cf-page-heading">
        <div>
          <h1>我的证书</h1>
          <p>查看有效期、验证进度与续期状态。</p>
        </div>
        <a className="cf-action primary" href={href("apply")}>
          <Plus size={17} />
          申请证书
        </a>
      </div>
      <div className="cf-stats">
        <div className="cf-stat">
          <span>有效证书</span>
          <strong>
            {valid.length}
            <small>/ {config.maxCertificatesPerUser}</small>
          </strong>
        </div>
        <div className="cf-stat">
          <span>自动续期</span>
          <strong>
            {
              certificates.filter((c) => c.autoRenew && c.status !== "revoked")
                .length
            }
          </strong>
        </div>
        <div className="cf-stat">
          <span>需要处理</span>
          <strong>
            {
              certificates.filter((c) =>
                ["failed", "waiting_dns"].includes(c.status),
              ).length
            }
          </strong>
        </div>
      </div>
      {!certificates.length ? (
        <Empty
          title="为第一个域名申请证书"
          text="签发后可在这里下载文件、查看版本并管理续期。"
          label="申请免费证书"
          action={() => navigate("apply")}
        />
      ) : (
        <section className="cf-list-panel" aria-label="证书列表">
          <div className="cf-filters">
            <label className="cf-search">
              <Search size={18} />
              <input
                aria-label="搜索证书名称或域名"
                placeholder="搜索证书名称或域名"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </label>
            <select
              aria-label="筛选证书状态"
              value={status}
              onChange={(e) => setStatus(e.target.value)}
            >
              <option value="all">全部状态</option>
              <option value="issued">已签发</option>
              <option value="waiting_dns">等待 DNS</option>
              <option value="pending">等待签发</option>
              <option value="failed">需要处理</option>
              <option value="revoked">已吊销</option>
            </select>
          </div>
          <div className="cf-table-heading" aria-hidden="true">
            <span>证书 / 域名</span>
            <span>状态</span>
            <span className="cf-expiry">到期时间</span>
            <span>操作</span>
          </div>
          {filtered.length ? (
            filtered.map((c) => {
              const latest = c.versions.find((v) => v.id === c.latestVersion);
              return (
                <article
                  className="cf-certificate-row certificate-row"
                  key={c.id}
                >
                  <div className="cf-cert-name">
                    <ShieldCheck size={20} />
                    <div>
                      <a href={href("detail", c.id)}>{c.name}</a>
                      <p>{c.domains.join(" · ")}</p>
                      <small>
                        {
                          {
                            cname: "CNAME 委托",
                            dns_api: "DNS API 授权",
                            manual_dns: "手动 TXT",
                          }[c.validationMethod]
                        }{" "}
                        ·{" "}
                        {c.autoRenew
                          ? "自动续期已开启"
                          : c.validationMethod === "manual_dns"
                            ? "需要手动续期"
                            : "自动续期已关闭"}
                        {latest ? ` · 有效至 ${date(latest.notAfter)}` : ""}
                      </small>
                    </div>
                  </div>
                  <div className="cf-row-status">
                    <Badge status={c.status} />
                  </div>
                  <div className="cf-expiry">
                    {latest ? date(latest.notAfter) : "等待签发"}
                    <span>
                      {latest?.revoked
                        ? "版本已吊销"
                        : latest && latest.notAfter * 1000 <= Date.now()
                          ? "已过期"
                          : latest
                            ? "当前版本"
                            : "需完成验证"}
                    </span>
                  </div>
                  {latest && !latest.revoked ? (
                    <button
                      className="cf-action quiet"
                      aria-label={`下载${c.name}`}
                      onClick={() => download(c, latest.id, "bundle.zip")}
                    >
                      <Download size={18} />
                    </button>
                  ) : (
                    <a
                      className="cf-action quiet"
                      href={href("detail", c.id)}
                      aria-label={`查看${c.name}`}
                    >
                      <ArrowUpRight size={18} />
                    </a>
                  )}
                </article>
              );
            })
          ) : (
            <p className="cf-empty">没有找到匹配的证书。</p>
          )}
          <div className="cf-list-bottom">
            显示 {filtered.length} / {certificates.length} 张证书 · 每用户最多{" "}
            {config.maxCertificatesPerUser} 张有效证书
          </div>
        </section>
      )}
      <JobList jobs={jobs.slice(0, 12)} />
    </>
  );
}
