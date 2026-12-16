#!/usr/bin/python3
"""Host-side FreeSSL health/queue/backup alerts to the administrator mailbox."""
import argparse
import datetime
from email.message import EmailMessage
import json
import os
from pathlib import Path
import shlex
import shutil
import smtplib
import ssl
import time
import urllib.request

ROOT = Path("/etc/cloudfn/freessl")
STATE = Path("/var/lib/cloudfn-freessl-monitor/state.json")
COOLDOWN = 4 * 3600


def runtime_settings(path):
    result = {}
    for line in path.read_text().splitlines():
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        key, value = line.split("=", 1)
        value = value.strip()
        if value.startswith(("'", '"')):
            value = shlex.split(value, comments=True)[0]
        else:
            value = value.split(" #", 1)[0].rstrip()
        result[key.strip()] = value
    return result


def private_text(path):
    if path.is_symlink() or not path.is_file() or path.stat().st_mode & 0o077:
        raise RuntimeError("Expected a private regular credential file")
    return path.read_text().strip()


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def observations(operations):
    result = {"unavailable": False, "metricsUnavailable": False, "metrics": {}}
    opener = urllib.request.build_opener(NoRedirect())
    try:
        with opener.open("http://127.0.0.1:8190/healthz", timeout=5) as response:
            if response.status != 200:
                result["unavailable"] = True
    except Exception:
        result["unavailable"] = True
    try:
        token = private_text(ROOT / "metrics-token")
        request = urllib.request.Request("http://127.0.0.1:8190/internal/metrics", headers={"Authorization": "Bearer " + token})
        with opener.open(request, timeout=5) as response:
            for line in response.read(128 * 1024).decode().splitlines():
                if line and not line.startswith("#"):
                    name, value = line.split()
                    if name.startswith("freessl_"):
                        result["metrics"][name] = float(value)
        required = ["oldest_queued_seconds", "dns_cleanup_pending", "mail_failed", "certificates_expiring", "jobs_failed"]
        result["metricsUnavailable"] = any("freessl_" + name not in result["metrics"] for name in required)
    except Exception:
        result["metricsUnavailable"] = True
    paths = [Path("/"), Path(operations["databaseBackupDestination"]), Path(operations["keyringBackupDestination"])]
    result["diskFreeBytes"] = min(shutil.disk_usage(path).free for path in paths)
    latest = 0
    for path in Path(operations["databaseBackupDestination"]).glob("production-*.report.json"):
        try:
            report = json.loads(path.read_text())
            if report.get("passed") and report.get("restoreVerified"):
                latest = max(latest, datetime.datetime.fromisoformat(report["finishedAt"]).timestamp())
        except Exception:
            pass
    result["backupAgeSeconds"] = time.time() - latest if latest else None
    return result


def conditions(observed):
    out = {}
    if observed["unavailable"]:
        out["unavailable"] = ("FreeSSL 健康检查不可达，请检查生产服务。", 120)
    if observed["metricsUnavailable"]:
        out["metrics"] = ("FreeSSL 监控指标不可达，请检查服务及监控令牌。", 120)
    metrics = observed["metrics"]
    for name, limit, wait, text in [
        ("oldest_queued_seconds", 900, 300, "可执行任务排队已超过 15 分钟"),
        ("dns_cleanup_pending", 0, 900, "DNS 验证记录持续未能清理"),
        ("mail_failed", 0, 300, "证书邮件通知投递失败"),
        ("certificates_expiring", 0, 600, "受管理证书距离到期不足三天"),
        ("jobs_failed", 0, 300, "存在需要处理的失败任务"),
    ]:
        if metrics.get("freessl_" + name, 0) > limit:
            out[name] = (text + "，请查看运维管理页面。", wait)
    if observed["diskFreeBytes"] < 1024**3:
        out["disk"] = ("服务器或备份目录可用空间不足 1 GiB。", 120)
    if observed["backupAgeSeconds"] is None or observed["backupAgeSeconds"] > 36 * 3600:
        out["backup"] = ("过去 36 小时没有成功并完成恢复验证的生产数据库备份。", 1800)
    return out


def plan(state, active, now):
    firing, recovered = [], []
    for code, (message, wait) in active.items():
        item = state.setdefault(code, {"since": now, "lastSent": 0})
        item["message"] = message
        if now - item["since"] >= wait and (not item["lastSent"] or now - item["lastSent"] >= COOLDOWN):
            firing.append(code)
    for code in list(state):
        if code not in active:
            if state[code]["lastSent"]:
                recovered.append(code)
            else:
                del state[code]
    return firing, recovered


def delivered(state, firing, recovered, now):
    for code in firing:
        state[code]["lastSent"] = now
    for code in recovered:
        state.pop(code, None)


def send(settings, operations, subject, body):
    if operations.get("alertChannel") != "email":
        raise RuntimeError("Configure the approved email alert channel")
    recipients = [email.strip() for email in operations["alertDestination"].split(",") if email.strip()]
    admins = {email.strip().lower() for email in settings["FREESSL_ADMIN_EMAILS"].split(",") if email.strip()}
    if not recipients or any(email.lower() not in admins or "\n" in email or "\r" in email for email in recipients):
        raise RuntimeError("Alert recipients must be configured administrators")
    password_path = Path(operations["alertCredentialFile"])
    if password_path != ROOT / "smtp-password":
        raise RuntimeError("Unexpected alert credential path")
    password = private_text(password_path)
    message = EmailMessage()
    message["From"] = settings["FREESSL_MAIL_FROM"]
    message["To"] = ", ".join(recipients)
    message["Subject"] = subject
    message.set_content(body + "\n\n站点：https://freessl.cloudfn.cn\n")
    context = ssl.create_default_context()
    host, port = settings["FREESSL_SMTP_HOST"], int(settings["FREESSL_SMTP_PORT"])
    client = smtplib.SMTP_SSL(host, port, timeout=20, context=context) if port == 465 else smtplib.SMTP(host, port, timeout=20)
    with client:
        if port != 465:
            client.ehlo()
            client.starttls(context=context)
            client.ehlo()
        if settings.get("FREESSL_SMTP_USER"):
            client.login(settings["FREESSL_SMTP_USER"], password)
        client.send_message(message)


def save(state):
    STATE.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    temporary = STATE.with_suffix(".tmp")
    with temporary.open("w") as f:
        os.chmod(temporary, 0o600)
        json.dump(state, f, indent=2)
        f.write("\n")
        f.flush()
        os.fsync(f.fileno())
    os.replace(temporary, STATE)


def run(mode):
    if os.geteuid() != 0:
        raise RuntimeError("Run monitor as root")
    os.umask(0o077)
    operations = json.loads((ROOT / "operations.json").read_text())
    settings = runtime_settings(ROOT / "runtime.env")
    if mode == "test":
        send(settings, operations, "CloudFn FreeSSL 运维告警通道测试", "管理员邮箱告警通道已配置。本邮件为部署验证，不表示服务发生故障。")
        print("Administrator alert test accepted by SMTP")
        return
    observed = observations(operations)
    active = conditions(observed)
    if mode == "check":
        print(json.dumps({"activeConditions": sorted(active), "metricsAvailable": not observed["metricsUnavailable"], "health": not observed["unavailable"]}))
        return
    state = json.loads(STATE.read_text()) if STATE.exists() else {}
    now = time.time()
    firing, recovered = plan(state, active, now)
    try:
        if firing or recovered:
            body = "\n".join(["告警：" + state[code]["message"] for code in firing] + ["恢复：" + state[code]["message"] for code in recovered])
            send(settings, operations, "CloudFn FreeSSL 运维告警与恢复通知", body)
            delivered(state, firing, recovered, now)
            print("Administrator monitoring notification accepted by SMTP")
    finally:
        save(state)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--mode", choices=["monitor", "test", "check"], default="monitor")
    args = parser.parse_args()
    try:
        run(args.mode)
    except Exception:
        print("FreeSSL monitoring check or email delivery failed; inspect private configuration and service health")
        raise SystemExit(1)
