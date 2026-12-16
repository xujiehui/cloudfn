package main

import (
	"crypto/hmac"
	"fmt"
	"net/http"
)

// A separate bearer token allows a local monitoring agent to scrape aggregate
// health without holding an administrator session or access to private material.
func (a *App) metrics(w http.ResponseWriter, r *http.Request) {
	if a.cfg.MetricsToken == "" {
		http.NotFound(w, r)
		return
	}
	if !hmac.Equal([]byte(r.Header.Get("Authorization")), []byte("Bearer "+a.cfg.MetricsToken)) {
		apiError(w, 401, "metrics_unauthorized", "监控鉴权失败")
		return
	}
	type metric struct{ name, help, query string }
	metrics := []metric{
		{"users", "Registered accounts", "SELECT count(*) FROM users"},
		{"certificates", "Managed certificate requests", "SELECT count(*) FROM certificates WHERE status!='revoked'"},
		{"jobs_queued", "Queued jobs", "SELECT count(*) FROM jobs WHERE status='queued'"},
		{"jobs_running", "Running jobs", "SELECT count(*) FROM jobs WHERE status='running'"},
		{"jobs_waiting_dns", "Jobs waiting for user DNS configuration", "SELECT count(*) FROM jobs WHERE status='waiting_dns'"},
		{"delegations_active", "Active CNAME delegations", "SELECT count(*) FROM delegations WHERE disabled=0"},
		{"jobs_failed", "Jobs requiring intervention", "SELECT count(*) FROM jobs WHERE status='failed'"},
		{"dns_cleanup_pending", "Uncleaned DNS journal entries", "SELECT count(*) FROM dns_journal WHERE cleaned=0"},
		{"mail_failed", "Undelivered notices", "SELECT count(*) FROM notices WHERE status='failed'"},
		{"oldest_queued_seconds", "Age of oldest runnable job", fmt.Sprintf("SELECT COALESCE(max(%d-created_at),0) FROM jobs WHERE status='queued' AND next_at<=%d", stamp(a.now()), stamp(a.now()))},
		{"certificates_expiring", "Latest managed certificates expiring within three days", fmt.Sprintf("SELECT count(*) FROM certificates c JOIN versions v ON v.id=c.latest_version WHERE c.status='issued' AND v.not_after<%d", stamp(a.now())+3*86400)},
	}
	body := ""
	for _, metric := range metrics {
		var value int64
		if err := a.db.QueryRowContext(r.Context(), metric.query).Scan(&value); err != nil {
			apiError(w, 503, "metrics_unavailable", "无法读取监控指标")
			return
		}
		body += fmt.Sprintf("# HELP freessl_%s %s\n# TYPE freessl_%s gauge\nfreessl_%s %d\n", metric.name, metric.help, metric.name, metric.name, max(int64(0), value))
	}
	w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write([]byte(body))
}
