package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/alibabacloud-go/tea/tea"
	"github.com/go-acme/lego/v5/challenge"
	"github.com/go-acme/lego/v5/challenge/dns01"
	dnspod "github.com/go-acme/tencentclouddnspod/v20210323"
	tencentErrors "github.com/tencentcloud/tencentcloud-sdk-go/tencentcloud/common/errors"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestCloudflareExactCleanupPaginationAndRestart(t *testing.T) {
	info := dns01.GetChallengeInfo(context.Background(), "example.com", "test-key.authorization")
	name := strings.TrimSuffix(info.EffectiveFQDN, ".")
	records := []cfRecord{}
	for i := 0; i < 240; i++ {
		records = append(records, cfRecord{ID: fmt.Sprint(i), Name: name, Type: "TXT", Content: info.Value})
	}
	records = append(records,
		cfRecord{ID: "other-value", Name: name, Type: "TXT", Content: "user-verification"},
		cfRecord{ID: "other-name", Name: "_acme-challenge.other.example.com", Type: "TXT", Content: info.Value},
		cfRecord{ID: "other-type", Name: name, Type: "A", Content: info.Value},
	)
	pages, deleted, created := 0, 0, false
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer isolated-test-token" {
			t.Error("missing scoped API token")
		}
		result := any(map[string]string{"id": "created"})
		switch {
		case r.URL.Path == "/client/v4/zones":
			if r.URL.Query().Get("name") != "example.com" {
				t.Error("zone scope missing")
			}
			result = []map[string]string{{"id": "zone-id", "name": "example.com"}}
		case r.URL.Path == "/client/v4/zones/zone-id/dns_records" && r.Method == "POST":
			var record cfRecord
			if json.NewDecoder(r.Body).Decode(&record) != nil || record.Name != name || record.Content != info.Value || record.Type != "TXT" {
				t.Error("incorrect TXT write")
			}
			created = true
		case r.URL.Path == "/client/v4/zones/zone-id/dns_records" && r.Method == "GET":
			q := r.URL.Query()
			if q.Get("type") != "TXT" || q.Get("name") != name || q.Get("content") != info.Value {
				t.Error("cleanup query not scoped")
			}
			page, _ := strconv.Atoi(q.Get("page"))
			pages++
			start := min((page-1)*100, len(records))
			result = records[start:min(start+100, len(records))]
		case strings.HasPrefix(r.URL.Path, "/client/v4/zones/zone-id/dns_records/") && r.Method == "DELETE":
			key := strings.TrimPrefix(r.URL.Path, "/client/v4/zones/zone-id/dns_records/")
			for i, record := range records {
				if record.ID == key {
					if record.Content != info.Value || record.Type != "TXT" || record.Name != name {
						t.Error("unrelated record deleted")
					}
					records = append(records[:i], records[i+1:]...)
					deleted++
					break
				}
			}
		default:
			t.Errorf("unexpected provider request: %s %s", r.Method, r.URL.Path)
		}
		writeJSON(w, 200, map[string]any{"success": true, "result": result})
	}))
	defer server.Close()
	endpoint, _ := url.Parse(server.URL)
	client := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		if r.URL.Host != "api.cloudflare.com" {
			t.Error("unexpected API host")
		}
		copy := r.Clone(r.Context())
		copy.URL.Scheme, copy.URL.Host = endpoint.Scheme, endpoint.Host
		return http.DefaultTransport.RoundTrip(copy)
	})}
	newProvider := func() *cloudflareDNS {
		return &cloudflareDNS{zone: "example.com", token: "isolated-test-token", client: client}
	}
	if e := newProvider().Present(context.Background(), "example.com", "test-token", "test-key.authorization"); e != nil || !created {
		t.Fatalf("present: %v", e)
	}
	// Construct a new adapter, losing all process-local state as after a crash.
	if e := newProvider().CleanUp(context.Background(), "example.com", "test-token", "test-key.authorization"); e != nil {
		t.Fatal(e)
	}
	if pages != 3 || deleted != 240 || len(records) != 3 {
		t.Fatalf("pagination/cleanup: pages=%d deleted=%d remaining=%d", pages, deleted, len(records))
	}
}

func TestCloudflareRateLimitRedaction(t *testing.T) {
	for _, after := range []string{"3600", time.Now().Add(time.Hour).UTC().Format(http.TimeFormat)} {
		c := &cloudflareDNS{zone: "example.com", token: "private-test-token", client: &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			w := httptest.NewRecorder()
			w.Header().Set("Retry-After", after)
			w.WriteHeader(429)
			_, _ = w.WriteString(`{"success":false,"errors":[{"message":"private-test-token"}]}`)
			return w.Result(), nil
		})}}
		e := c.Present(context.Background(), "example.com", "t", "k.a")
		var issue *IssueError
		if !errors.As(e, &issue) || !issue.Retry || issue.After < 59*time.Minute || strings.Contains(e.Error(), "private-test-token") {
			t.Fatalf("rate limit not safely handled: %v", e)
		}
	}
}

func TestDNSPodCleanupFindsLaterPagesAndPreservesOtherValues(t *testing.T) {
	s := dnsSnapshot{Zone: "example.com", FQDN: "_acme-challenge.example.com.", Value: "this-order-proof"}
	records := []*dnspod.RecordListItem{}
	for i := uint64(0); i < 250; i++ {
		value := "unrelated-txt"
		if i == 151 || i == 229 {
			value = s.Value
		}
		records = append(records, &dnspod.RecordListItem{RecordId: new(i), Name: new("_acme-challenge"), Type: new("TXT"), Value: &value})
	}
	// A provider returning an unexpected name must never broaden cleanup.
	records[0].Name, records[0].Value = new("another-name"), &s.Value
	pages := 0
	deleted := map[uint64]bool{}
	e := cleanupTencentRecords(context.Background(), s, func(_ context.Context, r *dnspod.DescribeRecordListRequest) (*dnspod.DescribeRecordListResponse, error) {
		if *r.Domain != s.Zone || *r.SubDomain != "_acme-challenge" || *r.RecordType != "TXT" || *r.Limit != 100 {
			t.Error("cleanup query not scoped")
		}
		pages++
		start := int(*r.Offset)
		return &dnspod.DescribeRecordListResponse{Response: &dnspod.DescribeRecordListResponseParams{RecordList: records[start:min(start+100, len(records))]}}, nil
	}, func(_ context.Context, r *dnspod.DeleteRecordRequest) error {
		if *r.Domain != s.Zone || *r.RecordId != 151 && *r.RecordId != 229 {
			t.Error("unrelated DNSPod record deleted")
		}
		deleted[*r.RecordId] = true
		return nil
	})
	if e != nil || pages != 3 || len(deleted) != 2 {
		t.Fatalf("DNSPod cleanup: pages=%d deleted=%v err=%v", pages, deleted, e)
	}
}

type failingDNS struct {
	challenge.Provider
	failure error
}

func (p *failingDNS) Present(context.Context, string, string, string) error { return p.failure }

func TestVendorThrottlingRemainsRetryableAndRedacted(t *testing.T) {
	a, mail, _, _ := testApp(t)
	u, cookie := loginUser(t, a, mail, "one@example.com")
	key := addCredential(t, a, cookie, "dnspod", "example.com")
	c, _ := a.credential(u.ID, key)
	for _, failure := range []error{
		&tencentErrors.TencentCloudSDKError{Code: "RequestLimitExceeded", Message: "private-provider-secret"},
		&tea.SDKError{Code: new("Throttling.User"), Message: new("private-provider-secret"), StatusCode: new(429)},
	} {
		e := a.present(context.Background(), Job{ID: "rate-limit-test"}, c, &failingDNS{failure: failure}, "example.com", "token", "key.auth")
		var issue *IssueError
		if !errors.As(e, &issue) || !issue.Retry || strings.Contains(e.Error(), "private-provider-secret") {
			t.Fatalf("unsafe DNS throttle response: %v", e)
		}
	}
}
