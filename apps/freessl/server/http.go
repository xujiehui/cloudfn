package main

import (
	"archive/zip"
	"bytes"
	"database/sql"
	"encoding/json"
	"fmt"
	"io/fs"
	"net/http"
	"os"
	"path"
	"sort"
	"strings"
	"time"
)

func (a *App) routes() http.Handler {
	m := http.NewServeMux()
	m.HandleFunc("GET /internal/metrics", a.metrics)
	m.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		if a.db.PingContext(r.Context()) != nil {
			apiError(w, 503, "database_unavailable", "数据库不可用")
			return
		}
		writeJSON(w, 200, map[string]string{"status": "ok"})
	})
	m.HandleFunc("GET /api/config", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, map[string]any{"environment": a.cfg.Environment, "contact": a.cfg.Contact, "operatorName": a.cfg.OperatorName, "maxCertificatesPerUser": 10, "maxDomains": 10, "dailyOrders": 3, "cnameDelegationAvailable": a.delegation != nil})
	})
	m.HandleFunc("POST /api/auth/code", a.sendCode)
	m.HandleFunc("POST /api/auth/verify", a.verifyCode)
	m.HandleFunc("POST /api/auth/logout", a.logout)
	m.HandleFunc("GET /api/auth/me", func(w http.ResponseWriter, r *http.Request) {
		if u, ok := a.require(w, r, false); ok {
			writeJSON(w, 200, u)
		}
	})
	m.HandleFunc("POST /api/auth/disable", func(w http.ResponseWriter, r *http.Request) {
		if u, ok := a.require(w, r, true); ok {
			if err := a.disableUser(u.ID, true); err != nil {
				apiError(w, 503, "busy", "操作失败")
				return
			}
			a.cookie(w, "", -1)
			a.audit(u.ID, "disable_self", u.ID)
			writeJSON(w, 200, map[string]bool{"ok": true})
		}
	})
	m.HandleFunc("GET /api/dns-credentials", a.listCredentials)
	m.HandleFunc("POST /api/dns-credentials", a.saveCredential)
	m.HandleFunc("PUT /api/dns-credentials/{id}", a.saveCredential)
	m.HandleFunc("DELETE /api/dns-credentials/{id}", a.removeCredential)
	m.HandleFunc("POST /api/dns-credentials/{id}/test", a.testCredential)
	m.HandleFunc("GET /api/dns-delegations", a.listDelegations)
	m.HandleFunc("POST /api/dns-delegations", a.createDelegation)
	m.HandleFunc("DELETE /api/dns-delegations/{id}", a.revokeDelegation)
	m.HandleFunc("POST /api/dns-delegations/{id}/test", a.testDelegation)
	m.HandleFunc("POST /api/certificates/{id}/cname-delegations/check", a.confirmDelegationDNS)
	m.HandleFunc("GET /api/certificates", a.listCertificates)
	m.HandleFunc("POST /api/certificates", a.createCertificate)
	m.HandleFunc("GET /api/certificates/{id}", a.getCertificate)
	m.HandleFunc("PATCH /api/certificates/{id}", a.updateCertificate)
	m.HandleFunc("GET /api/certificates/{id}/dns-challenges", a.getManualDNS)
	m.HandleFunc("POST /api/certificates/{id}/dns-challenges/check", a.confirmManualDNS)
	for _, kind := range []string{"reissue", "revoke"} {
		m.HandleFunc("POST /api/certificates/{id}/"+kind, func(w http.ResponseWriter, r *http.Request) { a.certificateAction(w, r, kind) })
	}
	m.HandleFunc("GET /api/certificates/{id}/versions/{version}/download", a.download)
	m.HandleFunc("GET /api/jobs", a.listJobs)
	m.HandleFunc("GET /api/jobs/{id}", a.getJob)
	m.HandleFunc("GET /api/admin/overview", a.adminOverview)
	m.HandleFunc("POST /api/admin/users/{id}", a.adminUser)
	m.HandleFunc("POST /api/admin/jobs/{id}/retry", a.adminRetryJob)
	m.HandleFunc("GET /", a.static)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "same-origin")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
		w.Header().Set("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
		if strings.HasPrefix(r.URL.Path, "/api/") {
			w.Header().Set("Cache-Control", "no-store")
			if r.Method != "GET" && r.Method != "HEAD" && r.Header.Get("Origin") != a.cfg.Origin {
				apiError(w, 403, "invalid_origin", "请求来源不正确")
				return
			}
			if r.Method != "GET" && r.Method != "HEAD" && r.Header.Get("Content-Type") != "application/json" {
				apiError(w, 415, "invalid_content_type", "请使用 application/json")
				return
			}
		}
		m.ServeHTTP(w, r)
	})
}
func (a *App) static(w http.ResponseWriter, r *http.Request) {
	if strings.HasPrefix(r.URL.Path, "/api/") {
		apiError(w, 404, "not_found", "接口不存在")
		return
	}
	if r.URL.Path != "/" && !strings.HasPrefix(r.URL.Path, "/assets/") && !strings.HasPrefix(r.URL.Path, "/brand/") && r.URL.Path != "/favicon.ico" {
		http.NotFound(w, r)
		return
	}
	name := strings.TrimPrefix(path.Clean("/"+r.URL.Path), "/")
	if name == "" {
		name = "index.html"
	}
	if strings.HasSuffix(name, ".md") || strings.HasPrefix(name, ".") {
		http.NotFound(w, r)
		return
	}
	file, err := os.OpenRoot(a.cfg.StaticDir)
	if err != nil {
		http.Error(w, "网站资源尚未构建", 503)
		return
	}
	defer file.Close()
	b, err := fs.ReadFile(file.FS(), name)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	if name == "index.html" {
		w.Header().Set("Cache-Control", "no-cache")
	} else if strings.HasPrefix(name, "assets/") {
		w.Header().Set("Cache-Control", "public,max-age=31536000,immutable")
	}
	http.ServeContent(w, r, name, time.Time{}, bytes.NewReader(b))
}

type credentialInput struct {
	Name     string            `json:"name"`
	Provider string            `json:"provider"`
	Zone     string            `json:"zone"`
	Secrets  map[string]string `json:"secrets"`
}

func validateSecrets(provider string, secrets map[string]string) bool {
	keys := []string{"secretId", "secretKey"}
	if provider == "cloudflare" {
		keys = []string{"apiToken"}
	} else if provider == "alidns" {
		keys = []string{"accessKeyId", "accessKeySecret"}
	} else if provider != "dnspod" {
		return false
	}
	if len(secrets) != len(keys) {
		return false
	}
	for _, k := range keys {
		if len(secrets[k]) < 8 || len(secrets[k]) > 4096 || strings.ContainsAny(secrets[k], "\r\n") {
			return false
		}
	}
	return true
}
func (a *App) listCredentials(w http.ResponseWriter, r *http.Request) {
	u, ok := a.require(w, r, false)
	if !ok {
		return
	}
	rows, err := a.db.Query("SELECT id,name,provider,zone,status,error,disabled FROM credentials WHERE user_id=? ORDER BY created_at DESC", u.ID)
	if err != nil {
		apiError(w, 503, "busy", "读取失败")
		return
	}
	defer rows.Close()
	out := []Credential{}
	for rows.Next() {
		var c Credential
		if err = rows.Scan(&c.ID, &c.Name, &c.Provider, &c.Zone, &c.Status, &c.Error, &c.Disabled); err != nil {
			apiError(w, 503, "busy", "读取失败")
			return
		}
		out = append(out, c)
	}
	writeJSON(w, 200, out)
}
func (a *App) saveCredential(w http.ResponseWriter, r *http.Request) {
	u, ok := a.require(w, r, true)
	if !ok {
		return
	}
	var in credentialInput
	if !decode(w, r, &in) {
		return
	}
	zone, err := normalizeDomain(in.Zone, false)
	if err != nil || len(in.Name) < 1 || len(in.Name) > 80 || !validateSecrets(in.Provider, in.Secrets) {
		apiError(w, 400, "invalid_credential", "请核对名称、DNS 平台、域名和凭据字段")
		return
	}
	key := r.PathValue("id")
	isNew := key == ""
	if isNew {
		key = id()
	} else {
		old, e := a.credential(u.ID, key)
		if e != nil {
			apiError(w, 404, "not_found", "授权不存在")
			return
		}
		if old.Zone != zone || old.Provider != in.Provider {
			apiError(w, 400, "immutable_credential", "更新凭据时不能更改平台或域名，请新增授权")
			return
		}
	}
	sealed, err := a.vault.seal("credential:"+u.ID+":"+key, []byte(jsonText(in.Secrets)))
	if err != nil {
		apiError(w, 503, "unavailable", "加密服务不可用")
		return
	}
	tx, err := a.db.Begin()
	if err != nil {
		apiError(w, 503, "busy", "请稍后重试")
		return
	}
	defer rollback(tx)
	if isNew {
		var count int
		_ = tx.QueryRow("SELECT count(*) FROM credentials WHERE user_id=?", u.ID).Scan(&count)
		if count >= 30 {
			apiError(w, 409, "credential_quota", "每用户最多保存 30 项授权")
			return
		}
		_, err = tx.Exec("INSERT INTO credentials(id,user_id,name,provider,zone,sealed,created_at) VALUES(?,?,?,?,?,?,?)", key, u.ID, in.Name, in.Provider, zone, sealed, stamp(a.now()))
	} else {
		_, err = tx.Exec("UPDATE credentials SET name=?,sealed=?,status='unchecked',error='',disabled=0 WHERE id=? AND user_id=?", in.Name, sealed, key, u.ID)
	}
	if err != nil || tx.Commit() != nil {
		apiError(w, 503, "busy", "保存失败")
		return
	}
	a.audit(u.ID, "credential_saved", key)
	if !isNew {
		a.cancelForCredential(key)
		_, _ = a.db.Exec("UPDATE certificates SET retry_after=0,ari_check_at=0 WHERE id IN (SELECT certificate_id FROM bindings WHERE credential_id=?)", key)
	}
	writeJSON(w, 201, map[string]string{"id": key})
}
func (a *App) removeCredential(w http.ResponseWriter, r *http.Request) {
	u, ok := a.require(w, r, true)
	if !ok {
		return
	}
	c, err := a.credential(u.ID, r.PathValue("id"))
	if err != nil {
		apiError(w, 404, "not_found", "授权不存在")
		return
	}
	_, err = a.db.Exec("UPDATE credentials SET disabled=1,status='disabled' WHERE id=? AND user_id=?", c.ID, u.ID)
	if err != nil {
		apiError(w, 503, "busy", "停用失败")
		return
	}
	a.cancelForCredential(c.ID)
	a.audit(u.ID, "credential_disabled", c.ID)
	writeJSON(w, 200, map[string]bool{"ok": true})
}
func (a *App) testCredential(w http.ResponseWriter, r *http.Request) {
	u, ok := a.require(w, r, false)
	if !ok {
		return
	}
	c, e := a.credential(u.ID, r.PathValue("id"))
	if e != nil || c.Disabled {
		apiError(w, 404, "not_found", "授权不存在或已停用")
		return
	}
	job, err := a.enqueue(u.ID, "", c.ID, "validate", r.Header.Get("Idempotency-Key"))
	if err != nil {
		apiError(w, 409, "job_conflict", err.Error())
		return
	}
	a.signal()
	writeJSON(w, 202, map[string]string{"jobId": job})
}
func (a *App) listCertificates(w http.ResponseWriter, r *http.Request) {
	u, ok := a.require(w, r, false)
	if !ok {
		return
	}
	rows, err := a.db.Query("SELECT id FROM certificates WHERE user_id=? ORDER BY created_at DESC", u.ID)
	if err != nil {
		apiError(w, 503, "busy", "读取失败")
		return
	}
	keys := []string{}
	for rows.Next() {
		var s string
		_ = rows.Scan(&s)
		keys = append(keys, s)
	}
	rows.Close()
	out := []Certificate{}
	for _, key := range keys {
		c, e := a.certificate(u.ID, key)
		if e != nil {
			apiError(w, 503, "busy", "读取失败")
			return
		}
		out = append(out, c)
	}
	writeJSON(w, 200, out)
}
func (a *App) getCertificate(w http.ResponseWriter, r *http.Request) {
	u, ok := a.require(w, r, false)
	if !ok {
		return
	}
	c, err := a.certificate(u.ID, r.PathValue("id"))
	if err != nil {
		apiError(w, 404, "not_found", "证书不存在")
		return
	}
	writeJSON(w, 200, c)
}
func (a *App) createCertificate(w http.ResponseWriter, r *http.Request) {
	u, ok := a.require(w, r, false)
	if !ok {
		return
	}
	var in struct {
		ValidationMethod string    `json:"validationMethod"`
		Name             string    `json:"name"`
		Bindings         []Binding `json:"bindings"`
		KeyType          string    `json:"keyType"`
		AutoRenew        bool      `json:"autoRenew"`
	}
	if !decode(w, r, &in) {
		return
	}
	if in.KeyType == "" {
		in.KeyType = "rsa2048"
	}
	if in.ValidationMethod == "" {
		in.ValidationMethod = "dns_api"
	}
	if in.ValidationMethod != "dns_api" && in.ValidationMethod != "manual_dns" && in.ValidationMethod != "cname" {
		apiError(w, 400, "invalid_validation_method", "请选择 CNAME 委托、自动 DNS 授权或手动 DNS 验证")
		return
	}
	if in.ValidationMethod == "cname" && a.delegation == nil {
		apiError(w, 503, "delegation_unavailable", "CNAME 委托暂未开放")
		return
	}
	if in.ValidationMethod == "manual_dns" {
		in.AutoRenew = false
	}
	if len(in.Bindings) < 1 || len(in.Bindings) > 10 || len(in.Name) < 1 || len(in.Name) > 80 || in.KeyType != "rsa2048" && in.KeyType != "ec256" {
		apiError(w, 400, "invalid_certificate", "请填写名称、1 至 10 个域名和有效密钥类型")
		return
	}
	seen := map[string]bool{}
	baseCredentials := map[string]string{}
	domains := []string{}
	for i, b := range in.Bindings {
		d, e := normalizeDomain(b.Domain, true)
		if e != nil || seen[d] {
			apiError(w, 400, "invalid_domain", "域名格式不正确或重复")
			return
		}
		if in.ValidationMethod != "dns_api" {
			if b.CredentialID != "" {
				apiError(w, 400, "invalid_binding", "此验证方式无需提供 API 授权")
				return
			}
			in.Bindings[i].Domain = d
			domains = append(domains, d)
			seen[d] = true
			continue
		}
		c, e := a.credential(u.ID, b.CredentialID)
		if e != nil || c.Disabled || !inZone(d, c.Zone) {
			apiError(w, 400, "invalid_binding", "域名必须绑定本账户有效且覆盖该域名的 DNS 授权")
			return
		}
		base := strings.TrimPrefix(d, "*.")
		if previous := baseCredentials[base]; previous != "" && previous != b.CredentialID {
			apiError(w, 400, "conflicting_binding", "域名与对应通配符共用验证记录，必须使用同一 DNS 授权")
			return
		}
		baseCredentials[base] = b.CredentialID
		in.Bindings[i].Domain = d
		domains = append(domains, d)
		seen[d] = true
	}
	if err := validateDomainSet(domains); err != nil {
		failure := safeIssueError(err)
		apiError(w, 400, failure.Code, failure.Message)
		return
	}
	sort.Strings(domains)
	tx, err := a.db.Begin()
	if err != nil {
		apiError(w, 503, "busy", "请稍后重试")
		return
	}
	defer rollback(tx)
	idem := r.Header.Get("Idempotency-Key")
	if idem != "" {
		var job, cert string
		if tx.QueryRow("SELECT id,certificate_id FROM jobs WHERE user_id=? AND idempotency_key=?", u.ID, idem).Scan(&job, &cert) == nil {
			writeJSON(w, 202, map[string]string{"id": cert, "jobId": job})
			return
		}
		if len(idem) > 100 {
			apiError(w, 400, "invalid_idempotency_key", "请求标识过长")
			return
		}
	}
	if !a.certificateCapacity(tx, u.ID, "") || !a.orderBudget(tx, u.ID, domains) {
		apiError(w, 429, "certificate_quota", "达到证书数量、每日新签或域名申请限额，请稍后重试")
		return
	}
	key, job := id(), id()
	now := stamp(a.now())
	_, err = tx.Exec("INSERT INTO certificates(id,user_id,name,domains,key_type,auto_renew,created_at,validation_method) VALUES(?,?,?,?,?,?,?,?)", key, u.ID, in.Name, jsonText(domains), in.KeyType, in.AutoRenew, now, in.ValidationMethod)
	for _, b := range in.Bindings {
		if err == nil && in.ValidationMethod == "dns_api" {
			_, err = tx.Exec("INSERT INTO bindings VALUES(?,?,?)", key, b.Domain, b.CredentialID)
		}
	}
	if err == nil && in.ValidationMethod == "cname" {
		for _, domain := range domains {
			var d DNSDelegation
			d, err = a.ensureDelegation(tx, u.ID, strings.TrimPrefix(domain, "*."))
			if err != nil {
				break
			}
			_, err = tx.Exec("INSERT OR IGNORE INTO delegation_bindings VALUES(?,?)", key, d.ID)
			if err != nil {
				break
			}
		}
	}
	if err == nil {
		_, err = tx.Exec("INSERT INTO jobs(id,user_id,certificate_id,kind,next_at,created_at,idempotency_key) VALUES(?,?,?,'issue',?,?,?)", job, u.ID, key, now, now, nullable(idem))
	}
	if err != nil || tx.Commit() != nil {
		apiError(w, 409, "job_conflict", "申请未保存，请重试")
		return
	}
	a.audit(u.ID, "certificate_requested", key)
	a.signal()
	writeJSON(w, 202, map[string]string{"id": key, "jobId": job})
}
func (a *App) updateCertificate(w http.ResponseWriter, r *http.Request) {
	u, ok := a.require(w, r, false)
	if !ok {
		return
	}
	var in struct {
		AutoRenew bool `json:"autoRenew"`
	}
	if !decode(w, r, &in) {
		return
	}
	c, err := a.certificate(u.ID, r.PathValue("id"))
	if err != nil {
		apiError(w, 404, "not_found", "证书不存在")
		return
	}
	if c.ValidationMethod == "manual_dns" && in.AutoRenew {
		apiError(w, 400, "manual_renewal_required", "手动 DNS 验证需要在续期时重新添加 TXT，不能开启自动续期")
		return
	}
	if in.AutoRenew && c.ValidationMethod == "cname" {
		for _, d := range c.Delegations {
			if d.Disabled {
				apiError(w, 409, "delegation_revoked", "CNAME 委托已撤销，请重新配置")
				return
			}
		}
	}
	res, e := a.db.Exec("UPDATE certificates SET auto_renew=?,retry_after=0 WHERE id=? AND user_id=?", in.AutoRenew, r.PathValue("id"), u.ID)
	if e != nil {
		apiError(w, 503, "busy", "保存失败")
		return
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		apiError(w, 404, "not_found", "证书不存在")
		return
	}
	a.audit(u.ID, "auto_renew_updated", r.PathValue("id"))
	writeJSON(w, 200, map[string]bool{"ok": true})
}
func (a *App) certificateAction(w http.ResponseWriter, r *http.Request, kind string) {
	u, ok := a.require(w, r, kind == "revoke")
	if !ok {
		return
	}
	c, e := a.certificate(u.ID, r.PathValue("id"))
	if e != nil {
		apiError(w, 404, "not_found", "证书不存在")
		return
	}
	if c.Status == "revoked" || kind == "revoke" && c.LatestVersion == nil {
		apiError(w, 409, "invalid_state", "此证书当前不能执行该操作")
		return
	}
	job, err := a.enqueue(u.ID, c.ID, "", kind, r.Header.Get("Idempotency-Key"))
	if err != nil {
		apiError(w, 429, "job_conflict", err.Error())
		return
	}
	a.audit(u.ID, kind+"_requested", c.ID)
	a.signal()
	writeJSON(w, 202, map[string]string{"jobId": job})
}
func (a *App) download(w http.ResponseWriter, r *http.Request) {
	u, ok := a.require(w, r, true)
	if !ok {
		return
	}
	var sealed []byte
	var revoked bool
	err := a.db.QueryRow("SELECT v.sealed,v.revoked FROM versions v JOIN certificates c ON c.id=v.certificate_id WHERE v.id=? AND c.id=? AND c.user_id=?", r.PathValue("version"), r.PathValue("id"), u.ID).Scan(&sealed, &revoked)
	if err != nil {
		apiError(w, 404, "not_found", "证书版本不存在")
		return
	}
	if revoked {
		apiError(w, 409, "revoked", "此版本已吊销")
		return
	}
	b, err := a.vault.open("version:"+u.ID+":"+r.PathValue("version"), sealed)
	if err != nil {
		apiError(w, 503, "unavailable", "无法读取证书")
		return
	}
	var material Material
	if json.Unmarshal(b, &material) != nil {
		apiError(w, 503, "unavailable", "证书数据异常")
		return
	}
	files := map[string][]byte{"cert.pem": material.Certificate, "chain.pem": material.IssuerCertificate, "fullchain.pem": append(append([]byte{}, material.Certificate...), material.IssuerCertificate...), "privkey.pem": material.PrivateKey}
	format := r.URL.Query().Get("file")
	if format == "" {
		format = "bundle.zip"
	}
	if _, err = a.db.Exec("INSERT INTO audit VALUES(?,?,?,?,?)", id(), u.ID, "certificate_download", r.PathValue("version"), stamp(a.now())); err != nil {
		apiError(w, 503, "audit_unavailable", "下载审计暂不可用，请稍后重试")
		return
	}
	if format != "bundle.zip" {
		b, ok = files[format]
		if !ok {
			apiError(w, 400, "invalid_format", "不支持的下载格式")
			return
		}
		w.Header().Set("Content-Type", "application/x-pem-file")
		w.Header().Set("Content-Disposition", fmt.Sprintf("attachment; filename=%q", format))
		_, _ = w.Write(b)
		return
	}
	var out bytes.Buffer
	z := zip.NewWriter(&out)
	for _, name := range []string{"cert.pem", "chain.pem", "fullchain.pem", "privkey.pem"} {
		h := &zip.FileHeader{Name: name, Method: zip.Deflate}
		h.SetMode(0600)
		f, e := z.CreateHeader(h)
		if e != nil {
			apiError(w, 503, "unavailable", "下载失败")
			return
		}
		_, _ = f.Write(files[name])
	}
	_ = z.Close()
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", "attachment; filename=cloudfn-certificate.zip")
	_, _ = w.Write(out.Bytes())
}
func scanJob(row interface{ Scan(...any) error }) (Job, error) {
	var j Job
	e := row.Scan(&j.ID, &j.UserID, &j.CertificateID, &j.CredentialID, &j.DelegationID, &j.Kind, &j.Status, &j.Stage, &j.Error, &j.Attempts, &j.NextAt, &j.CreatedAt)
	return j, e
}

const jobColumns = "id,user_id,certificate_id,credential_id,delegation_id,kind,status,stage,error,attempts,next_at,created_at"

func (a *App) listJobs(w http.ResponseWriter, r *http.Request) {
	u, ok := a.require(w, r, false)
	if !ok {
		return
	}
	query := "SELECT " + jobColumns + " FROM jobs WHERE user_id=?"
	args := []any{u.ID}
	if certificateID := r.URL.Query().Get("certificateId"); certificateID != "" {
		var owned int
		if err := a.db.QueryRow("SELECT 1 FROM certificates WHERE id=? AND user_id=?", certificateID, u.ID).Scan(&owned); err != nil {
			if err == sql.ErrNoRows {
				apiError(w, 404, "not_found", "证书不存在")
			} else {
				apiError(w, 503, "busy", "读取失败")
			}
			return
		}
		query += " AND certificate_id=?"
		args = append(args, certificateID)
	}
	rows, e := a.db.Query(query+" ORDER BY created_at DESC,id DESC LIMIT 100", args...)
	if e != nil {
		apiError(w, 503, "busy", "读取失败")
		return
	}
	defer rows.Close()
	out := []Job{}
	for rows.Next() {
		j, e := scanJob(rows)
		if e != nil {
			apiError(w, 503, "busy", "读取失败")
			return
		}
		out = append(out, j)
	}
	writeJSON(w, 200, out)
}
func (a *App) getJob(w http.ResponseWriter, r *http.Request) {
	u, ok := a.require(w, r, false)
	if !ok {
		return
	}
	j, e := scanJob(a.db.QueryRow("SELECT "+jobColumns+" FROM jobs WHERE id=? AND user_id=?", r.PathValue("id"), u.ID))
	if e != nil {
		apiError(w, 404, "not_found", "任务不存在")
		return
	}
	writeJSON(w, 200, j)
}
func (a *App) adminOverview(w http.ResponseWriter, r *http.Request) {
	u, ok := a.require(w, r, false)
	if !ok {
		return
	}
	if !u.Admin {
		apiError(w, 403, "forbidden", "需要管理员权限")
		return
	}
	out := map[string]any{}
	for name, query := range map[string]string{"users": "SELECT count(*) FROM users", "certificates": "SELECT count(*) FROM certificates", "queuedJobs": "SELECT count(*) FROM jobs WHERE status='queued'", "runningJobs": "SELECT count(*) FROM jobs WHERE status='running'", "failedJobs": "SELECT count(*) FROM jobs WHERE status='failed'", "pendingDNSCleanup": "SELECT count(*) FROM dns_journal WHERE cleaned=0", "failedMail": "SELECT count(*) FROM notices WHERE status='failed'"} {
		var n int
		_ = a.db.QueryRow(query).Scan(&n)
		out[name] = n
	}
	rows, _ := a.db.Query("SELECT id,email,disabled FROM users ORDER BY created_at DESC LIMIT 100")
	users := []User{}
	if rows != nil {
		for rows.Next() {
			var v User
			_ = rows.Scan(&v.ID, &v.Email, &v.Disabled)
			users = append(users, v)
		}
		rows.Close()
	}
	out["accounts"] = users
	rows, _ = a.db.Query("SELECT user_id,action,target,created_at FROM audit ORDER BY created_at DESC LIMIT 100")
	audit := []map[string]any{}
	if rows != nil {
		for rows.Next() {
			var user, action, target string
			var at int64
			_ = rows.Scan(&user, &action, &target, &at)
			audit = append(audit, map[string]any{"userId": user, "action": action, "target": target, "at": at})
		}
		rows.Close()
	}
	out["audit"] = audit
	failed := []Job{}
	rows, err := a.db.Query("SELECT " + jobColumns + " FROM jobs WHERE status='failed' ORDER BY finished_at DESC LIMIT 50")
	if err != nil {
		apiError(w, 503, "busy", "读取失败任务失败")
		return
	}
	for rows.Next() {
		j, e := scanJob(rows)
		if e != nil {
			rows.Close()
			apiError(w, 503, "busy", "读取失败任务失败")
			return
		}
		failed = append(failed, j)
	}
	rows.Close()
	out["failedTasks"] = failed
	writeJSON(w, 200, out)
}

func (a *App) adminRetryJob(w http.ResponseWriter, r *http.Request) {
	u, ok := a.require(w, r, true)
	if !ok {
		return
	}
	if !u.Admin {
		apiError(w, 403, "forbidden", "需要管理员权限")
		return
	}
	tx, err := a.db.Begin()
	if err != nil {
		apiError(w, 503, "busy", "请稍后重试")
		return
	}
	defer rollback(tx)
	j, err := scanJob(tx.QueryRow("SELECT "+jobColumns+" FROM jobs WHERE id=? AND status='failed' AND user_id IN (SELECT id FROM users WHERE disabled=0)", r.PathValue("id")))
	if err != nil {
		apiError(w, 409, "invalid_state", "任务不存在、账户已停用或任务当前不能重试")
		return
	}
	_, err = tx.Exec("UPDATE jobs SET status='queued',stage='管理员已安排重试',error='',attempts=0,next_at=?,lease_until=0,finished_at=0 WHERE id=?", stamp(a.now()), j.ID)
	if err == nil && j.CertificateID.Valid {
		_, err = tx.Exec("UPDATE certificates SET retry_after=0 WHERE id=?", j.CertificateID.String)
	}
	if err != nil || tx.Commit() != nil {
		apiError(w, 409, "job_conflict", "该证书已有任务执行，暂时无法重试")
		return
	}
	a.audit(u.ID, "admin_job_retry", j.ID)
	a.signal()
	writeJSON(w, 202, map[string]string{"jobId": j.ID})
}
func (a *App) adminUser(w http.ResponseWriter, r *http.Request) {
	u, ok := a.require(w, r, true)
	if !ok {
		return
	}
	if !u.Admin {
		apiError(w, 403, "forbidden", "需要管理员权限")
		return
	}
	var in struct {
		Disabled bool `json:"disabled"`
	}
	if !decode(w, r, &in) {
		return
	}
	if r.PathValue("id") == u.ID {
		apiError(w, 400, "cannot_disable_self", "请使用账户设置停用本人账户")
		return
	}
	if err := a.disableUser(r.PathValue("id"), in.Disabled); err != nil {
		apiError(w, 404, "not_found", "账户不存在")
		return
	}
	a.audit(u.ID, "admin_user_updated", r.PathValue("id"))
	writeJSON(w, 200, map[string]bool{"ok": true})
}
func (a *App) disableUser(key string, disabled bool) error {
	tx, e := a.db.Begin()
	if e != nil {
		return e
	}
	defer rollback(tx)
	res, e := tx.Exec("UPDATE users SET disabled=? WHERE id=?", disabled, key)
	if e != nil {
		return e
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return sql.ErrNoRows
	}
	if disabled {
		_, _ = tx.Exec("DELETE FROM sessions WHERE user_id=?", key)
		_, _ = tx.Exec("UPDATE jobs SET status='cancelled',stage='账户已停用',finished_at=? WHERE user_id=? AND status IN ('queued','waiting_dns')", stamp(a.now()), key)
	}
	if e = tx.Commit(); e != nil {
		return e
	}
	if disabled {
		a.mu.Lock()
		for job, cancel := range a.running {
			var owner string
			_ = a.db.QueryRow("SELECT user_id FROM jobs WHERE id=?", job).Scan(&owner)
			if owner == key {
				cancel()
			}
		}
		a.mu.Unlock()
	}
	return nil
}
