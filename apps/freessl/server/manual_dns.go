package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"
)

type ManualTXT struct {
	Domain  string `json:"domain"`
	Name    string `json:"name"`
	Type    string `json:"type"`
	Value   string `json:"value"`
	Purpose string `json:"purpose"`
}

// Only Records and ExpiresAt are exposed to the owner. The ACME URLs, CSR and
// key are encrypted with a job-specific AAD and never accepted from a browser.
type manualState struct {
	Domains    []string
	OrderURL   string
	PrivateKey []byte
	CSR        []byte
	Records    []ManualTXT
	ExpiresAt  int64
}

type manualIssuer interface {
	PrepareManual(context.Context, Certificate) (manualState, error)
	CompleteManual(context.Context, manualState) (Material, error)
}

type manualWaiting struct{ Message string }

func (e *manualWaiting) Error() string { return e.Message }

type manualDNSResponse struct {
	JobID     string      `json:"jobId"`
	Status    string      `json:"status"`
	ExpiresAt int64       `json:"expiresAt"`
	Records   []ManualTXT `json:"records"`
}

func (a *App) manualOrder(job string) (manualState, bool, error) {
	var state manualState
	var sealed []byte
	var confirmed bool
	err := a.db.QueryRow("SELECT sealed,confirmed FROM manual_orders WHERE job_id=?", job).Scan(&sealed, &confirmed)
	if err != nil {
		return state, false, err
	}
	b, err := a.vault.open("manual-order:"+job, sealed)
	if err != nil {
		return state, false, err
	}
	err = json.Unmarshal(b, &state)
	return state, confirmed, err
}

func (a *App) saveManualOrder(job string, state manualState) error {
	sealed, err := a.vault.seal("manual-order:"+job, []byte(jsonText(state)))
	if err != nil {
		return err
	}
	_, err = a.db.Exec("INSERT INTO manual_orders(job_id,sealed,expires_at) VALUES(?,?,?)", job, sealed, state.ExpiresAt)
	return err
}

func (a *App) issueManual(ctx context.Context, j Job, c Certificate) (Material, error) {
	issuer, ok := a.issuer.(manualIssuer)
	if !ok {
		return Material{}, &IssueError{Code: "manual_unavailable", Message: "手动 DNS 签发暂不可用"}
	}
	state, confirmed, err := a.manualOrder(j.ID)
	if errors.Is(err, sql.ErrNoRows) {
		tx, err := a.db.Begin()
		if err != nil {
			return Material{}, err
		}
		if !a.takeRate(tx, "ca-orders:"+a.cfg.Environment, 3*time.Hour, 200) {
			rollback(tx)
			return Material{}, &IssueError{Code: "ca_budget", Message: "平台正在分批签发，请稍后重试", Retry: true, After: time.Hour}
		}
		if err = tx.Commit(); err != nil {
			return Material{}, err
		}
		a.stage(j.ID, "生成手动 DNS 验证记录")
		state, err = issuer.PrepareManual(ctx, c)
		if err != nil {
			return Material{}, err
		}
		if err = a.saveManualOrder(j.ID, state); err != nil {
			return Material{}, err
		}
		return Material{}, &manualWaiting{}
	}
	if err != nil {
		return Material{}, err
	}
	if state.ExpiresAt <= stamp(a.now()) {
		return Material{}, &IssueError{Code: "manual_order_expired", Message: "本次 DNS 验证已过期，请重新签发并使用新的 TXT 记录"}
	}
	if !confirmed {
		return Material{}, &manualWaiting{}
	}
	names := make([]string, 0, len(state.Records))
	for _, record := range state.Records {
		names = append(names, "txt:"+strings.ToLower(record.Name))
	}
	if err = a.lockNames(j, names); err != nil {
		return Material{}, err
	}
	a.stage(j.ID, "检查手动 TXT 解析")
	// A fresh random ownership proof is required for every order, including when
	// this shared CA account already has a cached valid authorization.
	values := map[string][]string{}
	for _, record := range state.Records {
		if _, ok := values[record.Name]; !ok {
			values[record.Name], err = a.resolveTXT(ctx, record.Name)
			if ctx.Err() != nil {
				return Material{}, ctx.Err()
			}
		}
		found := false
		for _, value := range values[record.Name] {
			if value == record.Value {
				found = true
				break
			}
		}
		if !found {
			_, _ = a.db.Exec("UPDATE manual_orders SET confirmed=0 WHERE job_id=?", j.ID)
			return Material{}, &manualWaiting{Message: "尚未解析到全部 TXT，请核对记录名称和内容，等待 DNS 传播后再次检查"}
		}
	}
	a.stage(j.ID, "TXT 已就绪，等待 CA 验证与签发")
	return issuer.CompleteManual(ctx, state)
}

func (a *App) latestManualJob(owner, cert string) (Job, error) {
	return scanJob(a.db.QueryRow("SELECT "+jobColumns+" FROM jobs WHERE certificate_id=? AND user_id=? AND kind IN ('issue','reissue') ORDER BY rowid DESC LIMIT 1", cert, owner))
}

func (a *App) getManualDNS(w http.ResponseWriter, r *http.Request) {
	u, ok := a.require(w, r, false)
	if !ok {
		return
	}
	c, err := a.certificate(u.ID, r.PathValue("id"))
	if err != nil || c.ValidationMethod != "manual_dns" {
		apiError(w, 404, "not_found", "手动验证申请不存在")
		return
	}
	j, err := a.latestManualJob(u.ID, c.ID)
	if err != nil {
		apiError(w, 404, "not_found", "验证任务不存在")
		return
	}
	out := manualDNSResponse{JobID: j.ID, Status: j.Status, Records: []ManualTXT{}}
	state, _, err := a.manualOrder(j.ID)
	if err == nil {
		out.ExpiresAt = state.ExpiresAt
		out.Records = state.Records
	}
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		apiError(w, 503, "unavailable", "无法读取验证记录")
		return
	}
	writeJSON(w, 200, out)
}

func (a *App) confirmManualDNS(w http.ResponseWriter, r *http.Request) {
	u, ok := a.require(w, r, false)
	if !ok {
		return
	}
	c, err := a.certificate(u.ID, r.PathValue("id"))
	if err != nil || c.ValidationMethod != "manual_dns" {
		apiError(w, 404, "not_found", "手动验证申请不存在")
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
	state, _, err := a.manualOrder(j.ID)
	if err != nil || j.Status != "waiting_dns" {
		apiError(w, 409, "invalid_state", "当前没有等待确认的 TXT 记录")
		return
	}
	if state.ExpiresAt <= stamp(a.now()) {
		apiError(w, 409, "manual_order_expired", "本次验证已过期，请重新签发并使用新的 TXT 记录")
		return
	}
	tx, err := a.db.Begin()
	if err != nil {
		apiError(w, 503, "busy", "请稍后重试")
		return
	}
	defer rollback(tx)
	if !a.takeRate(tx, "manual-dns-check:"+u.ID, time.Minute, 6) {
		apiError(w, 429, "rate_limited", "检查过于频繁，请稍后再试")
		return
	}
	res, err := tx.Exec("UPDATE jobs SET status='queued',stage='等待检查手动 TXT',error='',next_at=?,lease_until=0 WHERE id=? AND user_id=? AND status='waiting_dns'", stamp(a.now()), j.ID, u.ID)
	var changed int64
	if err == nil {
		changed, err = res.RowsAffected()
	}
	if err == nil && changed == 1 {
		_, err = tx.Exec("UPDATE manual_orders SET confirmed=1 WHERE job_id=?", j.ID)
	}
	if err != nil || changed != 1 || tx.Commit() != nil {
		apiError(w, 409, "job_conflict", "任务状态已更新，请刷新查看")
		return
	}
	a.audit(u.ID, "manual_dns_check_requested", j.ID)
	a.signal()
	writeJSON(w, 202, map[string]string{"jobId": j.ID})
}

func (a *App) clearManualKey(job string) {
	state, _, err := a.manualOrder(job)
	if err != nil {
		return
	}
	state.PrivateKey = nil
	state.CSR = nil
	sealed, err := a.vault.seal("manual-order:"+job, []byte(jsonText(state)))
	if err == nil {
		_, _ = a.db.Exec("UPDATE manual_orders SET sealed=? WHERE job_id=?", sealed, job)
	}
}

func (a *App) expireManualOrders() {
	rows, err := a.db.Query("SELECT j.id,j.certificate_id FROM jobs j JOIN manual_orders m ON m.job_id=j.id WHERE j.status='waiting_dns' AND m.expires_at<=?", stamp(a.now()))
	if err != nil {
		return
	}
	var expired [][2]string
	for rows.Next() {
		var j, c string
		if rows.Scan(&j, &c) == nil {
			expired = append(expired, [2]string{j, c})
		}
	}
	rows.Close()
	for _, item := range expired {
		message := "本次 DNS 验证已过期，请重新签发并使用新的 TXT 记录"
		res, err := a.db.Exec("UPDATE jobs SET status='failed',stage='DNS 验证已过期',error=?,finished_at=? WHERE id=? AND status='waiting_dns'", message, stamp(a.now()), item[0])
		if err != nil {
			continue
		}
		n, _ := res.RowsAffected()
		if n == 0 {
			continue
		}
		_, _ = a.db.Exec("UPDATE certificates SET status=CASE WHEN latest_version IS NULL THEN 'failed' ELSE status END,error=? WHERE id=?", message, item[1])
		a.clearManualKey(item[0])
		a.audit("", "manual_dns_expired", item[0])
	}
}

func manualRecord(domain, purpose, fqdn, value string) ManualTXT {
	return ManualTXT{Domain: strings.TrimSuffix(domain, "."), Name: fqdn, Type: "TXT", Value: value, Purpose: purpose}
}
