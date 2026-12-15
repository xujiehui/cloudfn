package main

import (
	"context"
	"errors"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/go-acme/lego/v5/challenge"
)

type interruptedIssuer struct {
	Issuer
	entered chan struct{}
}

func (i *interruptedIssuer) Issue(ctx context.Context, _ Job, _ Certificate, _ map[string]Credential) (Material, error) {
	close(i.entered)
	<-ctx.Done()
	return Material{}, ctx.Err()
}

func TestCredentialUpdateInterruptsAndRetriesWithNewSecret(t *testing.T) {
	a, mail, dns, issuer := testApp(t)
	u, cookie := loginUser(t, a, mail, "one@example.com")
	credential := addCredential(t, a, cookie, "dnspod", "example.com")
	certID, jobID := applyCertificate(t, a, cookie, []Binding{{Domain: "example.com", CredentialID: credential}}, "first")
	paused := &interruptedIssuer{Issuer: issuer, entered: make(chan struct{})}
	a.issuer = paused
	j, e := a.claim()
	if e != nil {
		t.Fatal(e)
	}
	done := make(chan struct{})
	go func() { defer close(done); a.runJob(context.Background(), j) }()
	select {
	case <-paused.entered:
	case <-time.After(5 * time.Second):
		t.Fatal("issuer never started")
	}
	w := request(a, "PUT", "/api/dns-credentials/"+credential, credentialInput{Name: "updated", Provider: "dnspod", Zone: "example.com", Secrets: map[string]string{"secretId": "new-test-id", "secretKey": "new-private-test-key"}}, cookie, "")
	if w.Code != 201 {
		t.Fatal(w.Body.String())
	}
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("credential update failed to interrupt worker")
	}
	var state string
	if e = a.db.QueryRow("SELECT status FROM jobs WHERE id=?", jobID).Scan(&state); e != nil || state != "queued" {
		t.Fatalf("interrupted task not retried: %s %v", state, e)
	}
	a.issuer = issuer
	a.dnsFactory = func(c Credential, secrets map[string]string) (challenge.Provider, error) {
		if secrets["secretKey"] != "new-private-test-key" {
			return nil, errors.New("old credential reused")
		}
		return dns, nil
	}
	_, _ = a.db.Exec("UPDATE jobs SET next_at=? WHERE id=?", stamp(a.now()), jobID)
	runNext(t, a)
	cert, e := a.certificate(u.ID, certID)
	if e != nil || cert.Status != "issued" || issuer.issues != 1 {
		t.Fatal("updated credentials not used by retry")
	}
}

func TestWorkerRestartRecoversRunningJobAndTXT(t *testing.T) {
	a, mail, dns, _ := testApp(t)
	u, cookie := loginUser(t, a, mail, "one@example.com")
	credential := addCredential(t, a, cookie, "dnspod", "example.com")
	certID, jobID := applyCertificate(t, a, cookie, []Binding{{Domain: "example.com", CredentialID: credential}}, "first")
	j, e := a.claim()
	if e != nil {
		t.Fatal(e)
	}
	c, _ := a.credential(u.ID, credential)
	router, e := a.newRouter(j, []Binding{{Domain: "example.com", CredentialID: credential}}, map[string]Credential{credential: c})
	if e != nil {
		t.Fatal(e)
	}
	if e = router.Present(context.Background(), "example.com", "interrupted-token", "interrupted-key.auth"); e != nil {
		t.Fatal(e)
	}
	dns.records["_acme-challenge.example.com."] = append(dns.records["_acme-challenge.example.com."], "unrelated-user-record")
	// Simulate a fresh process using the same persisted database and DNS state.
	restarted := &App{cfg: a.cfg, db: a.db, vault: a.vault, mailer: mail, now: time.Now, running: map[string]context.CancelFunc{}, wake: make(chan struct{}, 1), dnsFactory: a.dnsFactory, lookupTXT: dns.lookup}
	restarted.issuer = &fakeIssuer{app: restarted}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); restarted.background(ctx) }()
	defer func() { cancel(); <-done }()
	deadline := time.Now().Add(5 * time.Second)
	var state string
	for time.Now().Before(deadline) {
		_ = a.db.QueryRow("SELECT status FROM jobs WHERE id=?", jobID).Scan(&state)
		if state == "succeeded" {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if state != "succeeded" {
		t.Fatalf("restart did not recover job: %s", state)
	}
	cert, e := a.certificate(u.ID, certID)
	if e != nil || len(cert.Versions) != 1 {
		t.Fatal("recovered job did not store certificate")
	}
	values, _ := dns.lookup(context.Background(), "_acme-challenge.example.com.")
	if len(values) != 1 || values[0] != "unrelated-user-record" {
		t.Fatalf("restart cleanup changed unrelated records: %v", values)
	}
	var attempts int
	_ = a.db.QueryRow("SELECT attempts FROM jobs WHERE id=?", jobID).Scan(&attempts)
	if attempts != 2 {
		t.Fatal("interrupted attempt was not retained")
	}
}

func TestDNSRevocationBlocksRenewalBeforeCA(t *testing.T) {
	a, mail, dns, issuer := testApp(t)
	u, cookie := loginUser(t, a, mail, "one@example.com")
	credential := addCredential(t, a, cookie, "dnspod", "example.com")
	certID, _ := applyCertificate(t, a, cookie, []Binding{{Domain: "example.com", CredentialID: credential}}, "first")
	runNext(t, a)
	old, _ := a.certificate(u.ID, certID)
	dns.deny = true
	if _, e := a.enqueue(u.ID, certID, "", "renew", ""); e != nil {
		t.Fatal(e)
	}
	runNext(t, a)
	cert, _ := a.certificate(u.ID, certID)
	if issuer.issues != 1 || *cert.LatestVersion != *old.LatestVersion || !strings.Contains(cert.Error, "权限") {
		t.Fatalf("revoked DNS authorization reached CA: %+v", cert)
	}
}

func TestAdminFailedJobRetryAndAccountCap(t *testing.T) {
	a, mail, _, issuer := testApp(t)
	user, cookie := loginUser(t, a, mail, "one@example.com")
	admin, adminCookie := loginUser(t, a, mail, "admin@example.com")
	if request(a, "GET", "/api/admin/overview", nil, cookie, "").Code != 403 {
		t.Fatal("non-admin accessed overview")
	}
	credential := addCredential(t, a, cookie, "dnspod", "example.com")
	certID, jobID := applyCertificate(t, a, cookie, []Binding{{Domain: "example.com", CredentialID: credential}}, "first")
	issuer.fail = errors.New("private-provider-response")
	runNext(t, a)
	w := request(a, "GET", "/api/admin/overview", nil, adminCookie, "")
	if w.Code != 200 || strings.Contains(w.Body.String(), "private-provider-response") || len(bodyMap(t, w)["failedTasks"].([]any)) != 1 {
		t.Fatal("admin failed-job overview not safe or complete")
	}
	path := "/api/admin/jobs/" + jobID + "/retry"
	if request(a, "POST", path, map[string]any{}, cookie, "").Code != 403 {
		t.Fatal("non-admin retried another user's task")
	}
	_, _ = a.db.Exec("UPDATE sessions SET verified_at=verified_at-601 WHERE user_id=?", admin.ID)
	if request(a, "POST", path, map[string]any{}, adminCookie, "").Code != 403 {
		t.Fatal("admin retry did not require recent verification")
	}
	_, _ = a.db.Exec("UPDATE sessions SET verified_at=? WHERE user_id=?", stamp(a.now()), admin.ID)
	issuer.fail = nil
	if w = request(a, "POST", path, map[string]any{}, adminCookie, ""); w.Code != 202 {
		t.Fatal(w.Body.String())
	}
	runNext(t, a)
	cert, _ := a.certificate(user.ID, certID)
	if cert.Status != "issued" {
		t.Fatal("admin retry did not complete")
	}
	a.cfg.MaxUsers = 2
	w = request(a, "POST", "/api/auth/code", map[string]string{"email": "third@example.com"}, nil, "")
	challenge := bodyMap(t, w)["challengeId"].(string)
	code := regexp.MustCompile(`\b[0-9]{8}\b`).FindString(mail.latest("third@example.com"))
	if request(a, "POST", "/api/auth/verify", map[string]string{"challengeId": challenge, "code": code}, nil, "").Code != 403 {
		t.Fatal("trial account cap bypassed")
	}
}

func TestConcurrentRequestsEnforceQuotaAndIdempotency(t *testing.T) {
	a, mail, _, _ := testApp(t)
	_, cookie := loginUser(t, a, mail, "one@example.com")
	credential := addCredential(t, a, cookie, "dnspod", "example.com")
	var wg sync.WaitGroup
	responses := make(chan int, 12)
	for i := 0; i < 12; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			w := request(a, "POST", "/api/certificates", map[string]any{"name": "concurrent", "bindings": []Binding{{Domain: "example.com", CredentialID: credential}}}, cookie, "")
			responses <- w.Code
		}()
	}
	wg.Wait()
	close(responses)
	ok, limited := 0, 0
	for status := range responses {
		switch status {
		case 202:
			ok++
		case 429:
			limited++
		default:
			t.Errorf("unexpected status: %d", status)
		}
	}
	if ok != 3 || limited != 9 {
		t.Fatalf("concurrent quota: accepted=%d limited=%d", ok, limited)
	}
}

func TestCertificateCapacityReservesPendingAndReleasesFailedOrExpired(t *testing.T) {
	a, mail, _, issuer := testApp(t)
	a.cfg.MaxCertificates = 1
	u, cookie := loginUser(t, a, mail, "one@example.com")
	credential := addCredential(t, a, cookie, "dnspod", "example.com")
	bindings := []Binding{{Domain: "example.com", CredentialID: credential}}
	first, _ := applyCertificate(t, a, cookie, bindings, "capacity-first")
	input := map[string]any{"name": "another request", "bindings": bindings}
	if request(a, "POST", "/api/certificates", input, cookie, "capacity-pending").Code != 429 {
		t.Fatal("pending order did not reserve capacity")
	}
	issuer.fail = errors.New("synthetic CA failure")
	runNext(t, a)
	second, _ := applyCertificate(t, a, cookie, bindings, "capacity-after-failure")
	issuer.fail = nil
	runNext(t, a)
	if request(a, "POST", "/api/certificates", input, cookie, "capacity-valid").Code != 429 {
		t.Fatal("valid certificate did not retain capacity")
	}
	if request(a, "POST", "/api/certificates/"+first+"/reissue", map[string]any{}, cookie, "capacity-reactivate").Code != 429 {
		t.Fatal("failed request reactivation bypassed capacity")
	}
	cert, _ := a.certificate(u.ID, second)
	if cert.Status != "issued" {
		t.Fatal("replacement request did not issue")
	}
	future := a.now().Add(65 * 24 * time.Hour)
	a.now = func() time.Time { return future }
	_, _ = a.db.Exec("UPDATE sessions SET expires_at=?,verified_at=? WHERE user_id=?", stamp(future.Add(time.Hour)), stamp(future), u.ID)
	applyCertificate(t, a, cookie, bindings, "capacity-after-expiry")
}

func TestOverlappingZonesSerializeActualTXTName(t *testing.T) {
	a, mail, dns, _ := testApp(t)
	u, cookie := loginUser(t, a, mail, "one@example.com")
	root := addCredential(t, a, cookie, "dnspod", "example.com")
	child := addCredential(t, a, cookie, "dnspod", "shop.example.com")
	rootCredential, _ := a.credential(u.ID, root)
	childCredential, _ := a.credential(u.ID, child)
	if e := a.present(context.Background(), Job{ID: "root-zone-job"}, rootCredential, dns, "shop.example.com", "token-1", "key-1.auth"); e != nil {
		t.Fatal(e)
	}
	e := a.present(context.Background(), Job{ID: "child-zone-job"}, childCredential, dns, "shop.example.com", "token-2", "key-2.auth")
	var issue *IssueError
	if !errors.As(e, &issue) || issue.Code != "zone_busy" || dns.presents != 1 {
		t.Fatalf("overlapping zones wrote the same TXT concurrently: %v", e)
	}
}
