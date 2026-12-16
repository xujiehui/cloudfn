package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	"golang.org/x/net/publicsuffix"
)

func nullable(s string) any {
	if s == "" {
		return nil
	}
	return s
}

// In-flight orders reserve capacity. Failed and expired requests do not consume
// valid-certificate slots forever; reactivating them must reserve a slot again.
func (a *App) certificateCapacity(tx *sql.Tx, user, exclude string) bool {
	query := " FROM certificates c WHERE c.id<>? AND c.status!='revoked' AND (EXISTS(SELECT 1 FROM versions v WHERE v.id=c.latest_version AND v.certificate_id=c.id AND v.revoked=0 AND v.not_after>?) OR EXISTS(SELECT 1 FROM jobs j WHERE j.certificate_id=c.id AND j.kind IN ('issue','reissue','renew') AND j.status IN ('queued','running','waiting_dns')))"
	var total, mine int
	if err := tx.QueryRow("SELECT count(*)"+query, exclude, stamp(a.now())).Scan(&total); err != nil {
		return false
	}
	if err := tx.QueryRow("SELECT count(*)"+query+" AND c.user_id=?", exclude, stamp(a.now()), user).Scan(&mine); err != nil {
		return false
	}
	return total < a.cfg.MaxCertificates && mine < 10
}
func (a *App) orderBudget(tx *sql.Tx, user string, domains []string) bool {
	if !a.takeRate(tx, "user-orders:"+user, 24*time.Hour, 3) {
		return false
	}
	registered := map[string]bool{}
	for _, d := range domains {
		base, e := publicsuffix.EffectiveTLDPlusOne(strings.TrimPrefix(d, "*."))
		if e != nil {
			return false
		}
		registered[base] = true
	}
	for base := range registered {
		if !a.takeRate(tx, "new-domain-orders:"+base, 7*24*time.Hour, 30) {
			return false
		}
	}
	return true
}
func (a *App) enqueue(user, cert, credential, kind, idem string) (string, error) {
	if len(idem) > 100 {
		return "", errors.New("请求标识过长")
	}
	tx, err := a.db.Begin()
	if err != nil {
		return "", errors.New("数据库暂忙")
	}
	defer rollback(tx)
	if idem != "" {
		var key, previousKind string
		var previousCert, previousCredential sql.NullString
		if tx.QueryRow("SELECT id,kind,certificate_id,credential_id FROM jobs WHERE user_id=? AND idempotency_key=?", user, idem).Scan(&key, &previousKind, &previousCert, &previousCredential) == nil {
			if previousKind == kind && previousCert.String == cert && previousCredential.String == credential {
				return key, nil
			}
			return "", errors.New("请求标识已用于其他操作")
		}
	}
	if kind == "reissue" {
		if !a.certificateCapacity(tx, user, cert) {
			return "", errors.New("达到有效证书及待签发申请数量上限")
		}
		var domains string
		if err = tx.QueryRow("SELECT domains FROM certificates WHERE id=? AND user_id=?", cert, user).Scan(&domains); err != nil {
			return "", errors.New("证书不存在")
		}
		var ds []string
		if json.Unmarshal([]byte(domains), &ds) != nil || !a.orderBudget(tx, user, ds) {
			return "", errors.New("达到每日新签或域名申请限额")
		}
	}
	if kind == "validate" {
		if !a.takeRate(tx, "credential-tests:"+user, time.Hour, 10) {
			return "", errors.New("授权测试过于频繁")
		}
		var active int
		_ = tx.QueryRow("SELECT count(*) FROM jobs WHERE credential_id=? AND status IN ('queued','running')", credential).Scan(&active)
		if active > 0 {
			return "", errors.New("授权测试已经在排队或执行中")
		}
	}
	key := id()
	_, err = tx.Exec("INSERT INTO jobs(id,user_id,certificate_id,credential_id,kind,next_at,created_at,idempotency_key) VALUES(?,?,?,?,?,?,?,?)", key, user, nullable(cert), nullable(credential), kind, stamp(a.now()), stamp(a.now()), nullable(idem))
	if err != nil {
		return "", errors.New("已有任务正在执行")
	}
	if err = tx.Commit(); err != nil {
		return "", errors.New("任务未保存")
	}
	return key, nil
}
func (a *App) stage(job, stage string) {
	_, _ = a.db.Exec("UPDATE jobs SET stage=? WHERE id=? AND status='running'", stage, job)
}
func (a *App) claim() (Job, error) {
	tx, err := a.db.Begin()
	if err != nil {
		return Job{}, err
	}
	defer rollback(tx)
	j, err := scanJob(tx.QueryRow("SELECT "+jobColumns+" FROM jobs WHERE status='queued' AND next_at<=? AND user_id IN (SELECT id FROM users WHERE disabled=0) ORDER BY CASE kind WHEN 'renew' THEN 0 WHEN 'revoke' THEN 1 ELSE 2 END,created_at LIMIT 1", stamp(a.now())))
	if err != nil {
		return j, err
	}
	_, err = tx.Exec("UPDATE jobs SET status='running',stage='准备任务',attempts=attempts+1,lease_until=? WHERE id=? AND status='queued'", stamp(a.now().Add(90*time.Second)), j.ID)
	if err != nil {
		return j, err
	}
	if err = tx.Commit(); err != nil {
		return j, err
	}
	j.Attempts++
	j.Status = "running"
	return j, nil
}
func (a *App) lockZones(j Job, zones []string) error {
	names := make([]string, 0, len(zones))
	for _, zone := range zones {
		names = append(names, "zone:"+zone)
	}
	return a.lockNames(j, names)
}

func (a *App) lockNames(j Job, names []string) error {
	sort.Strings(names)
	tx, err := a.db.Begin()
	if err != nil {
		return err
	}
	defer rollback(tx)
	_, err = tx.Exec("DELETE FROM locks WHERE expires_at<=?", stamp(a.now()))
	if err != nil {
		return err
	}
	seen := map[string]bool{}
	for _, name := range names {
		if seen[name] {
			continue
		}
		seen[name] = true
		res, e := tx.Exec("INSERT INTO locks VALUES(?,?,?) ON CONFLICT(name) DO UPDATE SET expires_at=excluded.expires_at WHERE locks.job_id=excluded.job_id", name, j.ID, stamp(a.now().Add(90*time.Second)))
		if e != nil {
			return e
		}
		if n, e := res.RowsAffected(); e != nil || n != 1 {
			return &IssueError{Code: "zone_busy", Message: "同一 DNS 区域的验证任务正在执行，稍后自动重试", Retry: true, After: time.Minute}
		}
	}
	return tx.Commit()
}
func (a *App) cancelForCredential(key string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	for job, cancel := range a.running {
		var n int
		_ = a.db.QueryRow("SELECT count(*) FROM jobs j WHERE j.id=? AND (j.credential_id=? OR j.certificate_id IN (SELECT certificate_id FROM bindings WHERE credential_id=?))", job, key, key).Scan(&n)
		if n > 0 {
			cancel()
		}
	}
}
func (a *App) background(ctx context.Context) {
	// The OS lock guarantees there is no surviving worker from an earlier process.
	_, _ = a.db.Exec("UPDATE jobs SET status='queued',stage='进程重启，等待清理和恢复',lease_until=0 WHERE status='running'")
	_, _ = a.db.Exec("DELETE FROM locks")
	var wg sync.WaitGroup
	for i := 0; i < a.cfg.Workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			tick := time.NewTicker(time.Second)
			defer tick.Stop()
			for {
				if ctx.Err() != nil {
					return
				}
				j, e := a.claim()
				if e == nil {
					a.runJob(ctx, j)
					continue
				}
				select {
				case <-ctx.Done():
					return
				case <-tick.C:
				case <-a.wake:
				}
			}
		}()
	}
	scheduler := time.NewTicker(30 * time.Second)
	defer scheduler.Stop()
	a.schedule(ctx)
	for {
		select {
		case <-ctx.Done():
			wg.Wait()
			return
		case <-scheduler.C:
			a.schedule(ctx)
		}
	}
}
func (a *App) runJob(parent context.Context, j Job) {
	ctx, cancel := context.WithTimeout(parent, 20*time.Minute)
	a.mu.Lock()
	a.running[j.ID] = cancel
	a.mu.Unlock()
	done := make(chan struct{})
	go func() {
		ticker := time.NewTicker(15 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-done:
				return
			case <-ctx.Done():
				return
			case <-ticker.C:
				_, _ = a.db.Exec("UPDATE jobs SET lease_until=? WHERE id=? AND status='running'", stamp(a.now().Add(90*time.Second)), j.ID)
				_, _ = a.db.Exec("UPDATE locks SET expires_at=? WHERE job_id=?", stamp(a.now().Add(90*time.Second)), j.ID)
			}
		}
	}()
	defer func() {
		close(done)
		cancel()
		a.mu.Lock()
		delete(a.running, j.ID)
		a.mu.Unlock()
		_, _ = a.db.Exec("DELETE FROM locks WHERE job_id=?", j.ID)
	}()
	err := a.perform(ctx, j)
	cleanupCtx, cleanupCancel := context.WithTimeout(context.Background(), 45*time.Second)
	cleanupErr := a.cleanupJob(cleanupCtx, j.ID)
	cleanupCancel()
	if cleanupErr != nil {
		a.notice(j.UserID, "cleanup:"+j.ID, "域名验证记录需要处理", "任务 "+j.ID+" 的 DNS 验证记录尚未清理成功，平台将继续重试。请检查 DNS 授权是否仍有效。")
	}
	var waiting *manualWaiting
	var cnameWait *cnameWaiting
	if errors.As(err, &cnameWait) {
		waiting = &manualWaiting{Message: cnameWait.Message}
	}
	if (waiting != nil || errors.As(err, &waiting)) && parent.Err() == nil && ctx.Err() == nil {
		waitStage := "等待手动添加 TXT"
		if cnameWait != nil {
			waitStage = "等待配置 CNAME 委托"
		}
		_, _ = a.db.Exec("UPDATE jobs SET status='waiting_dns',stage=?,error=?,lease_until=0,attempts=max(attempts-1,0) WHERE id=?", waitStage, waiting.Message, j.ID)
		_, _ = a.db.Exec("UPDATE certificates SET status=CASE WHEN latest_version IS NULL THEN 'waiting_dns' ELSE status END,error=? WHERE id=?", waiting.Message, j.CertificateID.String)
		return
	}
	if err == nil {
		_, _ = a.db.Exec("UPDATE jobs SET status='succeeded',stage='已完成',error='',finished_at=?,lease_until=0 WHERE id=?", stamp(a.now()), j.ID)
		a.audit(j.UserID, j.Kind+"_succeeded", j.ID)
		return
	}
	failure := safeIssueError(err)
	if parent.Err() != nil {
		_, _ = a.db.Exec("UPDATE jobs SET status='queued',stage='服务重启后继续',next_at=?,lease_until=0 WHERE id=?", stamp(a.now().Add(time.Minute)), j.ID)
		return
	}
	var disabled bool
	_ = a.db.QueryRow("SELECT disabled FROM users WHERE id=?", j.UserID).Scan(&disabled)
	if disabled {
		failure = &IssueError{Code: "account_disabled", Message: "账户已停用"}
	} else if errors.Is(ctx.Err(), context.Canceled) {
		var revoked int
		_ = a.db.QueryRow("SELECT count(*) FROM credentials WHERE disabled=1 AND (id=? OR id IN (SELECT credential_id FROM bindings WHERE certificate_id=?))", j.CredentialID.String, j.CertificateID.String).Scan(&revoked)
		var delegationRevoked int
		_ = a.db.QueryRow("SELECT count(*) FROM delegations WHERE disabled=1 AND (id=? OR id IN (SELECT delegation_id FROM delegation_bindings WHERE certificate_id=?))", j.DelegationID.String, j.CertificateID.String).Scan(&delegationRevoked)
		if delegationRevoked > 0 {
			failure = &IssueError{Code: "delegation_revoked", Message: "CNAME 委托已撤销，本次任务已停止"}
		} else if revoked == 0 {
			failure = &IssueError{Code: "credential_updated", Message: "DNS 授权已更新，将使用新凭据重试", Retry: true, After: time.Minute}
		}
	}
	if failure.Retry && j.Attempts < 5 {
		delay := time.Duration(1<<min(j.Attempts, 6)) * time.Minute
		if failure.After > delay {
			delay = failure.After
		}
		_, _ = a.db.Exec("UPDATE jobs SET status='queued',stage='稍后自动重试',error=?,next_at=?,lease_until=0 WHERE id=?", failure.Message, stamp(a.now().Add(delay)), j.ID)
	} else {
		_, _ = a.db.Exec("UPDATE jobs SET status='failed',stage='需要处理',error=?,finished_at=?,lease_until=0 WHERE id=?", failure.Message, stamp(a.now()), j.ID)
	}
	if j.CertificateID.Valid {
		_, _ = a.db.Exec("UPDATE certificates SET error=?,retry_after=?,status=CASE WHEN latest_version IS NULL THEN 'failed' ELSE status END WHERE id=?", failure.Message, stamp(a.now().Add(24*time.Hour)), j.CertificateID.String)
	}
	if j.CredentialID.Valid {
		_, _ = a.db.Exec("UPDATE credentials SET status='error',error=? WHERE id=?", failure.Message, j.CredentialID.String)
	}
	if j.DelegationID.Valid {
		_, _ = a.db.Exec("UPDATE delegations SET status='error',error=? WHERE id=? AND disabled=0", failure.Message, j.DelegationID.String)
	}
	a.notice(j.UserID, "failure:"+j.ID, "证书任务需要处理", failure.Message+"\n\n打开 "+a.cfg.Origin+" 查看任务 "+j.ID+"。已有证书仍保留。")
	a.audit(j.UserID, j.Kind+"_failed:"+failure.Code, j.ID)
}
func (a *App) perform(ctx context.Context, j Job) error {
	if err := a.cleanupJob(ctx, j.ID); err != nil {
		return &IssueError{Code: "cleanup_pending", Message: "上次验证记录清理尚未完成，请检查 DNS 授权", Retry: true}
	}
	var disabled bool
	if err := a.db.QueryRow("SELECT disabled FROM users WHERE id=?", j.UserID).Scan(&disabled); err != nil || disabled {
		return &IssueError{Code: "account_disabled", Message: "账户不可用"}
	}
	if j.Kind == "validate_delegation" {
		return a.validateDelegationJob(ctx, j)
	}
	if j.Kind == "validate" {
		c, err := a.credential(j.UserID, j.CredentialID.String)
		if err != nil || c.Disabled {
			return &IssueError{Code: "credential_disabled", Message: "DNS 授权已停用"}
		}
		if err = a.lockZones(j, []string{c.Zone}); err != nil {
			return err
		}
		if err = a.checkCredential(ctx, j, c); err != nil {
			return err
		}
		_, err = a.db.Exec("UPDATE credentials SET status='verified',error='' WHERE id=? AND disabled=0", c.ID)
		return err
	}
	c, err := a.certificate(j.UserID, j.CertificateID.String)
	if err != nil {
		return err
	}
	if j.Kind == "renew" && (!c.AutoRenew || c.Status == "revoked") {
		return &IssueError{Code: "renew_disabled", Message: "自动续期已关闭或证书已吊销"}
	}
	if j.Kind == "revoke" {
		return a.revokeCertificate(ctx, j, c)
	}
	// Also reject legacy requests accepted before the API gained this check.
	if err = validateDomainSet(c.Domains); err != nil {
		return err
	}
	tx, err := a.db.Begin()
	if err != nil {
		return err
	}
	capacity := a.certificateCapacity(tx, j.UserID, c.ID)
	rollback(tx)
	if !capacity {
		return &IssueError{Code: "certificate_quota", Message: "有效证书及排队申请已达到上限，请释放名额后重试", Retry: true, After: time.Hour}
	}
	if c.ValidationMethod == "manual_dns" {
		if j.Kind == "renew" {
			return &IssueError{Code: "manual_renewal_required", Message: "手动 DNS 验证需要重新申请并添加 TXT"}
		}
		var completed string
		if a.db.QueryRow("SELECT completed_version FROM manual_orders WHERE job_id=?", j.ID).Scan(&completed) == nil && completed != "" {
			return nil
		}
		material, err := a.issueManual(ctx, j, c)
		if err != nil {
			return err
		}
		return a.saveIssued(ctx, j, c, material, nil)
	}
	if c.ValidationMethod == "cname" {
		if err = a.prepareDelegated(ctx, j, c); err != nil {
			return err
		}
		tx, err = a.db.Begin()
		if err != nil {
			return err
		}
		if !a.takeRate(tx, "ca-orders:"+a.cfg.Environment, 3*time.Hour, 200) {
			rollback(tx)
			return &IssueError{Code: "ca_budget", Message: "平台正在分批签发，请稍后重试", Retry: true, After: time.Hour}
		}
		if err = tx.Commit(); err != nil {
			return err
		}
		a.stage(j.ID, "CNAME 委托已确认，自动验证并签发")
		material, err := a.issuer.Issue(ctx, j, c, nil)
		if err != nil {
			return err
		}
		return a.saveIssued(ctx, j, c, material, nil)
	}
	creds := map[string]Credential{}
	zones := []string{}
	for _, b := range c.Bindings {
		d, e := a.credential(j.UserID, b.CredentialID)
		if e != nil || d.Disabled || !inZone(b.Domain, d.Zone) {
			return &IssueError{Code: "credential_disabled", Message: "DNS 授权已停用或不覆盖域名"}
		}
		creds[d.ID] = d
		zones = append(zones, d.Zone)
	}
	if err = a.lockZones(j, zones); err != nil {
		return err
	}
	a.stage(j.ID, "检查 DNS 写入权限")
	checked := map[string]bool{}
	for _, binding := range c.Bindings {
		domain := strings.TrimPrefix(binding.Domain, "*.")
		if checked[domain] {
			continue
		}
		checked[domain] = true
		if err = a.proveCredential(ctx, j, creds[binding.CredentialID], domain); err != nil {
			return err
		}
	}
	// Do not overlap recovery records from failed jobs in the same zones.
	for _, d := range creds {
		var pending int
		_ = a.db.QueryRow("SELECT count(*) FROM dns_journal WHERE credential_id=? AND cleaned=0 AND job_id<>?", d.ID, j.ID).Scan(&pending)
		if pending > 0 {
			return &IssueError{Code: "cleanup_pending", Message: "该 DNS 授权有待清理的验证记录", Retry: true}
		}
	}
	tx, err = a.db.Begin()
	if err != nil {
		return err
	}
	if !a.takeRate(tx, "ca-orders:"+a.cfg.Environment, 3*time.Hour, 200) {
		rollback(tx)
		return &IssueError{Code: "ca_budget", Message: "平台正在分批签发，请稍后重试", Retry: true, After: time.Hour}
	}
	if err = tx.Commit(); err != nil {
		return err
	}
	a.stage(j.ID, "验证域名并申请证书")
	material, err := a.issuer.Issue(ctx, j, c, creds)
	if err != nil {
		return err
	}
	return a.saveIssued(ctx, j, c, material, creds)
}

func (a *App) saveIssued(ctx context.Context, j Job, c Certificate, material Material, creds map[string]Credential) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	leaf, err := validateMaterial(material, c.Domains)
	if err != nil {
		return &IssueError{Code: "invalid_certificate", Message: "CA 返回的证书未通过完整性检查"}
	}
	version := id()
	sealed, err := a.vault.seal("version:"+j.UserID+":"+version, []byte(jsonText(material)))
	if err != nil {
		return err
	}
	tx, err := a.db.Begin()
	if err != nil {
		return err
	}
	defer rollback(tx)
	var disabled bool
	if err = tx.QueryRow("SELECT disabled FROM users WHERE id=?", j.UserID).Scan(&disabled); err != nil || disabled {
		return &IssueError{Code: "account_disabled", Message: "账户已停用"}
	}
	if c.ValidationMethod == "cname" {
		for _, d := range c.Delegations {
			var disabled bool
			var target string
			if err = tx.QueryRow("SELECT disabled,target FROM delegations WHERE id=? AND user_id=?", d.ID, j.UserID).Scan(&disabled, &target); err != nil || disabled || target != d.Target {
				return &IssueError{Code: "delegation_revoked", Message: "CNAME 委托已撤销或更换，本次签发已停止"}
			}
		}
	}
	for _, d := range creds {
		var current []byte
		if err = tx.QueryRow("SELECT disabled,sealed FROM credentials WHERE id=?", d.ID).Scan(&disabled, &current); err != nil || disabled || string(current) != string(d.Sealed) {
			return &IssueError{Code: "credential_disabled", Message: "DNS 授权已停用"}
		}
	}
	_, err = tx.Exec("INSERT INTO versions(id,certificate_id,sealed,not_before,not_after,serial,created_at) VALUES(?,?,?,?,?,?,?)", version, c.ID, sealed, stamp(leaf.NotBefore), stamp(leaf.NotAfter), leaf.SerialNumber.String(), stamp(a.now()))
	if err == nil && c.ValidationMethod == "manual_dns" {
		_, err = tx.Exec("UPDATE manual_orders SET completed_version=? WHERE job_id=?", version, j.ID)
	}
	renew := fallbackRenewal(leaf.NotBefore, leaf.NotAfter)
	if err == nil {
		_, err = tx.Exec("UPDATE certificates SET latest_version=?,status='issued',error='',retry_after=0,renew_at=?,ari_check_at=0 WHERE id=?", version, stamp(renew), c.ID)
	}
	if err != nil {
		return err
	}
	if err = tx.Commit(); err != nil {
		return err
	}
	renewalMessage := "平台自动续期不会更新你的服务器。"
	if c.ValidationMethod == "manual_dns" {
		renewalMessage = "本证书使用手动 DNS 验证，到期前请重新申请并添加新的 TXT。签发完成后可删除本次添加的 TXT，请保留其他记录。"
		// The certificate version now owns the encrypted private key. Keep only
		// the public TXT instructions for the user's exact-record cleanup.
		a.clearManualKey(j.ID)
	}
	a.notice(j.UserID, "issued:"+version, "证书已签发，请下载安装", strings.Join(c.Domains, ", ")+" 的证书已签发。\n\n"+renewalMessage+"请登录下载并安装新的完整证书链和配套私钥。\n"+a.cfg.Origin)
	return nil
}
func fallbackRenewal(before, after time.Time) time.Time { return before.Add(after.Sub(before) * 2 / 3) }
func (a *App) material(user, version string) (Material, error) {
	var m Material
	var sealed []byte
	err := a.db.QueryRow("SELECT sealed FROM versions WHERE id=?", version).Scan(&sealed)
	if err != nil {
		return m, err
	}
	b, err := a.vault.open("version:"+user+":"+version, sealed)
	if err != nil {
		return m, err
	}
	err = json.Unmarshal(b, &m)
	return m, err
}
func (a *App) revokeCertificate(ctx context.Context, j Job, c Certificate) error {
	// Revoke every version: previously downloaded versions remain usable otherwise.
	for _, v := range c.Versions {
		if v.Revoked {
			continue
		}
		m, e := a.material(j.UserID, v.ID)
		if e != nil {
			return e
		}
		if e = a.issuer.Revoke(ctx, m); e != nil {
			return e
		}
		if _, e = a.db.Exec("UPDATE versions SET revoked=1 WHERE id=?", v.ID); e != nil {
			return e
		}
	}
	_, err := a.db.Exec("UPDATE certificates SET status='revoked',auto_renew=0,error='' WHERE id=?", c.ID)
	return err
}
func (a *App) schedule(ctx context.Context) {
	now := stamp(a.now())
	a.expireManualOrders()
	a.expireDelegationWaits()
	rows, err := a.db.Query("SELECT c.id,c.user_id,c.latest_version,c.renew_at,c.ari_check_at FROM certificates c JOIN users u ON u.id=c.user_id WHERE c.status='issued' AND c.auto_renew=1 AND u.disabled=0 AND c.retry_after<=?", now)
	if err != nil {
		return
	}
	type due struct {
		id, user, version string
		renew, check      int64
	}
	items := []due{}
	for rows.Next() {
		var d due
		if rows.Scan(&d.id, &d.user, &d.version, &d.renew, &d.check) == nil {
			items = append(items, d)
		}
	}
	rows.Close()
	for _, d := range items {
		if ctx.Err() != nil {
			return
		}
		if d.check <= now {
			m, e := a.material(d.user, d.version)
			if e == nil {
				ariCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
				at, recheck, e := a.issuer.Renewal(ariCtx, m)
				cancel()
				if e == nil && !at.IsZero() {
					d.renew = stamp(at)
					_, _ = a.db.Exec("UPDATE certificates SET renew_at=? WHERE id=?", d.renew, d.id)
				}
				if recheck.IsZero() {
					recheck = a.now().Add(6 * time.Hour)
				}
				_, _ = a.db.Exec("UPDATE certificates SET ari_check_at=? WHERE id=?", stamp(recheck), d.id)
			}
		}
		if d.renew <= now {
			_, _ = a.enqueue(d.user, d.id, "", "renew", "")
		}
	}
	// Notices refer to the certificate managed here, not a remotely installed copy.
	rows, err = a.db.Query("SELECT c.id,c.user_id,c.domains,v.id,v.not_after,c.validation_method FROM certificates c JOIN versions v ON v.id=c.latest_version JOIN users u ON u.id=c.user_id WHERE c.status='issued' AND u.disabled=0 AND v.not_after<?", now+7*86400)
	if err == nil {
		type expiry struct {
			id, user, domains, version, method string
			at                                 int64
		}
		out := []expiry{}
		for rows.Next() {
			var e expiry
			if rows.Scan(&e.id, &e.user, &e.domains, &e.version, &e.at, &e.method) == nil {
				out = append(out, e)
			}
		}
		rows.Close()
		for _, e := range out {
			threshold := 7
			if e.at-now < 3*86400 {
				threshold = 3
			}
			if e.at-now < 86400 {
				threshold = 1
			}
			action := "请检查续期状态。"
			if e.method == "manual_dns" {
				action = "此证书使用手动 DNS 验证，请重新签发、添加新的 TXT，并下载安装新证书。"
			}
			a.notice(e.user, fmt.Sprintf("expiry:%s:%d", e.version, threshold), "证书临期提醒", e.domains+" 的平台证书即将到期，"+action+"平台无法确认你服务器上已安装的证书。\n"+a.cfg.Origin)
		}
	}
	a.cleanupOrphans(ctx)
	a.deliverNotices(ctx)
	_, _ = a.db.Exec("DELETE FROM rate_events WHERE at<?", now-8*86400)
	_, _ = a.db.Exec("DELETE FROM codes WHERE expires_at<?", now)
	_, _ = a.db.Exec("DELETE FROM sessions WHERE expires_at<?", now)
	// Keep audit/versions; prune only completed DNS journals after a week.
	_, _ = a.db.Exec("DELETE FROM dns_journal WHERE cleaned=1 AND created_at<?", now-7*86400)
	a.signal()
}
func (a *App) deliverNotices(ctx context.Context) {
	rows, e := a.db.Query("SELECT n.id,u.email,n.subject,n.body,n.attempts FROM notices n JOIN users u ON u.id=n.user_id WHERE n.status='queued' AND n.next_at<=? AND u.disabled=0 LIMIT 10", stamp(a.now()))
	if e != nil {
		return
	}
	type item struct {
		id, email, subject, body string
		attempts                 int
	}
	items := []item{}
	for rows.Next() {
		var n item
		if rows.Scan(&n.id, &n.email, &n.subject, &n.body, &n.attempts) == nil {
			items = append(items, n)
		}
	}
	rows.Close()
	for _, n := range items {
		if ctx.Err() != nil {
			return
		}
		e = a.mailer.Send(ctx, n.email, n.subject, n.body)
		if e == nil {
			_, _ = a.db.Exec("UPDATE notices SET status='sent' WHERE id=?", n.id)
		} else {
			state := "queued"
			if n.attempts >= 7 {
				state = "failed"
			}
			_, _ = a.db.Exec("UPDATE notices SET status=?,attempts=attempts+1,next_at=? WHERE id=?", state, stamp(a.now().Add(time.Duration(1<<min(n.attempts, 8))*time.Minute)), n.id)
		}
	}
}
