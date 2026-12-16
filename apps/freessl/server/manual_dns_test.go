package main

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"database/sql"
	"encoding/pem"
	"math/big"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestManualSchemaMigrationPreservesLegacyCertificates(t *testing.T) {
	path := filepath.Join(t.TempDir(), "legacy.sqlite")
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	legacyLines := []string{}
	for _, line := range strings.Split(schema, "\n") {
		if !strings.HasPrefix(line, "CREATE TABLE IF NOT EXISTS manual_orders") {
			legacyLines = append(legacyLines, line)
		}
	}
	if _, err = db.Exec(strings.Join(legacyLines, "\n")); err != nil {
		t.Fatal(err)
	}
	_, err = db.Exec("INSERT INTO users(id,email,created_at) VALUES('owner','legacy@example.com',1); INSERT INTO certificates(id,user_id,name,domains,key_type,created_at) VALUES('cert','owner','Legacy','[\"example.com\"]','rsa2048',1)")
	if err != nil {
		t.Fatal(err)
	}
	db.Close()
	for i := 0; i < 2; i++ {
		db, err = openDB(path)
		if err != nil {
			t.Fatal(err)
		}
		a := &App{db: db}
		c, err := a.certificate("owner", "cert")
		if err != nil || c.ValidationMethod != "dns_api" || !c.AutoRenew {
			t.Fatalf("legacy certificate changed: %+v %v", c, err)
		}
		db.Close()
	}
	db, err = openDB(path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	_, err = db.Exec("INSERT INTO jobs(id,user_id,certificate_id,kind,status,next_at,created_at) VALUES('waiting','owner','cert','issue','waiting_dns',1,1)")
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.Exec("INSERT INTO jobs(id,user_id,certificate_id,kind,status,next_at,created_at) VALUES('duplicate','owner','cert','reissue','queued',1,1)")
	if err == nil {
		t.Fatal("waiting DNS request failed to reserve the active certificate slot")
	}
}

// Manual behavior for the opt-in browser fixture; no provider API is called.
func (f *fakeIssuer) PrepareManual(ctx context.Context, c Certificate) (manualState, error) {
	state := manualState{Domains: c.Domains, OrderURL: "fixture:" + id(), PrivateKey: []byte("fixture-private-key"), ExpiresAt: stamp(f.app.now().Add(24 * time.Hour))}
	for _, domain := range c.Domains {
		state.Records = append(state.Records, manualRecord(domain, "域名控制权校验", "_acme-challenge."+strings.TrimPrefix(domain, "*.")+".", id()+id()))
	}
	return state, nil
}
func (f *fakeIssuer) CompleteManual(ctx context.Context, state manualState) (Material, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.issues++
	if f.fail != nil {
		return Material{}, f.fail
	}
	return testMaterial(state.Domains, f.app.now(), 64*24*time.Hour)
}

func applyManual(t *testing.T, a *App, cookie *http.Cookie, keyType string) (string, string) {
	t.Helper()
	w := request(a, "POST", "/api/certificates", map[string]any{"name": "Manual test", "validationMethod": "manual_dns", "keyType": keyType, "autoRenew": true, "bindings": []Binding{{Domain: "example.com"}, {Domain: "*.example.com"}}}, cookie, "manual-first")
	if w.Code != 202 {
		t.Fatalf("manual apply: %d %s", w.Code, w.Body.String())
	}
	m := bodyMap(t, w)
	return m["id"].(string), m["jobId"].(string)
}

func TestManualDNSWaitIsolationExpiryAndKeyRotation(t *testing.T) {
	a, mail, dns, issuer := testApp(t)
	u, cookie := loginUser(t, a, mail, "one@example.com")
	_, other := loginUser(t, a, mail, "two@example.com")
	certID, jobID := applyManual(t, a, cookie, "ec256")
	runNext(t, a)
	c, err := a.certificate(u.ID, certID)
	if err != nil || c.Status != "waiting_dns" || c.AutoRenew || c.ValidationMethod != "manual_dns" || len(c.Bindings) != 0 {
		t.Fatalf("manual state: %+v %v", c, err)
	}
	for _, method := range []string{"GET", "POST"} {
		url := "/api/certificates/" + certID + "/dns-challenges"
		if method == "POST" {
			url += "/check"
		}
		if request(a, method, url, map[string]any{}, other, "").Code != 404 {
			t.Fatal("cross-user manual challenge access")
		}
	}
	w := request(a, "GET", "/api/certificates/"+certID+"/dns-challenges", nil, cookie, "")
	if w.Code != 200 || strings.Contains(w.Body.String(), "fixture-private-key") || strings.Contains(w.Body.String(), "OrderURL") {
		t.Fatal("private order leaked")
	}
	if request(a, "PATCH", "/api/certificates/"+certID, map[string]bool{"autoRenew": true}, cookie, "").Code != 400 {
		t.Fatal("manual auto renewal enabled")
	}
	if _, err = a.enqueue(u.ID, certID, "", "reissue", ""); err == nil {
		t.Fatal("waiting manual job did not reserve certificate")
	}
	if request(a, "POST", "/api/certificates/"+certID+"/dns-challenges/check", map[string]any{}, cookie, "").Code != 202 {
		t.Fatal("check not queued")
	}
	runNext(t, a)
	var status string
	a.db.QueryRow("SELECT status FROM jobs WHERE id=?", jobID).Scan(&status)
	if status != "waiting_dns" || issuer.issues != 0 || dns.presents != 0 || dns.cleanups != 0 {
		t.Fatal("missing manual TXT reached CA or mutated DNS")
	}
	var attempts int
	a.db.QueryRow("SELECT attempts FROM jobs WHERE id=?", jobID).Scan(&attempts)
	if attempts != 0 {
		t.Fatal("waiting for user TXT consumed the CA retry budget")
	}
	var raw []byte
	a.db.QueryRow("SELECT sealed FROM manual_orders WHERE job_id=?", jobID).Scan(&raw)
	if !bytes.HasPrefix(raw, []byte("v1.")) || bytes.Contains(raw, []byte("fixture-private-key")) {
		t.Fatal("manual key not encrypted")
	}
	// Pending manual orders must survive key rotation and independent DB restore.
	keys := a.vault.Keys
	keys["v2"] = bytes.Repeat([]byte{8}, 32)
	rotated := &Vault{Current: "v2", Keys: keys}
	if err = rewrap(a.db, rotated); err != nil {
		t.Fatal(err)
	}
	a.vault = rotated
	state, _, err := a.manualOrder(jobID)
	if err != nil || string(state.PrivateKey) != "fixture-private-key" {
		t.Fatalf("rotated manual order: %v", err)
	}
	backup := filepath.Join(t.TempDir(), "restore.sqlite")
	if _, err = a.db.Exec("VACUUM INTO ?", backup); err != nil {
		t.Fatal(err)
	}
	restored, err := openDB(backup)
	if err != nil {
		t.Fatal(err)
	}
	defer restored.Close()
	if err = verifyVault(restored, rotated); err != nil {
		t.Fatal(err)
	}
	a.now = func() time.Time { return time.Unix(state.ExpiresAt+1, 0) }
	a.expireManualOrders()
	a.db.QueryRow("SELECT status FROM jobs WHERE id=?", jobID).Scan(&status)
	state, _, err = a.manualOrder(jobID)
	if status != "failed" || err != nil || len(state.PrivateKey) != 0 {
		t.Fatal("expired manual request retained capacity or key")
	}
}

func TestManualLegoProtocolResumeAndDownload(t *testing.T) {
	for _, keyType := range []string{"rsa2048", "ec256"} {
		t.Run(keyType, func(t *testing.T) {
			a, mail, dns, _ := testApp(t)
			key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
			root := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "Manual protocol CA"}, IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(365 * 24 * time.Hour), SubjectKeyId: []byte{1, 2, 4}}
			der, err := x509.CreateCertificate(rand.Reader, root, root, key.Public(), key)
			if err != nil {
				t.Fatal(err)
			}
			root, _ = x509.ParseCertificate(der)
			ca := &protocolCA{key: key, cert: root, issuer: pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), dns: dns, reuseAuthorizations: keyType == "ec256"}
			server := httptest.NewTLSServer(ca)
			defer server.Close()
			ca.url = server.URL
			a.issuer = &ACMEIssuer{app: a, directory: server.URL + "/directory", httpClient: server.Client()}
			u, cookie := loginUser(t, a, mail, "one@example.com")
			certID, jobID := applyManual(t, a, cookie, keyType)
			runNext(t, a)
			state, _, err := a.manualOrder(jobID)
			wantRecords := 3
			if ca.reuseAuthorizations {
				wantRecords = 1
			}
			if err != nil || len(state.Records) != wantRecords || ca.orders != 1 {
				t.Fatalf("prepare: %v %+v", err, state.Records)
			}
			// Both ACME values and a fresh ownership proof share one TXT name.
			// Old CA challenge records alone cannot grant a new platform user access.
			dns.mu.Lock()
			for _, r := range state.Records[1:] {
				dns.records[r.Name] = append(dns.records[r.Name], r.Value)
			}
			dns.mu.Unlock()
			request(a, "POST", "/api/certificates/"+certID+"/dns-challenges/check", map[string]any{}, cookie, "")
			runNext(t, a)
			ca.mu.Lock()
			if len(ca.certificate) != 0 {
				t.Fatal("cached challenge values bypassed fresh ownership proof")
			}
			ca.mu.Unlock()
			// Close/reopen the actual database and replace the issuer as after restart.
			var database string
			a.db.QueryRow("SELECT file FROM pragma_database_list WHERE name='main'").Scan(&database)
			a.db.Close()
			a.db, err = openDB(database)
			if err != nil {
				t.Fatal(err)
			}
			defer a.db.Close()
			a.issuer = &ACMEIssuer{app: a, directory: server.URL + "/directory", httpClient: server.Client()}
			resumed, _, err := a.manualOrder(jobID)
			if err != nil || !bytes.Equal(state.PrivateKey, resumed.PrivateKey) || state.OrderURL != resumed.OrderURL {
				t.Fatal("manual order changed after restart")
			}
			dns.mu.Lock()
			dns.records[state.Records[0].Name] = append(dns.records[state.Records[0].Name], state.Records[0].Value, "unrelated-user-txt")
			dns.mu.Unlock()
			for i := 0; i < 2; i++ {
				if request(a, "POST", "/api/certificates/"+certID+"/dns-challenges/check", map[string]any{}, cookie, "").Code != 202 {
					t.Fatal("confirm not idempotent")
				}
			}
			runNext(t, a)
			cert, err := a.certificate(u.ID, certID)
			if err != nil || cert.LatestVersion == nil || ca.orders != 1 || ca.err != nil {
				t.Fatalf("manual issuance: %+v %v CA: %v", cert, err, ca.err)
			}
			material, err := a.material(u.ID, *cert.LatestVersion)
			if err != nil {
				t.Fatal(err)
			}
			leaf, err := validateMaterial(material, cert.Domains)
			if err != nil {
				t.Fatal(err)
			}
			if keyType == "rsa2048" && leaf.PublicKeyAlgorithm != x509.RSA || keyType == "ec256" && leaf.PublicKeyAlgorithm != x509.ECDSA {
				t.Fatal("wrong key algorithm")
			}
			w := request(a, "GET", "/api/certificates/"+certID+"/versions/"+*cert.LatestVersion+"/download", nil, cookie, "")
			if w.Code != 200 {
				t.Fatalf("manual bundle: %d", w.Code)
			}
			state, _, _ = a.manualOrder(jobID)
			if len(state.PrivateKey) != 0 || len(state.CSR) != 0 {
				t.Fatal("duplicate private material retained after save")
			}
			if dns.presents != 0 || dns.cleanups != 0 {
				t.Fatal("manual issuance called DNS provider")
			}
			// Crash after committing material but before marking the job succeeded.
			a.db.Exec("UPDATE jobs SET status='queued',next_at=? WHERE id=?", stamp(a.now()), jobID)
			runNext(t, a)
			cert, _ = a.certificate(u.ID, certID)
			if len(cert.Versions) != 1 || ca.orders != 1 {
				t.Fatal("completion recovery created another certificate")
			}
		})
	}
}
