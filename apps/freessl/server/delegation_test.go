package main

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/go-acme/lego/v5/challenge/dns01"
)

func configureTestDelegation(t *testing.T, a *App, dns *fakeDNS) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "delegation.json")
	if err := os.WriteFile(path, []byte(jsonText(map[string]any{"provider": "dnspod", "zone": "validation.example.net", "delegationZone": "acme.validation.example.net", "secrets": map[string]string{"secretId": "operator-secret-id", "secretKey": "operator-secret-key"}})), 0600); err != nil {
		t.Fatal(err)
	}
	if err := a.loadDelegation(path); err != nil {
		t.Fatal(err)
	}
	dns.cnames = map[string]string{}
	a.lookupCNAME = func(_ context.Context, name string) (string, error) {
		dns.mu.Lock()
		defer dns.mu.Unlock()
		if target := dns.cnames[name]; target != "" {
			return target, nil
		}
		return name, nil
	}
}
func applyDelegated(t *testing.T, a *App, cookie *http.Cookie, idem, keyType string) (string, string) {
	t.Helper()
	w := request(a, "POST", "/api/certificates", map[string]any{"name": "CNAME acceptance", "validationMethod": "cname", "autoRenew": true, "keyType": keyType, "bindings": []Binding{{Domain: "example.com"}, {Domain: "*.example.com"}}}, cookie, idem)
	if w.Code != 202 {
		t.Fatalf("CNAME request: %d %s", w.Code, w.Body.String())
	}
	body := bodyMap(t, w)
	return body["id"].(string), body["jobId"].(string)
}
func setDelegationAliases(dns *fakeDNS, entries []DNSDelegation) {
	dns.mu.Lock()
	defer dns.mu.Unlock()
	for _, d := range entries {
		dns.cnames[d.Name] = d.Target
	}
}
func TestDelegationIsolationRenewalAndRevocation(t *testing.T) {
	a, m, dns, issuer := testApp(t)
	configureTestDelegation(t, a, dns)
	u, cookie := loginUser(t, a, m, "one@example.com")
	_, other := loginUser(t, a, m, "two@example.com")
	certID, jobID := applyDelegated(t, a, cookie, "cname-first", "ec256")
	runNext(t, a)
	c, err := a.certificate(u.ID, certID)
	if err != nil || c.Status != "waiting_dns" || !c.AutoRenew || len(c.Delegations) != 1 || len(c.Bindings) != 0 || issuer.issues != 0 || dns.presents != 0 {
		t.Fatalf("invalid waiting state: %+v %v", c, err)
	}
	d := c.Delegations[0]
	duplicate, _ := applyDelegated(t, a, cookie, "cname-first", "ec256")
	if duplicate != certID {
		t.Fatal("idempotent CNAME request duplicated certificate")
	}
	w := request(a, "POST", "/api/dns-delegations", map[string]string{"domain": "example.com"}, other, "")
	var otherD DNSDelegation
	if w.Code != 201 || json.Unmarshal(w.Body.Bytes(), &otherD) != nil || d.Target == otherD.Target {
		t.Fatal("delegation target shared across users")
	}
	for _, method := range []string{"POST", "DELETE"} {
		path := "/api/dns-delegations/" + d.ID
		if method == "POST" {
			path += "/test"
		}
		if request(a, method, path, map[string]any{}, other, "").Code != 404 {
			t.Fatal("cross-user delegation access")
		}
	}
	if request(a, "POST", "/api/certificates/"+certID+"/cname-delegations/check", map[string]any{}, other, "").Code != 404 {
		t.Fatal("cross-user certificate confirmation")
	}
	dns.mu.Lock()
	dns.cnames[d.Name] = otherD.Target
	dns.mu.Unlock()
	request(a, "POST", "/api/certificates/"+certID+"/cname-delegations/check", map[string]any{}, cookie, "")
	runNext(t, a)
	if issuer.issues != 0 || dns.presents != 0 {
		t.Fatal("another account's CNAME reached DNS mutation or CA")
	}
	setDelegationAliases(dns, c.Delegations)
	dns.mu.Lock()
	dns.records[d.Target] = []string{"keep-existing-txt"}
	dns.mu.Unlock()
	w = request(a, "POST", "/api/certificates/"+certID+"/cname-delegations/check", map[string]any{}, cookie, "")
	if w.Code != 202 || bodyMap(t, w)["jobId"] != jobID {
		t.Fatal("CNAME confirmation did not reuse task")
	}
	runNext(t, a)
	c, err = a.certificate(u.ID, certID)
	if err != nil || c.Status != "issued" || len(c.Versions) != 1 || c.Delegations[0].Target != d.Target || issuer.issues != 1 {
		t.Fatalf("CNAME issuance: %+v %v", c, err)
	}
	values, _ := dns.lookup(context.Background(), d.Target)
	if len(values) != 1 || values[0] != "keep-existing-txt" {
		t.Fatal("CNAME cleanup removed unrelated TXT")
	}
	var before, after int
	a.db.QueryRow("SELECT count(*) FROM rate_events WHERE bucket=?", "user-orders:"+u.ID).Scan(&before)
	issuer.ari = a.now().Add(-time.Minute)
	a.schedule(context.Background())
	renewJob := runNext(t, a)
	if renewJob.Kind != "renew" {
		t.Fatal("ARI scheduler did not queue automatic renewal")
	}
	c, _ = a.certificate(u.ID, certID)
	a.db.QueryRow("SELECT count(*) FROM rate_events WHERE bucket=?", "user-orders:"+u.ID).Scan(&after)
	if len(c.Versions) != 2 || c.Delegations[0].Target != d.Target || before != after || issuer.issues != 2 {
		t.Fatal("renewal changed CNAME or consumed new-order quota")
	}
	previous := *c.LatestVersion
	dns.mu.Lock()
	delete(dns.cnames, d.Name)
	dns.mu.Unlock()
	if _, err = a.enqueue(u.ID, certID, "", "renew", ""); err != nil {
		t.Fatal(err)
	}
	runNext(t, a)
	c, _ = a.certificate(u.ID, certID)
	if issuer.issues != 2 || len(c.Versions) != 2 || *c.LatestVersion != previous || c.Error == "" {
		t.Fatal("removed CNAME reached CA or lost existing certificate")
	}
	w = request(a, "DELETE", "/api/dns-delegations/"+d.ID, map[string]any{}, cookie, "")
	if w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	c, _ = a.certificate(u.ID, certID)
	if c.AutoRenew || !c.Delegations[0].Disabled || len(c.Versions) != 2 {
		t.Fatal("revocation failed to stop renewal or preserve existing versions")
	}
	if request(a, "PATCH", "/api/certificates/"+certID, map[string]bool{"autoRenew": true}, cookie, "").Code != 409 {
		t.Fatal("revoked delegation auto renewal enabled")
	}
	w = request(a, "POST", "/api/dns-delegations", map[string]string{"domain": "example.com"}, cookie, "")
	var replaced DNSDelegation
	_ = json.Unmarshal(w.Body.Bytes(), &replaced)
	if w.Code != 201 || replaced.Target == d.Target {
		t.Fatal("revoked target reused")
	}
	response := request(a, "GET", "/api/certificates/"+certID, nil, cookie, "").Body.String()
	if strings.Contains(response, "operator-secret") {
		t.Fatal("operator key exposed to user")
	}
}

func TestDelegationCleanupRestartAndWaitingExpiry(t *testing.T) {
	a, m, dns, issuer := testApp(t)
	configureTestDelegation(t, a, dns)
	u, cookie := loginUser(t, a, m, "one@example.com")
	certID, jobID := applyDelegated(t, a, cookie, "restart", "ec256")
	runNext(t, a)
	c, _ := a.certificate(u.ID, certID)
	d := c.Delegations[0]
	setDelegationAliases(dns, c.Delegations)
	job := Job{ID: jobID, UserID: u.ID}
	router, _ := a.challengeRouter(job, c, nil)
	if err := router.Present(context.Background(), "example.com", "token", "key.auth"); err != nil {
		t.Fatal(err)
	}
	dns.mu.Lock()
	delete(dns.cnames, d.Name)
	dns.records[d.Target] = append(dns.records[d.Target], "keep")
	dns.mu.Unlock()
	var path string
	a.db.QueryRow("SELECT file FROM pragma_database_list WHERE name='main'").Scan(&path)
	a.db.Close()
	var err error
	a.db, err = openDB(path)
	if err != nil {
		t.Fatal(err)
	}
	defer a.db.Close()
	if err = a.cleanupJob(context.Background(), jobID); err != nil {
		t.Fatal(err)
	}
	values, _ := dns.lookup(context.Background(), d.Target)
	if len(values) != 1 || values[0] != "keep" {
		t.Fatal("restart cleanup followed changed source or removed other TXT")
	}
	if err = verifyVault(a.db, a.vault); err != nil {
		t.Fatal(err)
	}
	c, _ = a.certificate(u.ID, certID)
	if c.Delegations[0].Target != d.Target {
		t.Fatal("restart changed delegation")
	}
	a.now = func() time.Time { return time.Now().Add(25 * time.Hour) }
	a.expireDelegationWaits()
	c, _ = a.certificate(u.ID, certID)
	var status string
	a.db.QueryRow("SELECT status FROM jobs WHERE id=?", jobID).Scan(&status)
	if c.Status != "failed" || status != "failed" || issuer.issues != 0 {
		t.Fatal("expired wait still reserves capacity")
	}
}

func TestDelegationLegoProtocol(t *testing.T) {
	for _, keyType := range []string{"rsa2048", "ec256"} {
		t.Run(keyType, func(t *testing.T) {
			a, m, dns, _ := testApp(t)
			configureTestDelegation(t, a, dns)
			key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
			root := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "Delegation test CA"}, IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(365 * 24 * time.Hour), SubjectKeyId: []byte{7, 8, 9}}
			der, err := x509.CreateCertificate(rand.Reader, root, root, key.Public(), key)
			if err != nil {
				t.Fatal(err)
			}
			root, _ = x509.ParseCertificate(der)
			ca := &protocolCA{key: key, cert: root, issuer: pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), dns: dns}
			server := httptest.NewTLSServer(ca)
			defer server.Close()
			ca.url = server.URL
			a.issuer = &ACMEIssuer{app: a, directory: server.URL + "/directory", httpClient: server.Client(), challengeOptions: []dns01.ChallengeOption{dns01.PropagationWait(0, true)}}
			u, cookie := loginUser(t, a, m, "one@example.com")
			certID, _ := applyDelegated(t, a, cookie, "protocol", keyType)
			runNext(t, a)
			if ca.orders != 0 {
				t.Fatal("CA contacted before CNAME was configured")
			}
			c, _ := a.certificate(u.ID, certID)
			setDelegationAliases(dns, c.Delegations)
			request(a, "POST", "/api/certificates/"+certID+"/cname-delegations/check", map[string]any{}, cookie, "")
			runNext(t, a)
			c, _ = a.certificate(u.ID, certID)
			if c.LatestVersion == nil || ca.err != nil {
				t.Fatalf("protocol issuance failed: %+v %v", c, ca.err)
			}
			material, err := a.material(u.ID, *c.LatestVersion)
			if err != nil {
				t.Fatal(err)
			}
			leaf, err := validateMaterial(material, c.Domains)
			if err != nil {
				t.Fatal(err)
			}
			if keyType == "rsa2048" && leaf.PublicKeyAlgorithm != x509.RSA || keyType == "ec256" && leaf.PublicKeyAlgorithm != x509.ECDSA {
				t.Fatal("incorrect private key type")
			}
			if _, err = a.enqueue(u.ID, certID, "", "renew", ""); err != nil {
				t.Fatal(err)
			}
			runNext(t, a)
			c, _ = a.certificate(u.ID, certID)
			if len(c.Versions) != 2 || ca.orders != 2 || ca.err != nil {
				t.Fatalf("CNAME renewal failed: %+v %v", c, ca.err)
			}
			// A cached CA authorization must never substitute for the current
			// account-specific CNAME and a new TXT proof at the platform target.
			ca.reuseAuthorizations = true
			dns.mu.Lock()
			delete(dns.cnames, c.Delegations[0].Name)
			dns.mu.Unlock()
			if _, err = a.enqueue(u.ID, certID, "", "renew", ""); err != nil {
				t.Fatal(err)
			}
			runNext(t, a)
			if ca.orders != 2 {
				t.Fatal("cached authorization bypassed removed CNAME")
			}
			var pending int
			a.db.QueryRow("SELECT count(*) FROM dns_journal WHERE cleaned=0").Scan(&pending)
			if pending != 0 {
				t.Fatal("delegated TXT left behind")
			}
		})
	}
}

func TestDelegationConfigAndStandaloneChecks(t *testing.T) {
	a, m, dns, issuer := testApp(t)
	_, cookie := loginUser(t, a, m, "one@example.com")
	if request(a, "POST", "/api/dns-delegations", map[string]string{"domain": "example.com"}, cookie, "").Code != 503 {
		t.Fatal("unconfigured delegation enabled")
	}
	configureTestDelegation(t, a, dns)
	w := request(a, "POST", "/api/dns-delegations", map[string]string{"domain": "*.example.com"}, cookie, "")
	var d DNSDelegation
	_ = json.Unmarshal(w.Body.Bytes(), &d)
	if w.Code != 201 || d.Domain != "example.com" {
		t.Fatal("wildcard delegation not normalized")
	}
	setDelegationAliases(dns, []DNSDelegation{d})
	w = request(a, "POST", "/api/dns-delegations/"+d.ID+"/test", map[string]any{}, cookie, "check")
	if w.Code != 202 {
		t.Fatal(w.Body.String())
	}
	runNext(t, a)
	w = request(a, "POST", "/api/dns-delegations/"+d.ID+"/test", map[string]any{}, cookie, "check")
	if w.Code != 202 || issuer.issues != 0 {
		t.Fatal("standalone check consumed issuance or lost idempotency")
	}
	// The user cannot supply a target or platform credential.
	if request(a, "POST", "/api/dns-delegations", map[string]string{"domain": "example.org", "target": d.Target}, cookie, "").Code != 400 {
		t.Fatal("user-selected target accepted")
	}
	dns.mu.Lock()
	dns.cnames[d.Target] = "external.example.org."
	dns.mu.Unlock()
	if err := a.checkDelegation(context.Background(), d); err == nil {
		t.Fatal("platform target redirected outside namespace")
	}
	path := filepath.Join(t.TempDir(), "insecure.json")
	os.WriteFile(path, []byte("{}"), 0644)
	if err := a.loadDelegation(path); err == nil {
		t.Fatal("world-readable operator key accepted")
	}
}

type delegationHookIssuer struct {
	Issuer
	after func()
}

func (i *delegationHookIssuer) Issue(ctx context.Context, j Job, c Certificate, creds map[string]Credential) (Material, error) {
	m, err := i.Issuer.Issue(ctx, j, c, creds)
	if err == nil {
		i.after()
	}
	return m, err
}
func TestDelegationRevokedWhileCACompletes(t *testing.T) {
	a, m, dns, issuer := testApp(t)
	configureTestDelegation(t, a, dns)
	u, cookie := loginUser(t, a, m, "one@example.com")
	certID, jobID := applyDelegated(t, a, cookie, "revoke-running", "ec256")
	runNext(t, a)
	c, _ := a.certificate(u.ID, certID)
	setDelegationAliases(dns, c.Delegations)
	a.issuer = &delegationHookIssuer{Issuer: issuer, after: func() {
		w := request(a, "DELETE", "/api/dns-delegations/"+c.Delegations[0].ID, map[string]any{}, cookie, "")
		if w.Code != 200 {
			t.Fatalf("revoke in flight: %d", w.Code)
		}
	}}
	request(a, "POST", "/api/certificates/"+certID+"/cname-delegations/check", map[string]any{}, cookie, "")
	runNext(t, a)
	c, _ = a.certificate(u.ID, certID)
	var status string
	a.db.QueryRow("SELECT status FROM jobs WHERE id=?", jobID).Scan(&status)
	var pending int
	a.db.QueryRow("SELECT count(*) FROM dns_journal WHERE cleaned=0").Scan(&pending)
	if len(c.Versions) != 0 || c.AutoRenew || status != "failed" || pending != 0 {
		t.Fatalf("revocation race saved material or retried: %+v status=%s pending=%d", c, status, pending)
	}
}
