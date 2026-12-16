#!/usr/bin/python3
"""Back up a stopped FreeSSL database and its secrets to separate directories.

Run as root. The service is restarted before restore verification. This script
does not upload backups or delete older snapshots.
"""
import argparse
import datetime
import fcntl
import hashlib
import json
import os
from pathlib import Path
import secrets
import shutil
import sqlite3
import subprocess
import time
import urllib.request


def docker(*args, check=True):
    result = subprocess.run(["docker", *args], capture_output=True, text=True)
    if check and result.returncode:
        raise RuntimeError("Docker backup operation failed")
    return result


def write_json(path, data):
    temporary = path.with_name(path.name + ".tmp-" + secrets.token_hex(4))
    with temporary.open("x", encoding="utf-8") as f:
        os.chmod(temporary, 0o600)
        json.dump(data, f, indent=2)
        f.write("\n")
        f.flush()
        os.fsync(f.fileno())
    os.replace(temporary, path)


def fingerprint(path):
    counts, hashes = {}, {}
    with sqlite3.connect("file:" + str(path) + "?mode=ro", uri=True) as db:
        if db.execute("PRAGMA quick_check").fetchone()[0] != "ok" or db.execute("PRAGMA foreign_key_check").fetchall():
            raise RuntimeError("Database integrity check failed")
        tables = db.execute("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").fetchall()
        for (table,) in tables:
            escaped = '"' + table.replace('"', '""') + '"'
            columns = len(db.execute("PRAGMA table_info(" + escaped + ")").fetchall())
            rows = db.execute("SELECT * FROM " + escaped + " ORDER BY " + ",".join(str(i + 1) for i in range(columns)))
            count, digest = 0, hashlib.sha256()
            for row in rows:
                count += 1
                digest.update(repr(tuple(row)).encode())
                digest.update(b"\n")
            counts[table], hashes[table] = count, digest.hexdigest()
    return counts, hashes


def private_copy(source, destination):
    if source.is_symlink() or not source.is_file() or source.stat().st_mode & 0o077:
        raise RuntimeError("Secret source is not a private regular file")
    with source.open("rb") as src, destination.open("xb") as dst:
        os.chmod(destination, 0o600)
        shutil.copyfileobj(src, dst)
        dst.flush()
        os.fsync(dst.fileno())


def health(origin):
    deadline = time.monotonic() + 45
    while time.monotonic() < deadline:
        try:
            with urllib.request.urlopen(origin + "/healthz", timeout=2) as response:
                if response.status == 200:
                    return
        except Exception:
            pass
        time.sleep(.5)
    raise RuntimeError("Service did not become healthy after backup")


def run(environment):
    if os.geteuid() != 0:
        raise RuntimeError("Run backup as root")
    os.umask(0o077)
    lock = open("/run/lock/cloudfn-freessl-backup.lock", "a+")
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    root = Path("/etc/cloudfn/freessl")
    operations = json.loads((root / "operations.json").read_text())
    db_root, key_root = [Path(operations[k]) for k in ("databaseBackupDestination", "keyringBackupDestination")]
    for path in (db_root, key_root):
        if not path.is_absolute() or path.is_symlink() or not path.is_dir() or path.stat().st_mode & 0o077 or path.stat().st_uid != 0:
            raise RuntimeError("Backup destinations must be private root-owned directories")
    if db_root.resolve() == key_root.resolve() or db_root.resolve() in key_root.resolve().parents or key_root.resolve() in db_root.resolve().parents:
        raise RuntimeError("Keep database and secret destinations separate")
    name = "cloudfn-freessl-staging" if environment == "staging" else "cloudfn-freessl-1"
    origin = "http://127.0.0.1:" + ("8191" if environment == "staging" else "8190")
    current = json.loads(docker("inspect", name).stdout)[0]
    if not current["State"]["Running"] or "FREESSL_ACME_ENV=" + environment not in current["Config"]["Env"]:
        raise RuntimeError("Expected FreeSSL environment is not running")
    data_mount = next(m for m in current["Mounts"] if m["Destination"] == "/data")
    if data_mount["Type"] != "volume":
        raise RuntimeError("Expected a dedicated database volume")
    volume, image = data_mount["Name"], current["Image"]
    database = Path(data_mount["Source"]) / "freessl.sqlite"
    tag = environment + "-" + datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ") + "-" + secrets.token_hex(3)
    db_backup, key_backup = db_root / tag, key_root / tag
    if shutil.disk_usage(db_root).free < max(1024**3, database.stat().st_size * 4):
        raise RuntimeError("Insufficient backup disk headroom")
    report = {"environment": environment, "container": name, "imageId": image, "databaseBackup": str(db_backup),
              "secretBackup": str(key_backup), "startedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
              "sameFilesystem": db_root.stat().st_dev == key_root.stat().st_dev,
              "offsiteBackupVerified": False, "passed": False}
    report_path = db_root / (tag + ".report.json")
    write_json(report_path, report)
    key_backup.mkdir(mode=0o700)
    stopped = False
    common = ["run", "--rm", "--network", "none", "--read-only", "--cap-drop=ALL",
              "--security-opt=no-new-privileges:true", "--memory=256m", "--cpus=0.5", "--pids-limit=64",
              "--tmpfs=/tmp:size=16m,mode=1777"]
    try:
        for mount in current["Mounts"]:
            if mount["Destination"].startswith("/run/secrets/"):
                private_copy(Path(mount["Source"]), key_backup / Path(mount["Destination"]).name)
        runtime = root / ("staging-runtime.env" if environment == "staging" else "runtime.env")
        private_copy(runtime, key_backup / "runtime.env")
        private_copy(root / "operations.json", key_backup / "operations.json")
        if not (key_backup / "keyring").is_file():
            raise RuntimeError("Keyring was not backed up")
        print("Stopping only the selected FreeSSL instance for a consistent backup", flush=True)
        stopped = True
        downtime = time.monotonic()
        docker("stop", "--time", "90", name)
        counts, hashes = fingerprint(database)
        # Match the service UID when reading its private database. The work
        # directory is accessible inside this one mount; its host parent stays
        # root-only. No DAC-bypass capability is granted to the helper.
        work = db_root / (tag + ".work")
        work.mkdir(mode=0o700)
        os.chown(work, 65532, 65532)
        result = docker(*common, "--user", "65532:65532",
                        "--mount", "type=volume,src=" + volume + ",dst=/data",
                        "--mount", "type=bind,src=" + str(work) + ",dst=/backups",
                        image, "backup", "/data/freessl.sqlite", "/backups/snapshot")
        if "Created private database backup" not in result.stdout:
            raise RuntimeError("Backup command did not confirm completion")
        os.rename(work / "snapshot", db_backup)
        os.chown(db_backup, 0, 0)
        for path in db_backup.iterdir():
            os.chown(path, 0, 0)
            os.chmod(path, 0o600)
        work.rmdir()
        if fingerprint(db_backup / "freessl.sqlite") != (counts, hashes):
            raise RuntimeError("Backup differs from the stopped database")
        report["tableCounts"], report["logicalSHA256"] = counts, hashes
        report["databaseBackupComplete"] = True
    finally:
        if stopped:
            docker("start", name)
            health(origin)
            report["serviceRecovered"] = True
            report["downtimeSeconds"] = round(time.monotonic() - downtime, 2)
        write_json(report_path, report)
    verify_volume = "cloudfn-freessl-restore-check-" + secrets.token_hex(5)
    verify_container = "cloudfn-freessl-restore-runtime-" + secrets.token_hex(5)
    verify_secrets = key_root / (tag + ".restore-check")
    runtime_started = False
    docker("volume", "create", verify_volume)
    try:
        result = docker(*common, "--user", "0:0", "--mount", "type=volume,src=" + verify_volume + ",dst=/restore",
                        "--mount", "type=bind,src=" + str(db_backup) + ",dst=/backup,readonly",
                        "--mount", "type=bind,src=" + str(key_backup / "keyring") + ",dst=/run/secrets/keyring,readonly",
                        image, "restore", "/backup", "/restore/freessl.sqlite", "/run/secrets/keyring")
        if "Restored and verified encrypted records" not in result.stdout:
            raise RuntimeError("Restore command did not verify encrypted records")
        restored_mount = json.loads(docker("volume", "inspect", verify_volume).stdout)[0]["Mountpoint"]
        if fingerprint(Path(restored_mount) / "freessl.sqlite") != (counts, hashes):
            raise RuntimeError("Restored data does not match the source")
        report["restoreVerified"], report["encryptedRecordsVerified"] = True, True
        # Restore runs as root into a new volume. Reapply the runtime UID to
        # recovered files before starting the unprivileged service. Keep the
        # original backup files root-owned and unchanged.
        restored = Path(restored_mount)
        os.chown(restored, 65532, 65532)
        os.chmod(restored, 0o700)
        for path in restored.iterdir():
            if not path.is_file() or path.is_symlink():
                raise RuntimeError("Unexpected file in the restored volume")
            os.chown(path, 65532, 65532)
            os.chmod(path, 0o600)
        verify_secrets.mkdir(mode=0o700)
        mounts = []
        for mount in current["Mounts"]:
            if mount["Destination"].startswith("/run/secrets/"):
                filename = Path(mount["Destination"]).name
                copy = verify_secrets / filename
                private_copy(key_backup / filename, copy)
                os.chown(copy, 65532, 65532)
                mounts += ["--mount", "type=bind,src=" + str(copy) + ",dst=" + mount["Destination"] + ",readonly"]
        docker(*common, "--detach", "--name", verify_container, "--user", "65532:65532",
               "--env-file", str(key_backup / "runtime.env"),
               "--mount", "type=volume,src=" + verify_volume + ",dst=/data", *mounts, image)
        runtime_started = True
        deadline = time.monotonic() + 45
        while True:
            result = docker("exec", verify_container, "/app/freessl", "health", check=False)
            if result.returncode == 0:
                break
            live = docker("inspect", verify_container, check=False)
            if live.returncode or not json.loads(live.stdout)[0]["State"]["Running"]:
                raise RuntimeError("Restored runtime exited before becoming healthy")
            if time.monotonic() >= deadline:
                raise RuntimeError("Restored runtime health check timed out")
            time.sleep(.5)
        report.update(restoredServiceHealthy=True, restoreRuntimeUID=65532,
                      restoreNetworkDisabled=True, onlyBackedUpSecretsUsed=True)
        report["passed"] = True
        report["finishedAt"] = datetime.datetime.now(datetime.timezone.utc).isoformat()
        write_json(report_path, report)
    finally:
        if runtime_started:
            docker("stop", "--time", "30", verify_container, check=False)
            docker("rm", "--force", verify_container, check=False)
        docker("volume", "rm", verify_volume)
        if verify_secrets.exists():
            shutil.rmtree(verify_secrets)
    print(json.dumps({"passed": True, "report": str(report_path), "databaseBackup": str(db_backup),
                      "secretBackup": str(key_backup), "serviceRecovered": True, "restoreVerified": True}), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("environment", choices=["staging", "production"])
    args = parser.parse_args()
    try:
        run(args.environment)
    except Exception:
        print("FreeSSL backup failed; inspect private backup reports and service health", flush=True)
        raise SystemExit(1)
