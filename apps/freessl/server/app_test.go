package main

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/go-acme/lego/v5/acme"
	"github.com/go-acme/lego/v5/challenge"
	"github.com/go-acme/lego/v5/challenge/dns01"
)

type memoryMail struct {
	mu       sync.Mutex
	messages map[string][]string
	fail     bool
}

func (m *memoryMail) Send(_ context.Context, to, subject, body string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.fail {
		return errors.New("mail unavailable")
	}
	m.messages[to] = append(m.messages[to], subject+"\n"+body)
	return nil
}
func (m *memoryMail) latest(to string) string {
	m.mu.Lock()
	defer m.mu.Unlock()
	messages := m.messages[to]
	if len(messages) == 0 {
		return ""
	}
	return messages[len(messages)-1]
}

type fakeDNS struct {
	mu       sync.Mutex
	records  map[string][]string
	cnames   map[string]string
	deny     bool
	presents int
	cleanups int
}

func (*fakeDNS) Timeout() (time.Duration, time.Duration) { return time.Second, time.Millisecond }

func (d *fakeDNS) Present(ctx context.Context, domain, token, keyAuth string) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.deny {
		return errors.New("denied")
	}
	info := dns01.GetChallengeInfo(ctx, domain, keyAuth)
	d.records[info.EffectiveFQDN] = append(d.records[info.EffectiveFQDN], info.Value)
	d.presents++
	return nil
}
func (d *fakeDNS) CleanUp(ctx context.Context, domain, token, keyAuth string) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.deny {
		return errors.New("denied")
	}
	info := dns01.GetChallengeInfo(ctx, domain, keyAuth)
	out := []string{}
	for _, value := range d.records[info.EffectiveFQDN] {
		if value != info.Value {
			out = append(out, value)
		}
	}
	d.records[info.EffectiveFQDN] = out
	d.cleanups++
	return nil
}
func (d *fakeDNS) lookup(_ context.Context, name string) ([]string, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	for i := 0; i < 8; i++ {
		target := d.cnames[name]
		if target == "" {
			break
		}
		name = target
	}
	return append([]string{}, d.records[name]...), nil
}

type fakeIssuer struct {
	mu      sync.Mutex
	app     *App
	fail    error
	issues  int
	revoked int
	ari     time.Time
}

func (f *fakeIssuer) Issue(ctx context.Context, j Job, c Certificate, creds map[string]Credential) (Material, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.issues++
	if f.fail != nil {
		return Material{}, f.fail
	}
	router, e := f.app.challengeRouter(j, c, creds)
	if e != nil {
		return Material{}, e
	}
	for _, d := range c.Domains {
		token, key := id(), id()+"."+id()
		if e = router.Present(ctx, strings.TrimPrefix(d, "*."), token, key); e != nil {
			return Material{}, e
		}
		if e = router.CleanUp(ctx, strings.TrimPrefix(d, "*."), token, key); e != nil {
			return Material{}, e
		}
	}
	return testMaterial(c.Domains, f.app.now(), 64*24*time.Hour)
}
func (f *fakeIssuer) Revoke(context.Context, Material) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.revoked++
	return f.fail
}
func (f *fakeIssuer) Renewal(context.Context, Material) (time.Time, time.Time, error) {
	return f.ari, f.app.now().Add(time.Hour), nil
}
func testMaterial(domains []string, now time.Time, lifetime time.Duration) (Material, error) {
	caKey, e := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if e != nil {
		return Material{}, e
	}
	ca := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "Test CA"}, IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign, NotBefore: now.Add(-time.Hour), NotAfter: now.Add(365 * 24 * time.Hour), SubjectKeyId: []byte{1, 2, 3}}
	raw, e := x509.CreateCertificate(rand.Reader, ca, ca, caKey.Public(), caKey)
	if e != nil {
		return Material{}, e
	}
	ca, _ = x509.ParseCertificate(raw)
	key, e := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if e != nil {
		return Material{}, e
	}
	serial, _ := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 100))
	leaf := &x509.Certificate{SerialNumber: serial, DNSNames: domains, NotBefore: now, NotAfter: now.Add(lifetime), ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}, KeyUsage: x509.KeyUsageDigitalSignature, AuthorityKeyId: ca.SubjectKeyId}
	cert, e := x509.CreateCertificate(rand.Reader, leaf, ca, key.Public(), caKey)
	if e != nil {
		return Material{}, e
	}
	private, e := x509.MarshalPKCS8PrivateKey(key)
	return Material{Certificate: pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: cert}), IssuerCertificate: pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: raw}), PrivateKey: pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: private})}, e
}
func TestMain(m *testing.M) { _ = os.Setenv("LEGO_DISABLE_CNAME_SUPPORT", "true"); os.Exit(m.Run()) }
func testApp(t *testing.T) (*App, *memoryMail, *fakeDNS, *fakeIssuer) {
	t.Helper()
	db, e := openDB(filepath.Join(t.TempDir(), "test.sqlite"))
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { db.Close() })
	v := &Vault{Current: "v1", Keys: map[string][]byte{"v1": bytes.Repeat([]byte{7}, 32)}}
	mail := &memoryMail{messages: map[string][]string{}}
	dns := &fakeDNS{records: map[string][]string{}}
	a := &App{cfg: Config{OperatorName: "CloudFn test operator", Origin: "https://freessl.test", Contact: "ops@example.com", MaxUsers: 100, MaxCertificates: 1000, Workers: 2, Environment: "staging", Admins: map[string]bool{"admin@example.com": true}}, db: db, vault: v, mailer: mail, now: time.Now, running: map[string]context.CancelFunc{}, wake: make(chan struct{}, 1), lookupTXT: dns.lookup}
	a.dnsFactory = func(Credential, map[string]string) (challenge.Provider, error) { return dns, nil }
	issuer := &fakeIssuer{app: a}
	a.issuer = issuer
	return a, mail, dns, issuer
}
func request(a *App, method, path string, body any, cookie *http.Cookie, idem string) *httptest.ResponseRecorder {
	var raw io.Reader
	if body != nil {
		raw = strings.NewReader(jsonText(body))
	}
	r := httptest.NewRequest(method, path, raw)
	r.Header.Set("Origin", a.cfg.Origin)
	r.Header.Set("Content-Type", "application/json")
	if cookie != nil {
		r.AddCookie(cookie)
	}
	r.Header.Set("Idempotency-Key", idem)
	w := httptest.NewRecorder()
	a.routes().ServeHTTP(w, r)
	return w
}
func bodyMap(t *testing.T, w *httptest.ResponseRecorder) map[string]any {
	t.Helper()
	var v map[string]any
	if e := json.Unmarshal(w.Body.Bytes(), &v); e != nil {
		t.Fatalf("response %d: %s", w.Code, w.Body.String())
	}
	return v
}
func loginUser(t *testing.T, a *App, m *memoryMail, email string) (User, *http.Cookie) {
	t.Helper()
	w := request(a, "POST", "/api/auth/code", map[string]string{"email": email}, nil, "")
	if w.Code != 202 {
		t.Fatalf("send OTP: %d %s", w.Code, w.Body.String())
	}
	key := bodyMap(t, w)["challengeId"].(string)
	code := regexp.MustCompile(`\b[0-9]{8}\b`).FindString(m.latest(email))
	w = request(a, "POST", "/api/auth/verify", map[string]string{"challengeId": key, "code": code}, nil, "")
	if w.Code != 200 {
		t.Fatalf("verify OTP: %d %s", w.Code, w.Body.String())
	}
	var user User
	_ = json.Unmarshal(w.Body.Bytes(), &user)
	cookies := w.Result().Cookies()
	if len(cookies) != 1 {
		t.Fatal("missing session cookie")
	}
	return user, cookies[0]
}
func addCredential(t *testing.T, a *App, cookie *http.Cookie, providerName, zone string) string {
	t.Helper()
	s := map[string]string{"secretId": "test-secret-id", "secretKey": "secret-token-private"}
	if providerName == "alidns" {
		s = map[string]string{"accessKeyId": "test-access-key", "accessKeySecret": "secret-token-private"}
	}
	if providerName == "cloudflare" {
		s = map[string]string{"apiToken": "secret-token-private"}
	}
	w := request(a, "POST", "/api/dns-credentials", credentialInput{Name: "My DNS", Provider: providerName, Zone: zone, Secrets: s}, cookie, "")
	if w.Code != 201 {
		t.Fatalf("credential: %d %s", w.Code, w.Body.String())
	}
	return bodyMap(t, w)["id"].(string)
}
func applyCertificate(t *testing.T, a *App, cookie *http.Cookie, bindings []Binding, idem string) (string, string) {
	t.Helper()
	w := request(a, "POST", "/api/certificates", map[string]any{"name": "My website", "bindings": bindings, "keyType": "ec256", "autoRenew": true}, cookie, idem)
	if w.Code != 202 {
		t.Fatalf("apply: %d %s", w.Code, w.Body.String())
	}
	m := bodyMap(t, w)
	return m["id"].(string), m["jobId"].(string)
}
func runNext(t *testing.T, a *App) Job {
	t.Helper()
	j, e := a.claim()
	if e != nil {
		t.Fatal(e)
	}
	a.runJob(context.Background(), j)
	return j
}

func TestAuthenticationIsolationAndOTP(t *testing.T) {
	a, m, _, _ := testApp(t)
	u, cookie := loginUser(t, a, m, "one@example.com")
	if !cookie.Secure || !cookie.HttpOnly || cookie.SameSite != http.SameSiteStrictMode {
		t.Fatal("unsafe session cookie")
	}
	other, otherCookie := loginUser(t, a, m, "two@example.com")
	if u.ID == other.ID {
		t.Fatal("identity collision")
	}
	credential := addCredential(t, a, cookie, "cloudflare", "example.com")
	w := request(a, "GET", "/api/dns-credentials", nil, cookie, "")
	if strings.Contains(w.Body.String(), "secret-token-private") || strings.Contains(w.Body.String(), "apiToken") {
		t.Fatal("credential leak")
	}
	w = request(a, "PUT", "/api/dns-credentials/"+credential, credentialInput{Name: "stolen", Provider: "cloudflare", Zone: "example.com", Secrets: map[string]string{"apiToken": "stolen-secret"}}, otherCookie, "")
	if w.Code != 404 {
		t.Fatal("cross-user credential update allowed")
	}
	cert, job := applyCertificate(t, a, cookie, []Binding{{Domain: "www.example.com", CredentialID: credential}}, "same-request")
	for _, path := range []string{"/api/certificates/" + cert, "/api/jobs/" + job} {
		if w = request(a, "GET", path, nil, otherCookie, ""); w.Code != 404 {
			t.Fatalf("cross-user read %s: %d", path, w.Code)
		}
	}
	for _, code := range []string{"00000000", "11111111", "22222222", "33333333", "44444444"} {
		w = request(a, "POST", "/api/auth/verify", map[string]string{"challengeId": id(), "code": code}, nil, "")
		if w.Code != 400 {
			t.Fatal("unknown OTP accepted")
		}
	}
	r := httptest.NewRequest("POST", "/api/auth/logout", strings.NewReader("{}"))
	r.Header.Set("Origin", "https://evil.test")
	r.Header.Set("Content-Type", "application/json")
	r.AddCookie(cookie)
	w = httptest.NewRecorder()
	a.routes().ServeHTTP(w, r)
	if w.Code != 403 {
		t.Fatal("cross-site write accepted")
	}
	w = request(a, "POST", "/api/auth/code", map[string]string{"email": "one@example.com"}, nil, "")
	if w.Code != 429 {
		t.Fatal("OTP rate limit missing")
	}
	w = request(a, "POST", "/api/auth/logout", map[string]string{}, cookie, "")
	if w.Code != 200 {
		t.Fatal("logout failed")
	}
	if w = request(a, "GET", "/api/auth/me", nil, cookie, ""); w.Code != 401 {
		t.Fatal("logout did not revoke session")
	}
}
func TestOTPAttemptsMailFailureAndDisabledAccount(t *testing.T) {
	a, m, _, _ := testApp(t)
	w := request(a, "POST", "/api/auth/code", map[string]string{"email": "one@example.com"}, nil, "")
	key := bodyMap(t, w)["challengeId"].(string)
	code := regexp.MustCompile(`\b[0-9]{8}\b`).FindString(m.latest("one@example.com"))
	wrong := "00000000"
	if code == wrong {
		wrong = "99999999"
	}
	for i := 0; i < 5; i++ {
		if request(a, "POST", "/api/auth/verify", map[string]string{"challengeId": key, "code": wrong}, nil, "").Code != 400 {
			t.Fatal("bad OTP accepted")
		}
	}
	if request(a, "POST", "/api/auth/verify", map[string]string{"challengeId": key, "code": code}, nil, "").Code != 400 {
		t.Fatal("attempt limit bypassed")
	}
	m.fail = true
	if request(a, "POST", "/api/auth/code", map[string]string{"email": "mailfail@example.com"}, nil, "").Code != 503 {
		t.Fatal("mail error hidden")
	}
	var n int
	_ = a.db.QueryRow("SELECT count(*) FROM codes WHERE email='mailfail@example.com'").Scan(&n)
	if n != 0 {
		t.Fatal("undelivered OTP retained")
	}
	m.fail = false
	u, c := loginUser(t, a, m, "two@example.com")
	if e := a.disableUser(u.ID, true); e != nil {
		t.Fatal(e)
	}
	if request(a, "GET", "/api/auth/me", nil, c, "").Code != 401 {
		t.Fatal("disabled user remains authenticated")
	}
}
func TestIssuanceMixedProvidersDownloadsAndRevocation(t *testing.T) {
	a, m, dns, issuer := testApp(t)
	u, cookie := loginUser(t, a, m, "one@example.com")
	bindings := []Binding{}
	for index, providerName := range []string{"dnspod", "alidns", "cloudflare"} {
		zone := []string{"example.com", "example.net", "example.org"}[index]
		cred := addCredential(t, a, cookie, providerName, zone)
		bindings = append(bindings, Binding{Domain: zone, CredentialID: cred}, Binding{Domain: "*." + zone, CredentialID: cred})
	}
	key, _ := applyCertificate(t, a, cookie, bindings, "first")
	runNext(t, a)
	cert, e := a.certificate(u.ID, key)
	if e != nil || cert.Status != "issued" || len(cert.Versions) != 1 {
		t.Fatalf("issue failed: %+v %v", cert, e)
	}
	if dns.presents < 9 || dns.presents != dns.cleanups {
		t.Fatalf("DNS not cleaned: present=%d cleanup=%d", dns.presents, dns.cleanups)
	}
	w := request(a, "GET", "/api/certificates/"+key+"/versions/"+*cert.LatestVersion+"/download", nil, cookie, "")
	if w.Code != 200 {
		t.Fatalf("download %d %s", w.Code, w.Body.String())
	}
	z, e := zip.NewReader(bytes.NewReader(w.Body.Bytes()), int64(w.Body.Len()))
	if e != nil || len(z.File) != 4 {
		t.Fatal("invalid ZIP")
	}
	for _, f := range z.File {
		if f.Mode().Perm() != 0600 {
			t.Fatal("unsafe ZIP permissions")
		}
	}
	_, other := loginUser(t, a, m, "other@example.com")
	if request(a, "GET", "/api/certificates/"+key+"/versions/"+*cert.LatestVersion+"/download", nil, other, "").Code != 404 {
		t.Fatal("cross-user key download")
	}
	_, _ = a.db.Exec("UPDATE sessions SET verified_at=verified_at-601 WHERE user_id=?", u.ID)
	if request(a, "GET", "/api/certificates/"+key+"/versions/"+*cert.LatestVersion+"/download", nil, cookie, "").Code != 403 {
		t.Fatal("old session downloaded private key")
	}
	_, _ = a.db.Exec("UPDATE sessions SET verified_at=? WHERE user_id=?", stamp(a.now()), u.ID)
	w = request(a, "POST", "/api/certificates/"+key+"/revoke", map[string]any{}, cookie, "revoke")
	if w.Code != 202 {
		t.Fatal(w.Body.String())
	}
	runNext(t, a)
	cert, _ = a.certificate(u.ID, key)
	if cert.Status != "revoked" || issuer.revoked != 1 {
		t.Fatal("revocation failed")
	}
	if request(a, "GET", "/api/certificates/"+key+"/versions/"+*cert.LatestVersion+"/download", nil, cookie, "").Code != 409 {
		t.Fatal("revoked certificate downloadable")
	}
}
func TestIdempotencyQuotasAndLocking(t *testing.T) {
	a, m, _, _ := testApp(t)
	_, cookie := loginUser(t, a, m, "one@example.com")
	cred := addCredential(t, a, cookie, "dnspod", "example.com")
	bindings := []Binding{{Domain: "example.com", CredentialID: cred}}
	first, j1 := applyCertificate(t, a, cookie, bindings, "same")
	second, j2 := applyCertificate(t, a, cookie, bindings, "same")
	if first != second || j1 != j2 {
		t.Fatal("duplicate issuance")
	}
	applyCertificate(t, a, cookie, []Binding{{Domain: "www.example.com", CredentialID: cred}}, "second")
	applyCertificate(t, a, cookie, []Binding{{Domain: "api.example.com", CredentialID: cred}}, "third")
	if request(a, "POST", "/api/certificates", map[string]any{"name": "over quota", "keyType": "ec256", "bindings": bindings}, cookie, "fourth").Code != 429 {
		t.Fatal("daily quota exceeded")
	}
	if e := a.lockZones(Job{ID: j1}, []string{"example.com"}); e != nil {
		t.Fatal(e)
	}
	if e := a.lockZones(Job{ID: j2 + "other"}, []string{"example.com"}); e == nil {
		t.Fatal("zone lock bypassed")
	}
}
func TestRenewalARIAndFailureKeepsPreviousVersion(t *testing.T) {
	a, m, _, issuer := testApp(t)
	u, cookie := loginUser(t, a, m, "one@example.com")
	cred := addCredential(t, a, cookie, "cloudflare", "example.com")
	key, _ := applyCertificate(t, a, cookie, []Binding{{Domain: "example.com", CredentialID: cred}}, "first")
	runNext(t, a)
	cert, _ := a.certificate(u.ID, key)
	old := *cert.LatestVersion
	issuer.ari = a.now().Add(-time.Minute)
	a.schedule(context.Background())
	j, e := a.claim()
	if e != nil || j.Kind != "renew" {
		t.Fatalf("ARI did not schedule renewal: %+v %v", j, e)
	}
	issuer.fail = &acme.ProblemDetails{Type: "urn:ietf:params:acme:error:rateLimited", HTTPStatus: 429, RetryAfter: 4 * time.Hour}
	a.runJob(context.Background(), j)
	cert, _ = a.certificate(u.ID, key)
	if *cert.LatestVersion != old || cert.Status != "issued" {
		t.Fatal("failed renewal replaced existing certificate")
	}
	var next int64
	_ = a.db.QueryRow("SELECT next_at FROM jobs WHERE id=?", j.ID).Scan(&next)
	if next < stamp(a.now().Add(3*time.Hour+59*time.Minute)) {
		t.Fatal("Retry-After ignored")
	}
	for _, days := range []int{90, 64, 45, 6} {
		start := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
		end := start.Add(time.Duration(days) * 24 * time.Hour)
		want := start.Add(end.Sub(start) * 2 / 3)
		if !fallbackRenewal(start, end).Equal(want) {
			t.Fatal("fixed renewal interval")
		}
	}
}
func TestDNSJournalRecoveryAndEncryption(t *testing.T) {
	a, m, dns, _ := testApp(t)
	u, cookie := loginUser(t, a, m, "one@example.com")
	key := addCredential(t, a, cookie, "cloudflare", "example.com")
	c, _ := a.credential(u.ID, key)
	s, _ := a.secrets(c)
	p, _ := a.dnsProvider(c, s)
	job := Job{ID: id(), UserID: u.ID}
	if e := a.present(context.Background(), job, c, p, "example.com", "token", "key.authorization"); e != nil {
		t.Fatal(e)
	}
	info := dns01.GetChallengeInfo(context.Background(), "example.com", "key.authorization")
	dns.records[info.EffectiveFQDN] = append(dns.records[info.EffectiveFQDN], "unrelated-existing-record")
	var sealed []byte
	_ = a.db.QueryRow("SELECT sealed FROM dns_journal WHERE job_id=?", job.ID).Scan(&sealed)
	if bytes.Contains(sealed, []byte("secret-token-private")) || bytes.Contains(sealed, []byte("key.authorization")) {
		t.Fatal("journal contains plaintext secrets")
	}
	// Constructing a fresh provider uses no in-memory creation IDs.
	if e := a.cleanupJob(context.Background(), job.ID); e != nil {
		t.Fatal(e)
	}
	values, _ := dns.lookup(context.Background(), info.EffectiveFQDN)
	if len(values) != 1 || values[0] != "unrelated-existing-record" {
		t.Fatal("cleanup removed another record")
	}
	if e := a.cleanupJob(context.Background(), job.ID); e != nil {
		t.Fatal("cleanup not idempotent")
	}
	if _, e := a.vault.open("credential:wrong-owner:"+key, c.Sealed); e == nil {
		t.Fatal("AAD permits ciphertext swapping")
	}
}
func TestBackupRestoreRotation(t *testing.T) {
	a, m, _, _ := testApp(t)
	_, cookie := loginUser(t, a, m, "one@example.com")
	addCredential(t, a, cookie, "cloudflare", "example.com")
	keyFile := filepath.Join(t.TempDir(), "keyring")
	if e := privateWrite(keyFile, []byte("v1:"+base64.StdEncoding.EncodeToString(a.vault.Keys["v1"])+"\n")); e != nil {
		t.Fatal(e)
	}
	path := a.cfg.DBPath
	_ = path
	var databasePath string
	row := a.db.QueryRow("SELECT file FROM pragma_database_list WHERE name='main'")
	_ = row.Scan(&databasePath)
	backup := filepath.Join(t.TempDir(), "backup")
	if e := maintenance([]string{"backup", databasePath, backup}); e != nil {
		t.Fatal(e)
	}
	restored := filepath.Join(t.TempDir(), "restored.sqlite")
	if e := maintenance([]string{"restore", backup, restored, keyFile}); e != nil {
		t.Fatal(e)
	}
	db, e := openDB(restored)
	if e != nil {
		t.Fatal(e)
	}
	defer db.Close()
	v := &Vault{Current: "v2", Keys: map[string][]byte{"v1": a.vault.Keys["v1"], "v2": bytes.Repeat([]byte{9}, 32)}}
	if e = rewrap(db, v); e != nil {
		t.Fatal(e)
	}
	delete(v.Keys, "v1")
	if e = verifyVault(db, v); e != nil {
		t.Fatal("rotation did not rewrap all rows", e)
	}
	var n int
	_ = db.QueryRow("SELECT count(*) FROM sessions").Scan(&n)
	if n != 0 {
		t.Fatal("rotation kept old sessions")
	}
}
func TestDomainValidationAndMaterialMismatch(t *testing.T) {
	for _, bad := range []string{"https://example.com", "127.0.0.1", "localhost", "*.com", "-a.example.com", "a..example.com", "example.com/path"} {
		if _, e := normalizeDomain(bad, true); e == nil {
			t.Fatalf("accepted %s", bad)
		}
	}
	if v, e := normalizeDomain("*.EXAMPLE.COM.", true); e != nil || v != "*.example.com" {
		t.Fatal(v, e)
	}
	m, e := testMaterial([]string{"example.com"}, time.Now(), time.Hour)
	if e != nil {
		t.Fatal(e)
	}
	if _, e = validateMaterial(m, []string{"evil.example.com"}); e == nil {
		t.Fatal("SAN mismatch accepted")
	}
	if inZone("evil-example.com", "example.com") {
		t.Fatal("zone suffix not label aware")
	}
}
