package main

import (
	"context"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"syscall"
	"testing"
)

// This opt-in fixture is compiled only into the Go test binary. The production
// executable has neither a mailbox endpoint nor fake mail/DNS/CA providers.
func TestBrowserFixture(t *testing.T) {
	if os.Getenv("FREESSL_BROWSER_FIXTURE") != "1" {
		t.Skip("opt-in local browser fixture")
	}
	a, mail, dns, _ := testApp(t)
	configureTestDelegation(t, a, dns)
	listener, err := net.Listen("tcp", "127.0.0.1:18090")
	if err != nil {
		t.Fatal(err)
	}
	a.cfg.Origin = "http://" + listener.Addr().String()
	staticDir := "dist"
	if _, e := os.Stat(filepath.Join(staticDir, "index.html")); e != nil {
		staticDir = "../dist" // go test starts in the server package directory.
	}
	a.cfg.StaticDir, err = filepath.Abs(staticDir)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = os.Stat(filepath.Join(a.cfg.StaticDir, "index.html")); err != nil {
		t.Fatal("build the frontend before starting the browser fixture")
	}
	mux := http.NewServeMux()
	if os.Getenv("FREESSL_BROWSER_PREVIEW") == "1" {
		installPreviewRoutes(t, a, mail, dns, mux)
	}
	mux.HandleFunc("GET /_fixture/mailbox", func(w http.ResponseWriter, r *http.Request) {
		code := regexp.MustCompile(`\b[0-9]{8}\b`).FindString(mail.latest(r.URL.Query().Get("email")))
		writeJSON(w, 200, map[string]string{"code": code})
	})
	// Simulate the user adding TXT in their DNS console. Test binary only.
	mux.HandleFunc("POST /_fixture/dns-records", func(w http.ResponseWriter, r *http.Request) {
		var records []ManualTXT
		if !decode(w, r, &records) {
			return
		}
		dns.mu.Lock()
		for _, record := range records {
			dns.records[record.Name] = append(dns.records[record.Name], record.Value)
		}
		dns.mu.Unlock()
		writeJSON(w, 200, map[string]bool{"ok": true})
	})
	mux.HandleFunc("POST /_fixture/cname-records", func(w http.ResponseWriter, r *http.Request) {
		var entries []DNSDelegation
		if !decode(w, r, &entries) {
			return
		}
		dns.mu.Lock()
		for _, d := range entries {
			dns.cnames[d.Name] = d.Target
		}
		dns.mu.Unlock()
		writeJSON(w, 200, map[string]bool{"ok": true})
	})
	mux.Handle("/", a.routes())
	server := &http.Server{Handler: mux}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	done := make(chan struct{})
	go func() { defer close(done); a.background(ctx) }()
	go func() { _ = server.Serve(listener) }()
	t.Logf("browser fixture ready: %s", a.cfg.Origin)
	<-ctx.Done()
	_ = server.Close()
	<-done
}
