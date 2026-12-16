package main

import (
	"context"
	"crypto/rand"
	"crypto/x509"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/go-acme/lego/v5/acme"
	"github.com/go-acme/lego/v5/acme/api"
	"github.com/go-acme/lego/v5/certcrypto"
	"github.com/go-acme/lego/v5/challenge"
	"github.com/go-acme/lego/v5/challenge/dns01"
)

func (i *ACMEIssuer) manualCore(ctx context.Context) (*api.Core, error) {
	// Registration, account persistence and transport settings are shared with
	// automatic issuance. lego's public Core lets this order pause across requests.
	if _, err := i.client(ctx); err != nil {
		return nil, err
	}
	var sealed []byte
	if err := i.app.db.QueryRow("SELECT sealed FROM acme_accounts WHERE environment=?", i.app.cfg.Environment).Scan(&sealed); err != nil {
		return nil, err
	}
	b, err := i.app.vault.open("acme:"+i.app.cfg.Environment, sealed)
	if err != nil {
		return nil, err
	}
	var account storedAccount
	if err = json.Unmarshal(b, &account); err != nil {
		return nil, err
	}
	key, err := certcrypto.ParsePEMPrivateKey(account.Key)
	if err != nil {
		return nil, err
	}
	if account.Registration == nil {
		return nil, errors.New("missing registered account")
	}
	return api.New(i.transportClient(), "CloudFn-FreeSSL/1.0", i.directoryURL(), account.Registration.Location, key)
}

func (i *ACMEIssuer) PrepareManual(ctx context.Context, c Certificate) (manualState, error) {
	var state manualState
	state.Domains = append([]string{}, c.Domains...)
	core, err := i.manualCore(ctx)
	if err != nil {
		return state, err
	}
	keyType := certcrypto.RSA2048
	if c.KeyType == "ec256" {
		keyType = certcrypto.EC256
	}
	key, err := certcrypto.GeneratePrivateKey(keyType)
	if err != nil {
		return state, err
	}
	state.PrivateKey = certcrypto.PEMEncode(key)
	state.CSR, err = x509.CreateCertificateRequest(rand.Reader, &x509.CertificateRequest{DNSNames: c.Domains}, key)
	if err != nil {
		return state, err
	}
	order, err := core.Orders.New(ctx, c.Domains, nil)
	if err != nil {
		return state, err
	}
	state.OrderURL = order.Location
	state.ExpiresAt = stamp(i.app.now().Add(24 * time.Hour))
	if expires, err := time.Parse(time.RFC3339, order.Expires); err == nil && stamp(expires) < state.ExpiresAt {
		state.ExpiresAt = stamp(expires)
	}
	proofs := map[string]bool{}
	for _, domain := range c.Domains {
		base := strings.TrimPrefix(domain, "*.")
		if proofs[base] {
			continue
		}
		proofs[base] = true
		info := dns01.GetChallengeInfo(ctx, base, id()+"."+id())
		state.Records = append(state.Records, manualRecord(base, "域名控制权校验", info.EffectiveFQDN, info.Value))
	}
	for _, url := range order.Authorizations {
		auth, err := core.Authorizations.Get(ctx, url)
		if err != nil {
			return state, err
		}
		if !auth.Expires.IsZero() && stamp(auth.Expires) < state.ExpiresAt {
			state.ExpiresAt = stamp(auth.Expires)
		}
		if auth.Status == acme.StatusValid {
			continue
		}
		if auth.Status != acme.StatusPending {
			return state, manualAuthorizationError(auth)
		}
		ch, err := challenge.FindChallenge(challenge.DNS01, auth)
		if err != nil {
			return state, err
		}
		keyAuth, err := core.GetKeyAuthorization(ch.Token)
		if err != nil {
			return state, err
		}
		info := dns01.GetChallengeInfo(ctx, auth.Identifier.Value, keyAuth)
		domain := auth.Identifier.Value
		if auth.Wildcard {
			domain = "*." + domain
		}
		state.Records = append(state.Records, manualRecord(domain, "CA 域名验证", info.EffectiveFQDN, info.Value))
	}
	return state, nil
}

func manualAuthorizationError(auth acme.Authorization) error {
	for _, ch := range auth.Challenges {
		if ch.Error != nil {
			return ch.Error
		}
	}
	return &IssueError{Code: "validation_failed", Message: "CA 域名验证失败或已过期，请检查 TXT 后重新签发"}
}

func (i *ACMEIssuer) CompleteManual(ctx context.Context, state manualState) (Material, error) {
	core, err := i.manualCore(ctx)
	if err != nil {
		return Material{}, err
	}
	order, err := core.Orders.Get(ctx, state.OrderURL)
	if err != nil {
		return Material{}, err
	}
	if order.Status == acme.StatusPending {
		for _, url := range order.Authorizations {
			auth, err := core.Authorizations.Get(ctx, url)
			if err != nil {
				return Material{}, err
			}
			if auth.Status == acme.StatusValid {
				continue
			}
			if auth.Status != acme.StatusPending {
				return Material{}, manualAuthorizationError(auth)
			}
			ch, err := challenge.FindChallenge(challenge.DNS01, auth)
			if err != nil {
				return Material{}, err
			}
			if ch.Status == acme.StatusPending {
				started, startErr := core.Challenges.New(ctx, ch.URL)
				if startErr != nil {
					return Material{}, startErr
				}
				order.RetryAfter = max(order.RetryAfter, started.RetryAfter)
			}
		}
	}
	deadline := time.Now().Add(2 * time.Minute)
	for {
		switch order.Status {
		case acme.StatusValid:
			cert, err := core.Certificates.Get(ctx, order.Certificate, false)
			if err != nil {
				return Material{}, err
			}
			return Material{Certificate: cert.Cert, IssuerCertificate: cert.Issuer, PrivateKey: state.PrivateKey, URL: order.Certificate}, nil
		case acme.StatusReady:
			order, err = core.Orders.UpdateForCSR(ctx, order.Finalize, state.CSR)
			if err != nil {
				return Material{}, err
			}
			continue
		case acme.StatusInvalid:
			if order.Err() != nil {
				return Material{}, order.Err()
			}
			return Material{}, &IssueError{Code: "validation_failed", Message: "CA 验证失败，请检查 TXT、CAA 及域名状态后重新签发"}
		case acme.StatusPending, acme.StatusProcessing:
		default:
			return Material{}, &IssueError{Code: "ca_order_rejected", Message: "CA 订单状态不可用，请重新签发"}
		}
		if time.Now().After(deadline) {
			return Material{}, &IssueError{Code: "ca_pending", Message: "CA 仍在验证或处理证书，将继续检查", Retry: true, After: max(order.RetryAfter, time.Minute)}
		}
		// Persisted order/key/CSR are reused on retry and after restart. A long
		// Retry-After yields the worker instead of polling the CA prematurely.
		if order.RetryAfter > 30*time.Second {
			return Material{}, &IssueError{Code: "ca_pending", Message: "CA 要求稍后继续检查", Retry: true, After: order.RetryAfter}
		}
		timer := time.NewTimer(max(order.RetryAfter, 2*time.Second))
		select {
		case <-ctx.Done():
			timer.Stop()
			return Material{}, ctx.Err()
		case <-timer.C:
		}
		order, err = core.Orders.Get(ctx, state.OrderURL)
		if err != nil {
			return Material{}, err
		}
	}
}
