package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"regexp"
	"strings"
	"time"

	"github.com/go-acme/lego/v5/challenge"
	"github.com/go-acme/lego/v5/challenge/dns01"
	"github.com/miekg/dns"
)

// Only the operator supplies this credential. It is never a user credential or
// accepted from HTTP. All writes are restricted to random targets in Zone.
type delegationConfig struct {
	Zone       string
	Credential Credential
}

type DNSDelegation struct {
	ID         string `json:"id"`
	Domain     string `json:"domain"`
	Name       string `json:"name"`
	Target     string `json:"target"`
	Status     string `json:"status"`
	Error      string `json:"error"`
	Disabled   bool   `json:"disabled"`
	VerifiedAt int64  `json:"verifiedAt"`
	UserID     string `json:"-"`
}

const delegationColumns = "id,user_id,domain,target,status,error,disabled,verified_at"

func scanDelegation(row interface{ Scan(...any) error }) (DNSDelegation, error) {
	var d DNSDelegation
	err := row.Scan(&d.ID, &d.UserID, &d.Domain, &d.Target, &d.Status, &d.Error, &d.Disabled, &d.VerifiedAt)
	d.Name = "_acme-challenge." + d.Domain + "."
	return d, err
}

func (a *App) loadDelegation(path string) error {
	if path == "" {
		return nil
	}
	st, err := os.Stat(path)
	if err != nil || !st.Mode().IsRegular() || st.Mode().Perm()&0077 != 0 || st.Size() > 32<<10 {
		return errors.New("delegation credential must be a private file of at most 32 KiB")
	}
	f, err := os.Open(path)
	if err != nil {
		return errors.New("could not read delegation credential")
	}
	defer f.Close()
	var in struct {
		Provider       string            `json:"provider"`
		Zone           string            `json:"zone"`
		DelegationZone string            `json:"delegationZone"`
		Secrets        map[string]string `json:"secrets"`
	}
	dec := json.NewDecoder(f)
	dec.DisallowUnknownFields()
	if dec.Decode(&in) != nil {
		return errors.New("invalid delegation credential file")
	}
	var extra any
	if dec.Decode(&extra) != io.EOF {
		return errors.New("invalid delegation credential file")
	}
	zone, e := normalizeDomain(in.Zone, false)
	suffix, e2 := normalizeDomain(in.DelegationZone, false)
	if e != nil || e2 != nil || suffix == zone || !inZone(suffix, zone) || !validateSecrets(in.Provider, in.Secrets) || len(suffix) > 160 {
		return errors.New("delegation requires valid DNS credentials and a dedicated subdomain inside the provider zone")
	}
	c := Credential{ID: "platform-delegation", UserID: "platform", Provider: in.Provider, Zone: zone}
	c.Sealed, err = a.vault.seal("credential:"+c.UserID+":"+c.ID, []byte(jsonText(in.Secrets)))
	if err != nil {
		return err
	}
	a.delegation = &delegationConfig{Zone: suffix, Credential: c}
	return nil
}

func (a *App) validDelegationTarget(d DNSDelegation) bool {
	if a.delegation == nil {
		return false
	}
	return regexp.MustCompile(`^_acme-challenge\.[a-f0-9]{32}\.` + regexp.QuoteMeta(a.delegation.Zone) + `\.$`).MatchString(d.Target)
}

func (a *App) ensureDelegation(tx *sql.Tx, owner, domain string) (DNSDelegation, error) {
	if a.delegation == nil || inZone(domain, a.delegation.Zone) {
		return DNSDelegation{}, errors.New("delegation unavailable for this domain")
	}
	d, err := scanDelegation(tx.QueryRow("SELECT "+delegationColumns+" FROM delegations WHERE user_id=? AND domain=? AND disabled=0", owner, domain))
	if err == nil {
		if !a.validDelegationTarget(d) {
			return d, errors.New("delegation zone changed; revoke the previous delegation first")
		}
		return d, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return d, err
	}
	var count int
	if err = tx.QueryRow("SELECT count(*) FROM delegations WHERE user_id=? AND disabled=0", owner).Scan(&count); err != nil || count >= 100 {
		return d, errors.New("delegation quota reached")
	}
	d = DNSDelegation{ID: id(), UserID: owner, Domain: domain, Name: "_acme-challenge." + domain + ".", Target: "_acme-challenge." + id() + "." + a.delegation.Zone + ".", Status: "pending"}
	_, err = tx.Exec("INSERT INTO delegations(id,user_id,domain,target,created_at) VALUES(?,?,?,?,?)", d.ID, owner, domain, d.Target, stamp(a.now()))
	return d, err
}

func (a *App) certificateDelegations(owner, cert string) ([]DNSDelegation, error) {
	rows, err := a.db.Query("SELECT "+delegationColumns+" FROM delegations WHERE user_id=? AND id IN (SELECT delegation_id FROM delegation_bindings WHERE certificate_id=?) ORDER BY domain", owner, cert)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []DNSDelegation{}
	for rows.Next() {
		d, err := scanDelegation(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, d)
	}
	return out, rows.Err()
}

func (a *App) delegationByID(owner, id string) (DNSDelegation, error) {
	return scanDelegation(a.db.QueryRow("SELECT "+delegationColumns+" FROM delegations WHERE id=? AND user_id=?", id, owner))
}

func (a *App) resolveCNAME(ctx context.Context, name string) (string, error) {
	if a.lookupCNAME != nil {
		return a.lookupCNAME(ctx, name)
	}
	config, err := dns.ClientConfigFromFile("/etc/resolv.conf")
	if err != nil {
		return "", errors.New("DNS resolver configuration unavailable")
	}
	msg := new(dns.Msg)
	msg.SetQuestion(canonicalName(name), dns.TypeCNAME)
	for _, server := range config.Servers {
		client := &dns.Client{Timeout: 5 * time.Second}
		reply, _, e := client.ExchangeContext(ctx, msg, net.JoinHostPort(server, config.Port))
		if e == nil && reply.Truncated {
			client.Net = "tcp"
			reply, _, e = client.ExchangeContext(ctx, msg, net.JoinHostPort(server, config.Port))
		}
		if e != nil || reply == nil || (reply.Rcode != dns.RcodeSuccess && reply.Rcode != dns.RcodeNameError) {
			continue
		}
		target := canonicalName(name)
		count := 0
		for _, rr := range reply.Answer {
			if cname, ok := rr.(*dns.CNAME); ok && canonicalName(cname.Hdr.Name) == canonicalName(name) {
				target = canonicalName(cname.Target)
				count++
			}
		}
		if count > 1 {
			return "", errors.New("ambiguous CNAME records")
		}
		return target, nil
	}
	return "", errors.New("DNS CNAME lookup failed")
}

func canonicalName(name string) string { return strings.ToLower(strings.TrimSuffix(name, ".")) + "." }

func (a *App) checkDelegation(ctx context.Context, d DNSDelegation) error {
	current, err := a.delegationByID(d.UserID, d.ID)
	if err != nil || current.Disabled || current.Target != d.Target || !a.validDelegationTarget(d) {
		return &IssueError{Code: "delegation_revoked", Message: "CNAME 委托已撤销或平台验证区不可用，请重新配置委托"}
	}
	// Inspect both ends: the source must point directly to this account's exact random
	// target; the platform target itself must never redirect outside our zone.
	target, err := a.resolveCNAME(ctx, d.Name)
	end, endErr := a.resolveCNAME(ctx, d.Target)
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if err != nil || endErr != nil || canonicalName(target) != d.Target || canonicalName(end) != d.Target {
		message := "未检测到本账户指定的 CNAME 委托，请核对记录名称和目标，等待 DNS 传播后再次检查"
		_, _ = a.db.Exec("UPDATE delegations SET status='error',error=? WHERE id=? AND disabled=0", message, d.ID)
		return &IssueError{Code: "delegation_not_ready", Message: message}
	}
	return nil
}

type cnameWaiting struct{ Message string }

func (e *cnameWaiting) Error() string { return e.Message }

func (a *App) proveDelegation(ctx context.Context, j Job, d DNSDelegation) error {
	if err := a.lockNames(j, []string{"delegation:" + d.ID, "txt:" + d.Name, "txt:" + d.Target}); err != nil {
		return err
	}
	if err := a.checkDelegation(ctx, d); err != nil {
		return err
	}
	synthetic := strings.TrimSuffix(strings.TrimPrefix(d.Target, "_acme-challenge."), ".")
	if info := dns01.GetChallengeInfo(ctx, synthetic, "target-check"); info.EffectiveFQDN != d.Target {
		return &IssueError{Code: "delegation_target_changed", Message: "平台验证记录发生重定向，已停止签发，请联系支持"}
	}
	if err := a.proveCredential(ctx, j, a.delegation.Credential, synthetic); err != nil {
		failure := safeIssueError(err)
		return &IssueError{Code: failure.Code, Message: "平台验证区未能完成 TXT 校验，请稍后重试或联系支持", Retry: failure.Retry, After: failure.After}
	}
	// Cached CA authorizations cannot bypass this fresh DNS proof, including
	// when a previous account's source CNAME has since been removed or replaced.
	if err := a.checkDelegation(ctx, d); err != nil {
		return err
	}
	res, err := a.db.Exec("UPDATE delegations SET status='verified',error='',verified_at=? WHERE id=? AND disabled=0 AND target=?", stamp(a.now()), d.ID, d.Target)
	if err != nil {
		return err
	}
	n, err := res.RowsAffected()
	if err == nil && n != 1 {
		return &IssueError{Code: "delegation_revoked", Message: "CNAME 委托已撤销，本次任务已停止"}
	}
	return err
}

func (a *App) prepareDelegated(ctx context.Context, j Job, c Certificate) error {
	if a.delegation == nil || len(c.Delegations) == 0 {
		return &IssueError{Code: "delegation_unavailable", Message: "CNAME 委托暂不可用，请联系支持"}
	}
	covered := map[string]bool{}
	for _, d := range c.Delegations {
		if d.UserID != c.UserID {
			return &IssueError{Code: "invalid_delegation", Message: "CNAME 委托不属于本账户"}
		}
		covered[d.Domain] = true
	}
	for _, domain := range c.Domains {
		if !covered[strings.TrimPrefix(domain, "*.")] {
			return &IssueError{Code: "invalid_delegation", Message: "部分域名缺少 CNAME 委托，请重新配置"}
		}
	}
	for _, d := range c.Delegations {
		if err := a.checkDelegation(ctx, d); err != nil {
			failure := safeIssueError(err)
			if failure.Code == "delegation_not_ready" && j.Kind != "renew" {
				return &cnameWaiting{Message: failure.Message}
			}
			return err
		}
	}
	a.stage(j.ID, "检查 CNAME 委托与平台 TXT 写入权限")
	for _, d := range c.Delegations {
		if err := a.proveDelegation(ctx, j, d); err != nil {
			return err
		}
	}
	return nil
}

type delegatedDNS struct {
	app     *App
	job     Job
	entries []DNSDelegation
}

func (a *App) challengeRouter(j Job, c Certificate, creds map[string]Credential) (challenge.Provider, error) {
	if c.ValidationMethod == "cname" {
		if a.delegation == nil {
			return nil, &IssueError{Code: "delegation_unavailable", Message: "CNAME 委托暂不可用"}
		}
		return &delegatedDNS{app: a, job: j, entries: c.Delegations}, nil
	}
	return a.newRouter(j, c.Bindings, creds)
}
func (r *delegatedDNS) pick(domain string) (DNSDelegation, error) {
	base := strings.TrimSuffix(strings.TrimPrefix(domain, "*."), ".")
	for _, d := range r.entries {
		if d.Domain == base {
			return d, nil
		}
	}
	return DNSDelegation{}, &IssueError{Code: "invalid_delegation", Message: "域名缺少本账户的 CNAME 委托"}
}
func (*delegatedDNS) Timeout() (time.Duration, time.Duration) {
	return 10 * time.Minute, 5 * time.Second
}
func (r *delegatedDNS) Present(ctx context.Context, domain, token, keyAuth string) error {
	d, err := r.pick(domain)
	if err != nil {
		return err
	}
	if err = r.app.checkDelegation(ctx, d); err != nil {
		return err
	}
	synthetic := strings.TrimSuffix(strings.TrimPrefix(d.Target, "_acme-challenge."), ".")
	if dns01.GetChallengeInfo(ctx, synthetic, keyAuth).EffectiveFQDN != d.Target {
		return &IssueError{Code: "delegation_target_changed", Message: "平台验证区解析发生变化，已停止签发"}
	}
	c := r.app.delegation.Credential
	s, err := r.app.secrets(c)
	if err != nil {
		return err
	}
	p, err := r.app.dnsProvider(c, s)
	if err != nil {
		return &IssueError{Code: "platform_dns_unavailable", Message: "平台验证区暂不可用，请稍后重试"}
	}
	return r.app.present(ctx, r.job, c, p, synthetic, token, keyAuth)
}
func (r *delegatedDNS) CleanUp(ctx context.Context, domain, token, keyAuth string) error {
	d, err := r.pick(domain)
	if err != nil {
		return err
	}
	// Use the pinned platform target, even if the user has removed the source
	// CNAME or revoked the delegation while the CA was processing the request.
	synthetic := strings.TrimSuffix(strings.TrimPrefix(d.Target, "_acme-challenge."), ".")
	return r.app.cleanupMatching(ctx, r.job.ID, synthetic, token, keyAuth)
}

func (a *App) listDelegations(w http.ResponseWriter, r *http.Request) {
	u, ok := a.require(w, r, false)
	if !ok {
		return
	}
	rows, err := a.db.Query("SELECT "+delegationColumns+" FROM delegations WHERE user_id=? ORDER BY created_at DESC", u.ID)
	if err != nil {
		apiError(w, 503, "busy", "读取失败")
		return
	}
	defer rows.Close()
	out := []DNSDelegation{}
	for rows.Next() {
		d, e := scanDelegation(rows)
		if e != nil {
			apiError(w, 503, "busy", "读取失败")
			return
		}
		out = append(out, d)
	}
	if rows.Err() != nil {
		apiError(w, 503, "busy", "读取失败")
		return
	}
	writeJSON(w, 200, out)
}
func (a *App) createDelegation(w http.ResponseWriter, r *http.Request) {
	u, ok := a.require(w, r, false)
	if !ok {
		return
	}
	var in struct {
		Domain string `json:"domain"`
	}
	if !decode(w, r, &in) {
		return
	}
	domain, err := normalizeDomain(in.Domain, true)
	if err != nil {
		apiError(w, 400, "invalid_domain", "请输入有效域名")
		return
	}
	if a.delegation == nil {
		apiError(w, 503, "delegation_unavailable", "CNAME 委托暂未开放")
		return
	}
	tx, err := a.db.Begin()
	if err != nil {
		apiError(w, 503, "busy", "请稍后重试")
		return
	}
	defer rollback(tx)
	if !a.takeRate(tx, "delegation-create:"+u.ID, time.Hour, 20) {
		apiError(w, 429, "rate_limited", "委托配置过于频繁，请稍后重试")
		return
	}
	d, err := a.ensureDelegation(tx, u.ID, strings.TrimPrefix(domain, "*."))
	if err != nil {
		apiError(w, 409, "delegation_conflict", "无法配置委托，请检查域名、委托数量或撤销旧验证区的委托")
		return
	}
	if tx.Commit() != nil {
		apiError(w, 503, "busy", "保存失败")
		return
	}
	a.audit(u.ID, "delegation_created", d.ID)
	writeJSON(w, 201, d)
}
func (a *App) enqueueDelegation(owner, delegationID, idem string) (string, error) {
	if len(idem) > 100 {
		return "", errors.New("请求标识过长")
	}
	tx, err := a.db.Begin()
	if err != nil {
		return "", err
	}
	defer rollback(tx)
	var job, previous string
	if idem != "" && tx.QueryRow("SELECT id,coalesce(delegation_id,'') FROM jobs WHERE user_id=? AND idempotency_key=?", owner, idem).Scan(&job, &previous) == nil {
		if previous == delegationID {
			return job, nil
		}
		return "", errors.New("请求标识已用于其他操作")
	}
	if !a.takeRate(tx, "delegation-check:"+owner, time.Minute, 6) {
		return "", errors.New("检查过于频繁，请稍后重试")
	}
	job = id()
	_, err = tx.Exec("INSERT INTO jobs(id,user_id,delegation_id,kind,next_at,created_at,idempotency_key) VALUES(?,?,?,'validate_delegation',?,?,?)", job, owner, delegationID, stamp(a.now()), stamp(a.now()), nullable(idem))
	if err != nil {
		return "", errors.New("已有委托检查任务，请查看任务进度")
	}
	if err = tx.Commit(); err != nil {
		return "", err
	}
	return job, nil
}
func (a *App) testDelegation(w http.ResponseWriter, r *http.Request) {
	u, ok := a.require(w, r, false)
	if !ok {
		return
	}
	d, err := a.delegationByID(u.ID, r.PathValue("id"))
	if err != nil || d.Disabled {
		apiError(w, 404, "not_found", "委托不存在或已撤销")
		return
	}
	job, err := a.enqueueDelegation(u.ID, d.ID, r.Header.Get("Idempotency-Key"))
	if err != nil {
		apiError(w, 409, "job_conflict", err.Error())
		return
	}
	a.signal()
	writeJSON(w, 202, map[string]string{"jobId": job})
}
func (a *App) validateDelegationJob(ctx context.Context, j Job) error {
	d, err := a.delegationByID(j.UserID, j.DelegationID.String)
	if err != nil {
		return &IssueError{Code: "invalid_delegation", Message: "委托不存在"}
	}
	a.stage(j.ID, "检查 CNAME 委托和 TXT 传播")
	return a.proveDelegation(ctx, j, d)
}
func (a *App) revokeDelegation(w http.ResponseWriter, r *http.Request) {
	u, ok := a.require(w, r, true)
	if !ok {
		return
	}
	d, err := a.delegationByID(u.ID, r.PathValue("id"))
	if err != nil {
		apiError(w, 404, "not_found", "委托不存在")
		return
	}
	tx, err := a.db.Begin()
	if err != nil {
		apiError(w, 503, "busy", "请稍后重试")
		return
	}
	defer rollback(tx)
	_, err = tx.Exec("UPDATE delegations SET disabled=1,status='disabled' WHERE id=? AND user_id=?", d.ID, u.ID)
	if err == nil {
		_, err = tx.Exec("UPDATE certificates SET auto_renew=0,error='CNAME 委托已撤销',status=CASE WHEN latest_version IS NULL THEN 'failed' ELSE status END WHERE id IN (SELECT certificate_id FROM delegation_bindings WHERE delegation_id=?)", d.ID)
	}
	if err == nil {
		_, err = tx.Exec("UPDATE jobs SET status='cancelled',stage='CNAME 委托已撤销',finished_at=? WHERE status IN ('queued','waiting_dns') AND (delegation_id=? OR certificate_id IN (SELECT certificate_id FROM delegation_bindings WHERE delegation_id=?))", stamp(a.now()), d.ID, d.ID)
	}
	if err != nil || tx.Commit() != nil {
		apiError(w, 503, "busy", "撤销失败")
		return
	}
	rows, err := a.db.Query("SELECT id FROM jobs WHERE status='running' AND (delegation_id=? OR certificate_id IN (SELECT certificate_id FROM delegation_bindings WHERE delegation_id=?))", d.ID, d.ID)
	if err == nil {
		var jobs []string
		for rows.Next() {
			var id string
			if rows.Scan(&id) == nil {
				jobs = append(jobs, id)
			}
		}
		rows.Close()
		a.mu.Lock()
		for _, job := range jobs {
			if cancel := a.running[job]; cancel != nil {
				cancel()
			}
		}
		a.mu.Unlock()
	}
	a.audit(u.ID, "delegation_revoked", d.ID)
	writeJSON(w, 200, map[string]bool{"ok": true})
}
func (a *App) confirmDelegationDNS(w http.ResponseWriter, r *http.Request) {
	u, ok := a.require(w, r, false)
	if !ok {
		return
	}
	c, err := a.certificate(u.ID, r.PathValue("id"))
	if err != nil || c.ValidationMethod != "cname" {
		apiError(w, 404, "not_found", "委托申请不存在")
		return
	}
	j, err := a.latestManualJob(u.ID, c.ID)
	if err != nil {
		apiError(w, 404, "not_found", "验证任务不存在")
		return
	}
	if j.Status == "queued" || j.Status == "running" {
		writeJSON(w, 202, map[string]string{"jobId": j.ID})
		return
	}
	if j.Status != "waiting_dns" || j.CreatedAt+86400 <= stamp(a.now()) {
		apiError(w, 409, "invalid_state", "当前没有等待确认的委托申请，请重新签发")
		return
	}
	tx, err := a.db.Begin()
	if err != nil {
		apiError(w, 503, "busy", "请稍后重试")
		return
	}
	defer rollback(tx)
	if !a.takeRate(tx, "delegation-check:"+u.ID, time.Minute, 6) {
		apiError(w, 429, "rate_limited", "检查过于频繁，请稍后重试")
		return
	}
	res, err := tx.Exec("UPDATE jobs SET status='queued',stage='等待检查 CNAME 委托',error='',next_at=?,lease_until=0 WHERE id=? AND user_id=? AND status='waiting_dns'", stamp(a.now()), j.ID, u.ID)
	var n int64
	if err == nil {
		n, err = res.RowsAffected()
	}
	if err != nil || n != 1 || tx.Commit() != nil {
		apiError(w, 409, "job_conflict", "任务状态已更新，请刷新查看")
		return
	}
	a.audit(u.ID, "delegation_check_requested", j.ID)
	a.signal()
	writeJSON(w, 202, map[string]string{"jobId": j.ID})
}
func (a *App) expireDelegationWaits() {
	rows, err := a.db.Query("SELECT j.id,j.certificate_id FROM jobs j JOIN certificates c ON c.id=j.certificate_id WHERE j.status='waiting_dns' AND c.validation_method='cname' AND j.created_at<=?", stamp(a.now())-86400)
	if err != nil {
		return
	}
	var items [][2]string
	for rows.Next() {
		var j, c string
		if rows.Scan(&j, &c) == nil {
			items = append(items, [2]string{j, c})
		}
	}
	rows.Close()
	for _, item := range items {
		res, err := a.db.Exec("UPDATE jobs SET status='failed',stage='等待 CNAME 委托已超时',error='请配置 CNAME 后重新签发',finished_at=? WHERE id=? AND status='waiting_dns'", stamp(a.now()), item[0])
		if err != nil {
			continue
		}
		n, _ := res.RowsAffected()
		if n != 1 {
			continue
		}
		_, _ = a.db.Exec("UPDATE certificates SET status=CASE WHEN latest_version IS NULL THEN 'failed' ELSE status END,error='等待 CNAME 委托已超时，请重新签发' WHERE id=?", item[1])
		var owner string
		if a.db.QueryRow("SELECT user_id FROM certificates WHERE id=?", item[1]).Scan(&owner) == nil {
			a.notice(owner, "delegation-expired:"+item[0], "CNAME 委托等待已超时", "请添加指定 CNAME 后重新签发。已有证书仍保留。\n"+a.cfg.Origin)
		}
	}
}
