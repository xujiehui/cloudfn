package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	openapi "github.com/alibabacloud-go/darabonba-openapi/v2/client"
	"github.com/alibabacloud-go/tea/dara"
	"github.com/alibabacloud-go/tea/tea"
	alisdk "github.com/go-acme/alidns-20150109/v5/client"
	"github.com/go-acme/lego/v5/challenge"
	"github.com/go-acme/lego/v5/challenge/dns01"
	"github.com/go-acme/lego/v5/providers/dns/alidns"
	"github.com/go-acme/lego/v5/providers/dns/tencentcloud"
	dnspod "github.com/go-acme/tencentclouddnspod/v20210323"
	"github.com/miekg/dns"
	"github.com/tencentcloud/tencentcloud-sdk-go/tencentcloud/common"
	tencentErrors "github.com/tencentcloud/tencentcloud-sdk-go/tencentcloud/common/errors"
	"github.com/tencentcloud/tencentcloud-sdk-go/tencentcloud/common/profile"
)

type dnsRecord struct {
	Credential Credential        `json:"credential"`
	Secrets    map[string]string `json:"secrets"`
	Domain     string            `json:"domain"`
	Token      string            `json:"token"`
	KeyAuth    string            `json:"keyAuth"`
	FQDN       string            `json:"fqdn"`
	Value      string            `json:"value"`
}

// Credential.Sealed is excluded from JSON; the encrypted journal owns a snapshot
// of the exact credentials used for the write, including after credential rotation.
type dnsSnapshot struct {
	Provider, Zone, Domain, Token, KeyAuth, FQDN, Value string
	Secrets                                             map[string]string
}
type routedDNS struct {
	app       *App
	job       Job
	bindings  []Binding
	creds     map[string]Credential
	providers map[string]challenge.Provider
}

func (a *App) secrets(c Credential) (map[string]string, error) {
	b, e := a.vault.open("credential:"+c.UserID+":"+c.ID, c.Sealed)
	if e != nil {
		return nil, e
	}
	var s map[string]string
	e = json.Unmarshal(b, &s)
	return s, e
}
func provider(c Credential, secrets map[string]string) (challenge.Provider, error) {
	if c.Provider == "dnspod" {
		cfg := tencentcloud.NewDefaultConfig()
		cfg.SecretID = secrets["secretId"]
		cfg.SecretKey = secrets["secretKey"]
		cfg.PropagationTimeout = 10 * time.Minute
		cfg.PollingInterval = 5 * time.Second
		cfg.HTTPTimeout = 20 * time.Second
		return tencentcloud.NewDNSProviderConfig(cfg)
	}
	if c.Provider == "alidns" {
		cfg := alidns.NewDefaultConfig()
		cfg.APIKey = secrets["accessKeyId"]
		cfg.SecretKey = secrets["accessKeySecret"]
		cfg.RegionID = "cn-hangzhou"
		cfg.PropagationTimeout = 10 * time.Minute
		cfg.PollingInterval = 5 * time.Second
		cfg.HTTPTimeout = 20 * time.Second
		return alidns.NewDNSProviderConfig(cfg)
	}
	if c.Provider == "cloudflare" {
		return &cloudflareDNS{zone: c.Zone, token: secrets["apiToken"], client: &http.Client{Timeout: 20 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}, nil
	}
	return nil, errors.New("unsupported DNS provider")
}

func (a *App) dnsProvider(c Credential, secrets map[string]string) (challenge.Provider, error) {
	if a.dnsFactory != nil {
		return a.dnsFactory(c, secrets)
	}
	return provider(c, secrets)
}

func (a *App) resolveTXT(ctx context.Context, fqdn string) ([]string, error) {
	if a.lookupTXT != nil {
		return a.lookupTXT(ctx, fqdn)
	}
	return net.DefaultResolver.LookupTXT(ctx, fqdn)
}

// A short-lived permission probe must not prime recursive caches with a TXT
// value that is removed before the CA challenge is added. Query the current
// authorities directly, keeping the normal ACME propagation checks intact.
func (a *App) resolveProofTXT(ctx context.Context, fqdn string) ([]string, error) {
	if a.lookupTXT != nil {
		return a.lookupTXT(ctx, fqdn)
	}
	zone, err := dns01.DefaultClient().FindZoneByFqdn(ctx, fqdn)
	if err != nil {
		return nil, err
	}
	servers, err := net.DefaultResolver.LookupNS(ctx, zone)
	if err != nil {
		return nil, err
	}
	addresses := make([]string, 0, len(servers))
	for _, server := range servers {
		addresses = append(addresses, net.JoinHostPort(server.Host, "53"))
	}
	return queryProofAuthorities(ctx, fqdn, addresses)
}

func queryProofAuthorities(ctx context.Context, fqdn string, servers []string) ([]string, error) {
	if len(servers) == 0 {
		return nil, errors.New("no authoritative DNS servers")
	}
	var common map[string]bool
	for _, server := range servers {
		message := new(dns.Msg)
		message.SetQuestion(fqdn, dns.TypeTXT)
		message.RecursionDesired = false
		client := &dns.Client{Timeout: 5 * time.Second}
		reply, _, err := client.ExchangeContext(ctx, message, server)
		if err == nil && reply != nil && reply.Truncated {
			client.Net = "tcp"
			reply, _, err = client.ExchangeContext(ctx, message, server)
		}
		if err != nil || reply == nil || reply.Rcode != dns.RcodeSuccess || !reply.Authoritative {
			return nil, errors.New("authoritative DNS propagation is not ready")
		}
		values := map[string]bool{}
		for _, record := range reply.Answer {
			if txt, ok := record.(*dns.TXT); ok && strings.EqualFold(txt.Hdr.Name, fqdn) {
				values[strings.Join(txt.Txt, "")] = true
			}
		}
		if common == nil {
			common = values
		} else {
			for value := range common {
				if !values[value] {
					delete(common, value)
				}
			}
		}
	}
	values := make([]string, 0, len(common))
	for value := range common {
		values = append(values, value)
	}
	return values, nil
}
func (a *App) newRouter(j Job, bindings []Binding, creds map[string]Credential) (*routedDNS, error) {
	r := &routedDNS{app: a, job: j, bindings: bindings, creds: creds, providers: map[string]challenge.Provider{}}
	for key, c := range creds {
		s, e := a.secrets(c)
		if e != nil {
			return nil, e
		}
		p, e := a.dnsProvider(c, s)
		if e != nil {
			return nil, &IssueError{Code: "invalid_dns_credentials", Message: "DNS 凭据无法初始化，请检查授权配置"}
		}
		r.providers[key] = p
	}
	return r, nil
}
func (r *routedDNS) pick(domain string) (Credential, challenge.Provider, error) {
	base := strings.TrimSuffix(strings.TrimPrefix(domain, "*."), ".")
	// lego passes the same base name for the wildcard and apex authorization.
	for _, b := range r.bindings {
		if strings.TrimPrefix(b.Domain, "*.") == base {
			c := r.creds[b.CredentialID]
			return c, r.providers[c.ID], nil
		}
	}
	return Credential{}, nil, &IssueError{Code: "invalid_binding", Message: "域名缺少有效 DNS 授权"}
}
func (r *routedDNS) Timeout() (time.Duration, time.Duration) {
	var timeout, interval time.Duration
	for _, p := range r.providers {
		t, poll := 10*time.Minute, 5*time.Second
		if timed, ok := p.(challenge.ProviderTimeout); ok {
			t, poll = timed.Timeout()
		}
		timeout = max(timeout, t)
		interval = max(interval, poll)
	}
	if timeout <= 0 || interval <= 0 {
		return 10 * time.Minute, 5 * time.Second
	}
	return timeout, interval
}
func (r *routedDNS) Present(ctx context.Context, domain, token, keyAuth string) error {
	c, p, e := r.pick(domain)
	if e != nil {
		return e
	}
	return r.app.present(ctx, r.job, c, p, domain, token, keyAuth)
}
func (r *routedDNS) CleanUp(ctx context.Context, domain, token, keyAuth string) error {
	// Cleanup uses the durable snapshot, not vendor process-local record IDs.
	return r.app.cleanupMatching(ctx, r.job.ID, domain, token, keyAuth)
}
func (a *App) present(ctx context.Context, j Job, c Credential, p challenge.Provider, domain, token, keyAuth string) error {
	info := dns01.GetChallengeInfo(ctx, domain, keyAuth)
	if !inZone(strings.TrimSuffix(info.EffectiveFQDN, "."), c.Zone) {
		return &IssueError{Code: "external_cname", Message: "验证记录指向授权区域之外，请为目标 DNS 区域配置授权"}
	}
	// Different credentials may describe overlapping zones or CNAME targets.
	// Serialize the actual TXT name as well as the configured DNS zone.
	if e := a.lockNames(j, []string{"txt:" + strings.ToLower(info.EffectiveFQDN)}); e != nil {
		return e
	}
	s, e := a.secrets(c)
	if e != nil {
		return e
	}
	snapshot := dnsSnapshot{Provider: c.Provider, Zone: c.Zone, Domain: domain, Token: token, KeyAuth: keyAuth, FQDN: info.EffectiveFQDN, Value: info.Value, Secrets: s}
	key := id()
	sealed, e := a.vault.seal("dns-journal:"+key, []byte(jsonText(snapshot)))
	if e != nil {
		return e
	}
	// Write ahead: timeout or process termination after the provider accepted the
	// mutation is still recoverable by exact record value.
	if _, e = a.db.Exec("INSERT INTO dns_journal(id,job_id,credential_id,sealed,created_at) VALUES(?,?,?,?,?)", key, j.ID, c.ID, sealed, stamp(a.now())); e != nil {
		return e
	}
	if e = p.Present(ctx, domain, token, keyAuth); e != nil {
		var known *IssueError
		if errors.As(e, &known) {
			return known
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		var network net.Error
		if errors.As(e, &network) {
			return &IssueError{Code: "dns_network", Message: "DNS 服务连接暂时失败，将自动重试", Retry: true}
		}
		var tc *tencentErrors.TencentCloudSDKError
		var ali *tea.SDKError
		if errors.As(e, &tc) && strings.HasPrefix(tc.Code, "RequestLimitExceeded") || errors.As(e, &ali) && (ali.StatusCode != nil && (*ali.StatusCode == 429 || *ali.StatusCode >= 500) || ali.Code != nil && strings.HasPrefix(*ali.Code, "Throttling")) {
			return &IssueError{Code: "dns_rate_limited", Message: "DNS 服务暂时限流或不可用，将稍后重试", Retry: true, After: time.Minute}
		}
		return &IssueError{Code: "dns_write_failed", Message: "DNS 记录写入失败，请检查凭据的区域和写入权限"}
	}
	return nil
}
func (a *App) checkCredential(ctx context.Context, j Job, c Credential) error {
	return a.proveCredential(ctx, j, c, "_freessl-check-"+id()[:12]+"."+c.Zone)
}

func (a *App) proveCredential(ctx context.Context, j Job, c Credential, domain string) error {
	s, e := a.secrets(c)
	if e != nil {
		return e
	}
	p, e := a.dnsProvider(c, s)
	if e != nil {
		return &IssueError{Code: "invalid_dns_credentials", Message: "DNS 凭据不可用"}
	}
	// Fresh proof for every order, even if the CA reuses an authorization.
	token, keyAuth := id(), id()+"."+id()
	if e = a.present(ctx, j, c, p, domain, token, keyAuth); e != nil {
		return e
	}
	info := dns01.GetChallengeInfo(ctx, domain, keyAuth)
	deadline := time.NewTimer(10 * time.Minute)
	defer deadline.Stop()
	tick := time.NewTicker(5 * time.Second)
	defer tick.Stop()
	for {
		queryCtx, queryCancel := context.WithTimeout(ctx, 10*time.Second)
		values, err := a.resolveProofTXT(queryCtx, info.EffectiveFQDN)
		queryCancel()
		if err == nil {
			for _, v := range values {
				if v == info.Value {
					return a.cleanupMatching(ctx, j.ID, domain, token, keyAuth)
				}
			}
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-deadline.C:
			return &IssueError{Code: "dns_propagation_timeout", Message: "DNS 写入后未传播，请检查解析服务和授权区域", Retry: true}
		case <-tick.C:
		}
	}
}
func (a *App) cleanupMatching(ctx context.Context, job, domain, token, keyAuth string) error {
	return a.cleanupSelected(ctx, job, func(s dnsSnapshot) bool { return s.Domain == domain && s.Token == token && s.KeyAuth == keyAuth })
}
func (a *App) cleanupJob(ctx context.Context, job string) error {
	return a.cleanupSelected(ctx, job, func(dnsSnapshot) bool { return true })
}
func (a *App) cleanupSelected(ctx context.Context, job string, match func(dnsSnapshot) bool) error {
	rows, e := a.db.Query("SELECT id,sealed FROM dns_journal WHERE job_id=? AND cleaned=0 ORDER BY created_at", job)
	if e != nil {
		return e
	}
	type row struct {
		id     string
		sealed []byte
	}
	items := []row{}
	for rows.Next() {
		var v row
		if e = rows.Scan(&v.id, &v.sealed); e != nil {
			rows.Close()
			return e
		}
		items = append(items, v)
	}
	e = rows.Err()
	rows.Close()
	if e != nil {
		return e
	}
	var first error
	for _, item := range items {
		b, err := a.vault.open("dns-journal:"+item.id, item.sealed)
		if err != nil {
			return err
		}
		var s dnsSnapshot
		if err = json.Unmarshal(b, &s); err != nil {
			return err
		}
		if !match(s) {
			continue
		}
		if err := a.lockNames(Job{ID: job}, []string{"txt:" + strings.ToLower(s.FQDN)}); err != nil {
			if first == nil {
				first = err
			}
			continue
		}
		// Do not follow a changed CNAME during cleanup: it could target a new zone.
		info := dns01.GetChallengeInfo(ctx, s.Domain, s.KeyAuth)
		if info.EffectiveFQDN != s.FQDN || info.Value != s.Value {
			if first == nil {
				first = errors.New("DNS validation target changed; manual cleanup required")
			}
			continue
		}
		p, err := a.dnsProvider(Credential{Provider: s.Provider, Zone: s.Zone}, s.Secrets)
		if err == nil {
			if s.Provider == "alidns" && a.dnsFactory == nil {
				err = cleanupAli(ctx, s)
			} else if s.Provider == "dnspod" && a.dnsFactory == nil {
				err = cleanupTencent(ctx, s)
			} else {
				err = p.CleanUp(ctx, s.Domain, s.Token, s.KeyAuth)
			}
		}
		if err != nil {
			if first == nil {
				first = errors.New("DNS cleanup pending")
			}
			continue
		}
		if _, err = a.db.Exec("UPDATE dns_journal SET cleaned=1 WHERE id=?", item.id); err != nil {
			return err
		}
	}
	return first
}

// The upstream adapter reads only the first 500 records when cleaning up. Use
// an exact RR filter and pagination here so large user zones are safe too.
func cleanupAli(ctx context.Context, s dnsSnapshot) error {
	cfg := new(openapi.Config).SetAccessKeyId(s.Secrets["accessKeyId"]).SetAccessKeySecret(s.Secrets["accessKeySecret"]).SetRegionId("cn-hangzhou").SetEndpoint("alidns.aliyuncs.com").SetReadTimeout(20000)
	client, e := alisdk.NewClient(cfg)
	if e != nil {
		return e
	}
	rr, e := dns01.ExtractSubDomain(s.FQDN, s.Zone)
	if e != nil {
		return e
	}
	ids := []string{}
	for page := int64(1); page <= 1000; page++ {
		request := new(alisdk.DescribeDomainRecordsRequest).SetDomainName(s.Zone).SetRRKeyWord(rr).SetTypeKeyWord("TXT").SetSearchMode("EXACT").SetPageSize(500).SetPageNumber(page)
		response, e := alisdk.DescribeDomainRecordsWithContext(ctx, client, request, &dara.RuntimeOptions{})
		if e != nil {
			return e
		}
		if response.Body == nil || response.Body.DomainRecords == nil {
			return errors.New("invalid AliDNS response")
		}
		for _, record := range response.Body.DomainRecords.Record {
			if record.RR != nil && *record.RR == rr && record.Type != nil && *record.Type == "TXT" && record.Value != nil && *record.Value == s.Value && record.RecordId != nil {
				ids = append(ids, *record.RecordId)
			}
		}
		if response.Body.TotalCount == nil || page*500 >= *response.Body.TotalCount {
			break
		}
		if page == 1000 {
			return errors.New("too many AliDNS records")
		}
	}
	for _, record := range ids {
		_, e := alisdk.DeleteDomainRecordWithContext(ctx, client, new(alisdk.DeleteDomainRecordRequest).SetRecordId(record), &dara.RuntimeOptions{})
		if e != nil {
			return e
		}
	}
	return nil
}

// DNSPod's upstream cleanup fetches only the first 100 records. Collect every
// matching ID before deleting, preserving other TXT values and other names.
func cleanupTencent(ctx context.Context, s dnsSnapshot) error {
	settings := profile.NewClientProfile()
	settings.HttpProfile.Endpoint = "dnspod.tencentcloudapi.com"
	settings.HttpProfile.ReqTimeout = 20
	client, err := dnspod.NewClient(common.NewCredential(s.Secrets["secretId"], s.Secrets["secretKey"]), "", settings)
	if err != nil {
		return err
	}
	return cleanupTencentRecords(ctx, s, func(ctx context.Context, r *dnspod.DescribeRecordListRequest) (*dnspod.DescribeRecordListResponse, error) {
		return dnspod.DescribeRecordListWithContext(ctx, client, r)
	}, func(ctx context.Context, r *dnspod.DeleteRecordRequest) error {
		_, e := dnspod.DeleteRecordWithContext(ctx, client, r)
		return e
	})
}

func cleanupTencentRecords(ctx context.Context, s dnsSnapshot, list func(context.Context, *dnspod.DescribeRecordListRequest) (*dnspod.DescribeRecordListResponse, error), remove func(context.Context, *dnspod.DeleteRecordRequest) error) error {
	rr, err := dns01.ExtractSubDomain(s.FQDN, s.Zone)
	if err != nil {
		return err
	}
	ids := []uint64{}
	complete := false
	for offset := uint64(0); offset < 100000; offset += 100 {
		req := dnspod.NewDescribeRecordListRequest()
		req.Domain, req.SubDomain, req.RecordType, req.RecordLine, req.ErrorOnEmpty = &s.Zone, &rr, new("TXT"), new("默认"), new("no")
		req.Offset, req.Limit = &offset, new(uint64(100))
		response, e := list(ctx, req)
		if e != nil {
			return e
		}
		if response == nil || response.Response == nil {
			return errors.New("invalid DNSPod response")
		}
		for _, record := range response.Response.RecordList {
			if record.RecordId != nil && record.Value != nil && *record.Value == s.Value && record.Name != nil && *record.Name == rr && record.Type != nil && *record.Type == "TXT" {
				ids = append(ids, *record.RecordId)
			}
		}
		if len(response.Response.RecordList) < 100 {
			complete = true
			break
		}
	}
	if !complete {
		return errors.New("too many DNSPod records")
	}
	for _, id := range ids {
		req := dnspod.NewDeleteRecordRequest()
		req.Domain, req.RecordId = &s.Zone, &id
		if err = remove(ctx, req); err != nil {
			return err
		}
	}
	return nil
}
func (a *App) cleanupOrphans(ctx context.Context) {
	rows, e := a.db.Query("SELECT DISTINCT d.job_id FROM dns_journal d LEFT JOIN jobs j ON j.id=d.job_id WHERE d.cleaned=0 AND (j.status IS NULL OR j.status NOT IN ('running','queued')) LIMIT 10")
	if e != nil {
		return
	}
	ids := []string{}
	for rows.Next() {
		var key string
		_ = rows.Scan(&key)
		ids = append(ids, key)
	}
	rows.Close()
	for _, key := range ids {
		if ctx.Err() != nil {
			return
		}
		cleanup, cancel := context.WithTimeout(ctx, 30*time.Second)
		_ = a.cleanupJob(cleanup, key)
		cancel()
		_, _ = a.db.Exec("DELETE FROM locks WHERE job_id=?", key)
	}
}

// Cloudflare's lego adapter stores record IDs only in memory. This adapter uses
// exact TXT content on deletion, allowing safe cleanup after a process restart.
type cloudflareDNS struct {
	zone, token string
	client      *http.Client
}
type cfRecord struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Type    string `json:"type"`
	Content string `json:"content"`
}

func (c *cloudflareDNS) call(ctx context.Context, method, route string, input any, result any) error {
	var body io.Reader
	if input != nil {
		body = strings.NewReader(jsonText(input))
	}
	req, e := http.NewRequestWithContext(ctx, method, "https://api.cloudflare.com/client/v4"+route, body)
	if e != nil {
		return e
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	req.Header.Set("Content-Type", "application/json")
	resp, e := c.client.Do(req)
	if e != nil {
		return e
	}
	defer resp.Body.Close()
	raw, e := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if e != nil {
		return e
	}
	if resp.StatusCode == 429 {
		after, _ := strconv.Atoi(resp.Header.Get("Retry-After"))
		delay := time.Duration(after) * time.Second
		if at, err := http.ParseTime(resp.Header.Get("Retry-After")); err == nil {
			delay = time.Until(at)
		}
		return &IssueError{Code: "dns_rate_limited", Message: "DNS 服务限流，将稍后重试", Retry: true, After: max(time.Minute, delay)}
	}
	if resp.StatusCode >= 500 {
		return &IssueError{Code: "dns_unavailable", Message: "DNS 服务暂时不可用，将稍后重试", Retry: true}
	}
	var envelope struct {
		Success bool            `json:"success"`
		Result  json.RawMessage `json:"result"`
	}
	if json.Unmarshal(raw, &envelope) != nil || !envelope.Success || resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return errors.New("Cloudflare API request rejected")
	}
	if result != nil {
		return json.Unmarshal(envelope.Result, result)
	}
	return nil
}
func (c *cloudflareDNS) zoneID(ctx context.Context) (string, error) {
	var zones []struct {
		ID   string `json:"id"`
		Name string `json:"name"`
	}
	e := c.call(ctx, "GET", "/zones?name="+url.QueryEscape(c.zone)+"&per_page=50", nil, &zones)
	if e != nil {
		return "", e
	}
	for _, z := range zones {
		if z.Name == c.zone {
			return z.ID, nil
		}
	}
	return "", errors.New("Cloudflare zone not accessible")
}
func (c *cloudflareDNS) Present(ctx context.Context, domain, token, keyAuth string) error {
	zone, e := c.zoneID(ctx)
	if e != nil {
		return e
	}
	info := dns01.GetChallengeInfo(ctx, domain, keyAuth)
	return c.call(ctx, "POST", "/zones/"+zone+"/dns_records", map[string]any{"type": "TXT", "name": strings.TrimSuffix(info.EffectiveFQDN, "."), "content": info.Value, "ttl": 120}, nil)
}
func (c *cloudflareDNS) CleanUp(ctx context.Context, domain, token, keyAuth string) error {
	zone, e := c.zoneID(ctx)
	if e != nil {
		return e
	}
	info := dns01.GetChallengeInfo(ctx, domain, keyAuth)
	name := strings.TrimSuffix(info.EffectiveFQDN, ".")
	ids := []string{}
	finished := false
	for page := 1; page <= 1000; page++ {
		var records []cfRecord
		route := fmt.Sprintf("/zones/%s/dns_records?type=TXT&name=%s&content=%s&per_page=100&page=%d", zone, url.QueryEscape(name), url.QueryEscape(info.Value), page)
		if e = c.call(ctx, "GET", route, nil, &records); e != nil {
			return e
		}
		for _, r := range records {
			if r.Type == "TXT" && strings.EqualFold(r.Name, name) && r.Content == info.Value {
				ids = append(ids, r.ID)
			}
		}
		if len(records) < 100 {
			finished = true
			break
		}
	}
	if !finished {
		return errors.New("too many TXT records")
	}
	for _, key := range ids {
		if e = c.call(ctx, "DELETE", "/zones/"+zone+"/dns_records/"+key, nil, nil); e != nil {
			return e
		}
	}
	return nil
}

var _ challenge.Provider = (*cloudflareDNS)(nil)
