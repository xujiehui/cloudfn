package main

import (
	"context"
	"net"
	"testing"
	"time"

	"github.com/miekg/dns"
)

func proofAuthority(t *testing.T, values []string, authoritative, truncateUDP bool) string {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	packet, err := net.ListenPacket("udp", listener.Addr().String())
	if err != nil {
		listener.Close()
		t.Fatal(err)
	}
	handler := dns.HandlerFunc(func(w dns.ResponseWriter, request *dns.Msg) {
		if request.RecursionDesired || len(request.Question) != 1 || request.Question[0].Qtype != dns.TypeTXT {
			t.Error("permission proof must query TXT without requesting recursion")
		}
		reply := new(dns.Msg)
		reply.SetReply(request)
		reply.Authoritative = authoritative
		if truncateUDP && w.RemoteAddr().Network() == "udp" {
			reply.Truncated = true
		} else {
			for _, value := range values {
				reply.Answer = append(reply.Answer, &dns.TXT{Hdr: dns.RR_Header{Name: request.Question[0].Name, Rrtype: dns.TypeTXT, Class: dns.ClassINET, Ttl: 600}, Txt: []string{value}})
			}
		}
		_ = w.WriteMsg(reply)
	})
	udp := &dns.Server{PacketConn: packet, Handler: handler}
	tcp := &dns.Server{Listener: listener, Net: "tcp", Handler: handler}
	go func() { _ = udp.ActivateAndServe() }()
	go func() { _ = tcp.ActivateAndServe() }()
	t.Cleanup(func() {
		_ = udp.Shutdown()
		_ = tcp.Shutdown()
	})
	return listener.Addr().String()
}

func TestPermissionProofRequiresAllAuthorities(t *testing.T) {
	first := proofAuthority(t, []string{"fresh-proof", "unrelated-existing-txt"}, true, false)
	second := proofAuthority(t, []string{"unrelated-existing-txt"}, true, false)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	values, err := queryProofAuthorities(ctx, "_acme-challenge.example.com.", []string{first, second})
	if err != nil {
		t.Fatal(err)
	}
	if len(values) != 1 || values[0] != "unrelated-existing-txt" {
		t.Fatal("a proof missing from one authority was accepted")
	}
}

func TestPermissionProofAvoidsRecursiveCacheAndHandlesTCP(t *testing.T) {
	// A recursive cache may still hold a previous probe. Only current answers
	// from every authority prove that the new write is visible; the helper must
	// never ask these servers to recurse or seed the application's TXT cache.
	first := proofAuthority(t, []string{"fresh-proof"}, true, true)
	second := proofAuthority(t, []string{"fresh-proof", "older-value"}, true, false)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	values, err := queryProofAuthorities(ctx, "_acme-challenge.example.com.", []string{first, second})
	if err != nil || len(values) != 1 || values[0] != "fresh-proof" {
		t.Fatalf("authoritative proof or TCP retry failed: %v %v", values, err)
	}
}

func TestPermissionProofRejectsNonAuthoritativeAnswers(t *testing.T) {
	server := proofAuthority(t, []string{"fresh-proof"}, false, false)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if _, err := queryProofAuthorities(ctx, "_acme-challenge.example.com.", []string{server}); err == nil {
		t.Fatal("a recursive or referral answer was accepted as an authoritative proof")
	}
	if _, err := queryProofAuthorities(ctx, "_acme-challenge.example.com.", nil); err == nil {
		t.Fatal("an empty authority set was accepted")
	}
}
