package main

import (
	"context"
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"database/sql"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
	"log/slog"
	"math/big"
	"net"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/go-acme/lego/v5/acme"
	"github.com/go-acme/lego/v5/acme/api"
	"github.com/go-acme/lego/v5/certcrypto"
	"github.com/go-acme/lego/v5/certificate"
	"github.com/go-acme/lego/v5/challenge/dns01"
	"github.com/go-acme/lego/v5/lego"
	legolog "github.com/go-acme/lego/v5/log"
	"github.com/go-acme/lego/v5/registration"
)

type Material struct {
	Certificate       []byte `json:"certificate"`
	IssuerCertificate []byte `json:"issuerCertificate"`
	PrivateKey        []byte `json:"privateKey"`
	URL               string `json:"url"`
}
type Issuer interface {
	Issue(context.Context, Job, Certificate, map[string]Credential) (Material, error)
	Revoke(context.Context, Material) error
	Renewal(context.Context, Material) (time.Time, time.Time, error)
}
type ACMEIssuer struct {
	app       *App
	accountMu sync.Mutex
	// Dependency injection is private to this binary; no request or environment
	// variable can change the CA URL, trust store or validation options.
	directory        string
	httpClient       *http.Client
	challengeOptions []dns01.ChallengeOption
}
type acmeUser struct {
	Email        string
	Registration *acme.ExtendedAccount
	Key          crypto.Signer
}

func (u *acmeUser) GetEmail() string                       { return u.Email }
func (u *acmeUser) GetRegistration() *acme.ExtendedAccount { return u.Registration }
func (u *acmeUser) GetPrivateKey() crypto.Signer           { return u.Key }

type storedAccount struct {
	Email        string                `json:"email"`
	Registration *acme.ExtendedAccount `json:"registration"`
	Key          []byte                `json:"key"`
}

func init() { // Vendor messages can include DNS API responses. Only our safe events reach logs/audit.
	legolog.SetDefault(slog.New(slog.NewTextHandler(io.Discard, nil)))
}
func (i *ACMEIssuer) client(ctx context.Context) (*lego.Client, error) {
	i.accountMu.Lock()
	defer i.accountMu.Unlock()
	a := i.app
	var saved storedAccount
	var sealed []byte
	err := a.db.QueryRow("SELECT sealed FROM acme_accounts WHERE environment=?", a.cfg.Environment).Scan(&sealed)
	if err == nil {
		b, e := a.vault.open("acme:"+a.cfg.Environment, sealed)
		if e != nil {
			return nil, e
		}
		if e = json.Unmarshal(b, &saved); e != nil {
			return nil, e
		}
	} else if err == sql.ErrNoRows {
		key, e := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		if e != nil {
			return nil, e
		}
		raw, e := x509.MarshalPKCS8PrivateKey(key)
		if e != nil {
			return nil, e
		}
		saved = storedAccount{Email: a.cfg.Contact, Key: pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: raw})}
		// Persist the key before registration, so a crash can resolve the same account.
		sealed, e = a.vault.seal("acme:"+a.cfg.Environment, []byte(jsonText(saved)))
		if e != nil {
			return nil, e
		}
		if _, e = a.db.Exec("INSERT INTO acme_accounts VALUES(?,?)", a.cfg.Environment, sealed); e != nil {
			return nil, e
		}
	} else {
		return nil, err
	}
	key, err := certcrypto.ParsePEMPrivateKey(saved.Key)
	if err != nil {
		return nil, err
	}
	user := &acmeUser{Email: saved.Email, Registration: saved.Registration, Key: key}
	cfg := lego.NewConfig(user)
	cfg.UserAgent = "CloudFn-FreeSSL/1.0"
	cfg.CADirURL = i.directoryURL()
	cfg.HTTPClient = i.transportClient()
	cfg.Certificate.Timeout = 5 * time.Minute
	client, err := lego.NewClient(cfg)
	if err != nil {
		return nil, err
	}
	if saved.Registration == nil {
		reg, e := client.Registration.Register(ctx, registration.RegisterOptions{TermsOfServiceAgreed: true})
		if e != nil {
			return nil, e
		}
		user.Registration = reg
		saved.Registration = reg
		sealed, e = a.vault.seal("acme:"+a.cfg.Environment, []byte(jsonText(saved)))
		if e != nil {
			return nil, e
		}
		if _, e = a.db.Exec("UPDATE acme_accounts SET sealed=? WHERE environment=?", sealed, a.cfg.Environment); e != nil {
			return nil, e
		}
	}
	return client, nil
}

func (i *ACMEIssuer) directoryURL() string {
	if i.directory != "" {
		return i.directory
	}
	if i.app.cfg.Environment == "production" {
		return lego.DirectoryURLLetsEncrypt
	}
	return lego.DirectoryURLLetsEncryptStaging
}

func (i *ACMEIssuer) transportClient() *http.Client {
	if i.httpClient != nil {
		return i.httpClient
	}
	return &http.Client{Timeout: 45 * time.Second, Transport: &http.Transport{DialContext: (&net.Dialer{Timeout: 10 * time.Second}).DialContext, TLSHandshakeTimeout: 10 * time.Second, ResponseHeaderTimeout: 30 * time.Second, TLSClientConfig: &tls.Config{MinVersion: tls.VersionTLS12}}}
}
func (i *ACMEIssuer) Issue(ctx context.Context, j Job, c Certificate, creds map[string]Credential) (Material, error) {
	client, err := i.client(ctx)
	if err != nil {
		return Material{}, err
	}
	router, err := i.app.newRouter(j, c.Bindings, creds)
	if err != nil {
		return Material{}, err
	}
	if err = client.Challenge.SetDNS01Provider(router, i.challengeOptions...); err != nil {
		return Material{}, err
	}
	request := certificate.ObtainRequest{Domains: c.Domains, KeyType: certcrypto.RSA2048, AlwaysDeactivateAuthorizations: true}
	if c.KeyType == "ec256" {
		request.KeyType = certcrypto.EC256
	}
	if j.Kind == "renew" && c.LatestVersion != nil {
		old, e := i.app.material(j.UserID, *c.LatestVersion)
		if e != nil {
			return Material{}, e
		}
		leaf, e := parseLeaf(old.Certificate)
		if e != nil {
			return Material{}, e
		}
		request.ReplacesCertID, e = api.MakeARICertID(leaf)
		if e != nil {
			return Material{}, e
		}
	}
	res, err := client.Certificate.Obtain(ctx, request)
	if err != nil {
		return Material{}, err
	}
	return Material{Certificate: res.Certificate, IssuerCertificate: res.IssuerCertificate, PrivateKey: res.PrivateKey, URL: res.CertURL}, nil
}
func (i *ACMEIssuer) Revoke(ctx context.Context, m Material) error {
	client, e := i.client(ctx)
	if e != nil {
		return e
	}
	e = client.Certificate.Revoke(ctx, m.Certificate)
	var problem *acme.ProblemDetails
	if errors.As(e, &problem) && strings.HasSuffix(problem.Type, ":alreadyRevoked") {
		return nil
	}
	return e
}
func (i *ACMEIssuer) Renewal(ctx context.Context, m Material) (time.Time, time.Time, error) {
	client, e := i.client(ctx)
	if e != nil {
		return time.Time{}, time.Time{}, e
	}
	leaf, e := parseLeaf(m.Certificate)
	if e != nil {
		return time.Time{}, time.Time{}, e
	}
	info, e := client.Certificate.GetRenewalInfo(ctx, leaf)
	if e != nil {
		return time.Time{}, time.Time{}, e
	}
	start, end := info.SuggestedWindow.Start, info.SuggestedWindow.End
	span := end.Sub(start)
	if span <= 0 {
		return time.Time{}, time.Time{}, errors.New("invalid ARI window")
	}
	n, e := rand.Int(rand.Reader, big.NewInt(int64(span)))
	if e != nil {
		return time.Time{}, time.Time{}, e
	}
	at := start.Add(time.Duration(n.Int64()))
	now := i.app.now()
	if at.Before(now) {
		at = now
	}
	delay := info.RetryAfter
	if delay < time.Minute {
		delay = time.Hour
	}
	return at, now.Add(delay), nil
}
func parseLeaf(raw []byte) (*x509.Certificate, error) {
	b, _ := pem.Decode(raw)
	if b == nil {
		return nil, errors.New("missing certificate")
	}
	return x509.ParseCertificate(b.Bytes)
}
func validateMaterial(m Material, domains []string) (*x509.Certificate, error) {
	pair, e := tls.X509KeyPair(m.Certificate, m.PrivateKey)
	if e != nil {
		return nil, e
	}
	leaf, e := x509.ParseCertificate(pair.Certificate[0])
	if e != nil {
		return nil, e
	}
	if leaf.IsCA || !leaf.NotAfter.After(leaf.NotBefore) {
		return nil, errors.New("invalid certificate")
	}
	want := append([]string{}, domains...)
	got := append([]string{}, leaf.DNSNames...)
	sort.Strings(want)
	sort.Strings(got)
	if strings.Join(want, "\x00") != strings.Join(got, "\x00") {
		return nil, errors.New("SAN set mismatch")
	}
	chain, _ := pem.Decode(m.IssuerCertificate)
	if chain == nil {
		return nil, errors.New("missing issuer chain")
	}
	issuer, e := x509.ParseCertificate(chain.Bytes)
	if e != nil {
		return nil, e
	}
	if e = leaf.CheckSignatureFrom(issuer); e != nil {
		return nil, e
	}
	return leaf, nil
}

type IssueError struct {
	Code, Message string
	Retry         bool
	After         time.Duration
}

func (e *IssueError) Error() string { return e.Message }
func safeIssueError(err error) *IssueError {
	var known *IssueError
	if errors.As(err, &known) {
		return known
	}
	var p *acme.ProblemDetails
	if errors.As(err, &p) {
		switch {
		case strings.HasSuffix(p.Type, ":rateLimited"):
			return &IssueError{Code: "ca_rate_limited", Message: "CA 签发限流，平台将按要求稍后重试", Retry: true, After: p.RetryAfter}
		case strings.HasSuffix(p.Type, ":caa"):
			return &IssueError{Code: "caa_denied", Message: "域名 CAA 记录不允许 Let's Encrypt 签发，请调整 CAA"}
		case strings.HasSuffix(p.Type, ":unauthorized"):
			return &IssueError{Code: "validation_failed", Message: "CA 未能验证域名，请检查 DNS 解析和授权"}
		case strings.HasSuffix(p.Type, ":malformed") || strings.HasSuffix(p.Type, ":rejectedIdentifier"):
			return &IssueError{Code: "ca_order_rejected", Message: "CA 拒绝了申请参数，请检查域名组合是否重复覆盖或含有不受支持的域名"}
		case p.HTTPStatus >= 500:
			return &IssueError{Code: "ca_unavailable", Message: "CA 暂时不可用，将自动重试", Retry: true}
		}
	}
	if errors.Is(err, context.Canceled) {
		return &IssueError{Code: "cancelled", Message: "任务已取消，请检查账户或 DNS 授权状态"}
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return &IssueError{Code: "timeout", Message: "域名验证超时，将自动重试", Retry: true}
	}
	var network net.Error
	if errors.As(err, &network) {
		return &IssueError{Code: "network", Message: "网络连接暂时失败，将自动重试", Retry: true}
	}
	// Never return raw vendor errors or request details to the browser or logs.
	return &IssueError{Code: "issuer_failed", Message: "签发未完成，请检查 DNS 授权、解析状态和 CAA 记录"}
}
