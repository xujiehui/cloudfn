package main

import (
	"errors"
	"net"
	"strings"

	"golang.org/x/net/idna"
	"golang.org/x/net/publicsuffix"
)

func normalizeDomain(input string, wildcard bool) (string, error) {
	s := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(input), "."))
	prefix := ""
	if strings.HasPrefix(s, "*.") {
		if !wildcard {
			return "", errors.New("此处不接受通配符")
		}
		prefix = "*."
		s = strings.TrimPrefix(s, "*.")
	}
	s, err := idna.Lookup.ToASCII(s)
	if err != nil || len(s) > 253 || net.ParseIP(s) != nil {
		return "", errors.New("请输入公开 DNS 域名")
	}
	suffix, icann := publicsuffix.PublicSuffix(s)
	if !icann && !strings.Contains(suffix, ".") {
		return "", errors.New("不支持保留或内部域名")
	}
	if _, err = publicsuffix.EffectiveTLDPlusOne(s); err != nil {
		return "", errors.New("请输入可注册域名及其子域名")
	}
	for _, label := range strings.Split(s, ".") {
		if len(label) == 0 || len(label) > 63 || label[0] == '-' || label[len(label)-1] == '-' {
			return "", errors.New("域名格式不正确")
		}
		for _, c := range label {
			if !(c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '-') {
				return "", errors.New("域名包含非法字符")
			}
		}
	}
	return prefix + s, nil
}
func inZone(domain, zone string) bool {
	d := strings.TrimPrefix(domain, "*.")
	return d == zone || strings.HasSuffix(d, "."+zone)
}

// Let's Encrypt rejects a concrete identifier already covered by a wildcard in
// the same order. A wildcard covers exactly one label, not the apex or deeper
// subdomains. Check the complete normalized set so input order does not matter.
func validateDomainSet(domains []string) error {
	set := make(map[string]bool, len(domains))
	for _, domain := range domains {
		set[domain] = true
	}
	for _, domain := range domains {
		if strings.HasPrefix(domain, "*.") {
			continue
		}
		if dot := strings.IndexByte(domain, '.'); dot >= 0 && set["*"+domain[dot:]] {
			return &IssueError{Code: "redundant_domain", Message: "通配符已覆盖同级子域名，请移除重复覆盖的子域名后申请（根域名可保留）"}
		}
	}
	return nil
}
