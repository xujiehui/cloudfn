import { ReactNode, useEffect, useId, useRef } from "react";
import {
  ArrowRight,
  CheckCircle2,
  CircleAlert,
  Clock3,
  Info,
  LoaderCircle,
  ShieldCheck,
  X,
} from "lucide-react";
import { Job, date } from "../api";

const labels: Record<string, string> = {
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
  pending_dns: "待配置",
  error: "需检查",
  disabled: "已停用",
};
export function Badge({ status }: { status: string }) {
  const good = ["issued", "verified", "succeeded"].includes(status);
  const bad = ["failed", "revoked", "error"].includes(status);
  const Icon = good ? CheckCircle2 : bad ? CircleAlert : Clock3;
  return (
    <span
      className={`badge cf-pill ${good ? "good" : bad ? "bad" : "waiting"}`}
    >
      <Icon size={14} />
      {labels[status] || status}
    </span>
  );
}
export function Busy({ active }: { active: boolean }) {
  return active ? (
    <LoaderCircle className="spin" size={17} aria-label="正在处理" />
  ) : (
    <ArrowRight size={17} />
  );
}
export function Modal({
  title,
  children,
  close,
}: {
  title: string;
  children: ReactNode;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const element = dialog.current;
    const previous = document.activeElement as HTMLElement | null;
    element?.showModal();
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      element?.close();
      document.body.style.overflow = overflow;
      if (previous?.isConnected) previous.focus();
    };
  }, []);
  return (
    <dialog
      ref={dialog}
      className="cf-dialog"
      aria-labelledby={titleId}
      onKeyDown={(event) => {
        if (event.key !== "Tab") return;
        const elements = Array.from(
          event.currentTarget.querySelectorAll<HTMLElement>(
            "a[href],button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled)",
          ),
        ).filter(
          (element) => element.getClientRects().length && element.tabIndex >= 0,
        );
        const first = elements[0];
        const last = elements[elements.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last?.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first?.focus();
        }
      }}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
    >
      <div className="cf-modal">
        <div className="cf-modal-header">
          <h2 id={titleId}>{title}</h2>
          <button
            type="button"
            className="cf-close"
            onClick={close}
            aria-label="关闭"
          >
            <X size={20} />
          </button>
        </div>
        {children}
      </div>
    </dialog>
  );
}
export function Note({
  children,
  tone = "info",
}: {
  children: ReactNode;
  tone?: "info" | "warning" | "success" | "error";
}) {
  const Icon =
    tone === "success" ? CheckCircle2 : tone === "error" ? CircleAlert : Info;
  return (
    <div className={`cf-note ${tone}`}>
      <Icon size={18} />
      <div>{children}</div>
    </div>
  );
}
export function Empty({
  title,
  text,
  action,
  label,
}: {
  title: string;
  text: string;
  action?: () => void;
  label?: string;
}) {
  return (
    <div className="cf-panel cf-empty">
      <ShieldCheck size={32} />
      <h2>{title}</h2>
      <p>{text}</p>
      {action && (
        <button type="button" className="cf-action primary" onClick={action}>
          {label}
          <ArrowRight size={17} />
        </button>
      )}
    </div>
  );
}
export const jobLabels: Record<string, string> = {
  issue: "证书签发",
  renew: "自动续期",
  reissue: "重新签发",
  revoke: "证书吊销",
  validate: "DNS 授权测试",
  validate_delegation: "CNAME 委托测试",
};
export function JobList({
  jobs,
  title = "最近任务",
}: {
  jobs: Job[];
  title?: string;
}) {
  return (
    <section className="cf-recent-tasks">
      <h2>{title}</h2>
      {jobs.length ? (
        <div className="cf-panel job-list">
          {jobs.slice(0, 100).map((job) => (
            <div className="cf-task" key={job.id}>
              <Clock3 size={18} />
              <div>
                <strong>{jobLabels[job.kind] || job.kind}</strong>
                <p>
                  {job.stage} · {date(job.createdAt)}
                </p>
                {job.error && <p className="error-text">{job.error}</p>}
                {job.status === "queued" && job.error && (
                  <p>下次尝试：{date(job.nextAt)}</p>
                )}
              </div>
              <Badge status={job.status} />
            </div>
          ))}
        </div>
      ) : (
        <p className="cf-muted">暂无任务。</p>
      )}
    </section>
  );
}
