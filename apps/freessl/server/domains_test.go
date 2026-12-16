package main

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/go-acme/lego/v5/acme"
)

func TestWildcardIdentifierCoverage(t *testing.T) {
	for _, tt := range []struct {
		name    string
		domains []string
		reject  bool
	}{
		{"apex and wildcard", []string{"example.com", "*.example.com"}, false},
		{"covered subdomain", []string{"example.com", "*.example.com", "www.example.com"}, true},
		{"wildcard last", []string{"www.example.com", "*.example.com"}, true},
		{"nested covered subdomain", []string{"*.service.example.com", "api.service.example.com"}, true},
		{"deeper subdomain", []string{"*.example.com", "a.b.example.com"}, false},
		{"nested wildcards", []string{"*.example.com", "*.service.example.com"}, false},
		{"different suffix", []string{"*.example.com", "www.otherexample.com"}, false},
		{"other provider zone", []string{"*.example.com", "example.net", "www.example.net"}, false},
	} {
		t.Run(tt.name, func(t *testing.T) {
			if err := validateDomainSet(tt.domains); (err != nil) != tt.reject {
				t.Fatalf("unexpected domain set result: %v", err)
			}
		})
	}
}

func TestRedundantNamesRejectedBeforeQuotaAndDNS(t *testing.T) {
	a, mail, dns, issuer := testApp(t)
	u, cookie := loginUser(t, a, mail, "one@example.com")
	credential := addCredential(t, a, cookie, "dnspod", "example.com")
	var budgetBefore int
	_ = a.db.QueryRow("SELECT count(*) FROM rate_events").Scan(&budgetBefore)
	w := request(a, "POST", "/api/certificates", map[string]any{
		"name": "Redundant", "bindings": []Binding{
			{Domain: "EXAMPLE.COM.", CredentialID: credential},
			{Domain: "*.EXAMPLE.COM.", CredentialID: credential},
			{Domain: "www.Example.com", CredentialID: credential},
		},
	}, cookie, "redundant")
	if w.Code != 400 || bodyMap(t, w)["code"] != "redundant_domain" {
		t.Fatalf("redundant request accepted: %d %s", w.Code, w.Body.String())
	}
	for _, table := range []string{"certificates", "jobs", "dns_journal"} {
		var n int
		_ = a.db.QueryRow("SELECT count(*) FROM " + table).Scan(&n)
		if n != 0 {
			t.Fatalf("rejected request wrote %s", table)
		}
	}
	var budgetAfter int
	_ = a.db.QueryRow("SELECT count(*) FROM rate_events").Scan(&budgetAfter)
	if budgetBefore != budgetAfter {
		t.Fatal("rejected request consumed quota")
	}
	// The valid apex/wildcard combination can still be submitted with the same
	// request ID. Legacy invalid requests must fail before touching DNS or CA.
	certID, jobID := applyCertificate(t, a, cookie, []Binding{
		{Domain: "example.com", CredentialID: credential},
		{Domain: "*.example.com", CredentialID: credential},
	}, "redundant")
	_, _ = a.db.Exec("UPDATE certificates SET domains=? WHERE id=?", jsonText([]string{"*.example.com", "www.example.com"}), certID)
	j, err := a.claim()
	if err != nil || j.ID != jobID {
		t.Fatalf("claim: %v", err)
	}
	err = a.perform(context.Background(), j)
	var failure *IssueError
	if !errors.As(err, &failure) || failure.Code != "redundant_domain" || dns.presents != 0 || issuer.issues != 0 {
		t.Fatalf("legacy request reached DNS/CA: %v", err)
	}
	c, err := a.certificate(u.ID, certID)
	if err != nil || c.LatestVersion != nil {
		t.Fatalf("unexpected certificate material: %v", err)
	}
}

func TestCAOrderRejectionIsActionableAndRedacted(t *testing.T) {
	for _, problemType := range []string{"malformed", "rejectedIdentifier"} {
		err := fmt.Errorf("order: %w", &acme.ProblemDetails{
			Type:       "urn:ietf:params:acme:error:" + problemType,
			HTTPStatus: 400, Detail: "private-provider-secret",
		})
		failure := safeIssueError(err)
		if failure.Code != "ca_order_rejected" || failure.Retry || strings.Contains(failure.Message, "private-provider-secret") {
			t.Fatalf("unsafe CA rejection: %+v", failure)
		}
	}
}
