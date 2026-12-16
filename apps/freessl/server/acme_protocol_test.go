package main

import (
	"context"
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/go-acme/lego/v5/challenge/dns01"
	jose "github.com/go-jose/go-jose/v4"
)

type protocolCA struct {
	mu                  sync.Mutex
	url                 string
	key                 *ecdsa.PrivateKey
	cert                *x509.Certificate
	issuer              []byte
	dns                 *fakeDNS
	account             jose.JSONWebKey
	thumb               string
	domains             []string
	validated           map[int]bool
	certificate         []byte
	revocations         int
	orders              int
	reuseAuthorizations bool
	err                 error
}

type recordingIssuer struct {
	Issuer
	last error
}

func (i *recordingIssuer) Issue(ctx context.Context, j Job, c Certificate, creds map[string]Credential) (Material, error) {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	m, e := i.Issuer.Issue(ctx, j, c, creds)
	i.last = e
	return m, e
}

func (c *protocolCA) fail(w http.ResponseWriter, msg string) {
	c.err = fmt.Errorf("protocol CA: %s", msg)
	writeJSON(w, 400, map[string]string{"type": "urn:ietf:params:acme:error:malformed", "detail": msg})
}
func (c *protocolCA) order() map[string]any {
	authz := []string{}
	identifiers := []map[string]string{}
	for i, d := range c.domains {
		authz = append(authz, fmt.Sprintf("%s/authz/%d", c.url, i))
		identifiers = append(identifiers, map[string]string{"type": "dns", "value": d})
	}
	status := "pending"
	if len(c.domains) > 0 && len(c.validated) == len(c.domains) {
		status = "ready"
	}
	if len(c.certificate) > 0 {
		status = "valid"
	}
	v := map[string]any{"status": status, "authorizations": authz, "finalize": c.url + "/finalize", "identifiers": identifiers}
	if status == "valid" {
		v["certificate"] = c.url + "/certificate"
	}
	return v
}
func (c *protocolCA) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	c.mu.Lock()
	defer c.mu.Unlock()
	w.Header().Set("Replay-Nonce", base64.RawURLEncoding.EncodeToString([]byte(id())))
	w.Header().Set("Content-Type", "application/json")
	if r.URL.Path == "/directory" {
		writeJSON(w, 200, map[string]any{"newNonce": c.url + "/nonce", "newAccount": c.url + "/account", "newOrder": c.url + "/new-order", "revokeCert": c.url + "/revoke", "keyChange": c.url + "/key-change", "renewalInfo": c.url + "/renewal-info", "meta": map[string]any{"termsOfService": c.url + "/terms"}})
		return
	}
	if r.URL.Path == "/nonce" {
		w.WriteHeader(204)
		return
	}
	if strings.HasPrefix(r.URL.Path, "/renewal-info/") {
		w.Header().Set("Retry-After", "3600")
		writeJSON(w, 200, map[string]any{"suggestedWindow": map[string]time.Time{"start": time.Now().Add(40 * 24 * time.Hour), "end": time.Now().Add(41 * 24 * time.Hour)}})
		return
	}
	if r.URL.Path == "/certificate" {
		w.Header().Set("Content-Type", "application/pem-certificate-chain")
		w.Header().Set("Link", "<"+c.url+"/issuer>;rel=\"up\"")
		_, _ = w.Write(append(append([]byte{}, c.certificate...), c.issuer...))
		return
	}
	if r.URL.Path == "/issuer" {
		w.Header().Set("Content-Type", "application/pem-certificate-chain")
		_, _ = w.Write(c.issuer)
		return
	}
	raw, _ := io.ReadAll(r.Body)
	var jws struct {
		Protected string `json:"protected"`
	}
	if json.Unmarshal(raw, &jws) != nil {
		c.fail(w, "expected JWS envelope")
		return
	}
	protected, _ := base64.RawURLEncoding.DecodeString(jws.Protected)
	var header struct {
		JWK json.RawMessage `json:"jwk"`
	}
	_ = json.Unmarshal(protected, &header)
	if len(header.JWK) > 0 {
		if json.Unmarshal(header.JWK, &c.account) != nil {
			c.fail(w, "invalid JWK")
			return
		}
		thumb, _ := c.account.Thumbprint(crypto.SHA256)
		c.thumb = base64.RawURLEncoding.EncodeToString(thumb)
	}
	signed, e := jose.ParseSigned(string(raw), []jose.SignatureAlgorithm{jose.ES256, jose.RS256})
	if e != nil {
		c.fail(w, "invalid JWS")
		return
	}
	payload, e := signed.Verify(c.account.Key)
	if e != nil {
		c.fail(w, "invalid JWS signature")
		return
	}
	switch {
	case r.URL.Path == "/account":
		w.Header().Set("Location", c.url+"/account/1")
		writeJSON(w, 201, map[string]any{"status": "valid", "orders": c.url + "/orders"})
	case r.URL.Path == "/new-order":
		var in struct {
			Identifiers []struct {
				Value string `json:"value"`
			} `json:"identifiers"`
		}
		if json.Unmarshal(payload, &in) != nil {
			c.fail(w, "invalid order")
			return
		}
		c.domains = nil
		c.validated = map[int]bool{}
		c.certificate = nil
		c.orders++
		for _, d := range in.Identifiers {
			c.domains = append(c.domains, d.Value)
		}
		if c.reuseAuthorizations {
			for index := range c.domains {
				c.validated[index] = true
			}
		}
		w.Header().Set("Location", c.url+"/order/1")
		writeJSON(w, 201, c.order())
	case r.URL.Path == "/order/1":
		writeJSON(w, 200, c.order())
	case strings.HasPrefix(r.URL.Path, "/authz/"):
		i, e := strconv.Atoi(strings.TrimPrefix(r.URL.Path, "/authz/"))
		if e != nil || i < 0 || i >= len(c.domains) {
			c.fail(w, "unknown authorization")
			return
		}
		status := "pending"
		if c.validated[i] {
			status = "valid"
		}
		var in struct {
			Status string `json:"status"`
		}
		_ = json.Unmarshal(payload, &in)
		if in.Status == "deactivated" {
			status = "deactivated"
		}
		writeJSON(w, 200, map[string]any{"status": status, "identifier": map[string]string{"type": "dns", "value": strings.TrimPrefix(c.domains[i], "*.")}, "wildcard": strings.HasPrefix(c.domains[i], "*."), "challenges": []map[string]string{{"type": "dns-01", "url": fmt.Sprintf("%s/challenge/%d", c.url, i), "token": fmt.Sprintf("test-token-%d", i), "status": status}}})
	case strings.HasPrefix(r.URL.Path, "/challenge/"):
		i, e := strconv.Atoi(strings.TrimPrefix(r.URL.Path, "/challenge/"))
		if e != nil || i < 0 || i >= len(c.domains) {
			c.fail(w, "unknown challenge")
			return
		}
		domain := strings.TrimPrefix(c.domains[i], "*.")
		digest := sha256.Sum256([]byte(fmt.Sprintf("test-token-%d.%s", i, c.thumb)))
		want := base64.RawURLEncoding.EncodeToString(digest[:])
		values, _ := c.dns.lookup(r.Context(), "_acme-challenge."+domain+".")
		found := false
		for _, value := range values {
			if value == want {
				found = true
			}
		}
		if !found {
			c.fail(w, "TXT proof missing")
			return
		}
		c.validated[i] = true
		writeJSON(w, 200, map[string]string{"type": "dns-01", "url": r.URL.String(), "token": fmt.Sprintf("test-token-%d", i), "status": "valid"})
	case r.URL.Path == "/finalize":
		if len(c.validated) != len(c.domains) {
			c.fail(w, "authorization incomplete")
			return
		}
		var in struct {
			CSR string `json:"csr"`
		}
		if json.Unmarshal(payload, &in) != nil {
			c.fail(w, "CSR missing")
			return
		}
		der, e := base64.RawURLEncoding.DecodeString(in.CSR)
		if e != nil {
			c.fail(w, "CSR encoding")
			return
		}
		csr, e := x509.ParseCertificateRequest(der)
		if e != nil || csr.CheckSignature() != nil {
			c.fail(w, "CSR signature")
			return
		}
		leaf := &x509.Certificate{SerialNumber: big.NewInt(int64(c.orders + 10)), DNSNames: csr.DNSNames, NotBefore: time.Now().Add(-time.Minute), NotAfter: time.Now().Add(64 * 24 * time.Hour), AuthorityKeyId: c.cert.SubjectKeyId, KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}
		cert, e := x509.CreateCertificate(rand.Reader, leaf, c.cert, csr.PublicKey, c.key)
		if e != nil {
			c.fail(w, "certificate signing")
			return
		}
		c.certificate = pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: cert})
		w.Header().Set("Location", c.url+"/order/1")
		writeJSON(w, 200, c.order())
	case r.URL.Path == "/revoke":
		c.revocations++
		writeJSON(w, 200, map[string]any{})
	default:
		c.fail(w, "unknown path: "+r.URL.Path)
	}
}
func TestLegoACMEProtocolIssuanceRenewalAndRevoke(t *testing.T) {
	for _, keyType := range []string{"rsa2048", "ec256"} {
		t.Run(keyType, func(t *testing.T) {
			a, m, dns, _ := testApp(t)
			key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
			root := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "Local ACME test CA"}, IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(365 * 24 * time.Hour), SubjectKeyId: []byte{1, 3, 5, 7}}
			der, e := x509.CreateCertificate(rand.Reader, root, root, key.Public(), key)
			if e != nil {
				t.Fatal(e)
			}
			root, _ = x509.ParseCertificate(der)
			ca := &protocolCA{key: key, cert: root, issuer: pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), dns: dns}
			server := httptest.NewTLSServer(ca)
			defer server.Close()
			ca.url = server.URL
			issuer := &ACMEIssuer{app: a, directory: server.URL + "/directory", httpClient: server.Client(), challengeOptions: []dns01.ChallengeOption{dns01.PropagationWait(0, true)}}
			recording := &recordingIssuer{Issuer: issuer}
			a.issuer = recording
			u, cookie := loginUser(t, a, m, "one@example.com")
			bindings := []Binding{}
			for index, platform := range []string{"dnspod", "alidns", "cloudflare"} {
				zone := []string{"example.com", "example.org", "example.net"}[index]
				credential := addCredential(t, a, cookie, platform, zone)
				bindings = append(bindings, Binding{Domain: zone, CredentialID: credential}, Binding{Domain: "*." + zone, CredentialID: credential})
			}
			w := request(a, "POST", "/api/certificates", map[string]any{"name": "ACME protocol test", "bindings": bindings, "keyType": keyType, "autoRenew": true}, cookie, "protocol")
			if w.Code != 202 {
				t.Fatal(w.Body.String())
			}
			certID := bodyMap(t, w)["id"].(string)
			runNext(t, a)
			cert, e := a.certificate(u.ID, certID)
			if e != nil || cert.LatestVersion == nil {
				t.Fatalf("lego issuance failed: %+v %v, CA: %v, client: %v", cert, e, ca.err, recording.last)
			}
			material, e := a.material(u.ID, *cert.LatestVersion)
			if e != nil {
				t.Fatal(e)
			}
			leaf, e := validateMaterial(material, cert.Domains)
			if e != nil {
				t.Fatal(e)
			}
			if keyType == "rsa2048" && leaf.PublicKeyAlgorithm != x509.RSA || keyType == "ec256" && leaf.PublicKeyAlgorithm != x509.ECDSA {
				t.Fatal("key type mismatch")
			}
			at, recheck, e := issuer.Renewal(context.Background(), material)
			if e != nil || at.Before(time.Now().Add(39*24*time.Hour)) || recheck.Before(time.Now().Add(59*time.Minute)) {
				t.Fatalf("ARI failed: %v %v %v", at, recheck, e)
			}
			jobID, e := a.enqueue(u.ID, certID, "", "renew", "")
			if e != nil {
				t.Fatal(e)
			}
			_ = jobID
			runNext(t, a)
			cert, _ = a.certificate(u.ID, certID)
			if len(cert.Versions) != 2 || ca.orders != 2 {
				t.Fatalf("renewal failed: %+v CA: %v", cert, ca.err)
			}
			if e = a.revokeCertificate(context.Background(), Job{ID: id(), UserID: u.ID}, cert); e != nil {
				t.Fatal(e)
			}
			if ca.revocations != 2 {
				t.Fatal("not all versions revoked")
			}
			if ca.err != nil {
				t.Fatal(ca.err)
			}
		})
	}
}
