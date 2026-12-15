package main

import (
	"net/http/httptest"
	"strings"
	"testing"
)

func TestMetricsSeparateAuthorizationAndNoTenantData(t *testing.T) {
	a, mail, _, _ := testApp(t)
	_, _ = loginUser(t, a, mail, "one@example.com")
	if request(a, "GET", "/internal/metrics", nil, nil, "").Code != 404 {
		t.Fatal("unconfigured metrics exposed")
	}
	a.cfg.MetricsToken = "isolated-metrics-private-token-12345"
	if request(a, "GET", "/internal/metrics", nil, nil, "").Code != 401 {
		t.Fatal("unauthorized metrics exposed")
	}
	r := httptest.NewRequest("GET", "/internal/metrics", nil)
	r.Header.Set("Authorization", "Bearer "+a.cfg.MetricsToken)
	w := httptest.NewRecorder()
	a.routes().ServeHTTP(w, r)
	if w.Code != 200 || !strings.Contains(w.Body.String(), "freessl_users 1") || strings.Contains(w.Body.String(), "one@example.com") || strings.Contains(w.Body.String(), a.cfg.MetricsToken) {
		t.Fatalf("unsafe or invalid metrics: %d %s", w.Code, w.Body.String())
	}
}
