package main

import (
	"context"
	"crypto/tls"
	"encoding/base64"
	"errors"
	"fmt"
	"net"
	"net/mail"
	"net/smtp"
	"os"
	"strings"
	"time"
)

type Mailer interface {
	Send(context.Context, string, string, string) error
}
type SMTPMailer struct{ host, port, user, password, from string }

func validEmail(s string) bool {
	m, e := mail.ParseAddress(s)
	return e == nil && m.Address == s && len(s) <= 254 && !strings.ContainsAny(s, "\r\n") && strings.Contains(s, ".")
}
func newSMTP(c Config) (*SMTPMailer, error) {
	m := &SMTPMailer{host: c.SMTPHost, port: c.SMTPPort, user: c.SMTPUser, from: c.MailFrom}
	if c.SMTPUser != "" {
		if c.SMTPPasswordFile == "" {
			return nil, errors.New("SMTP password file required")
		}
		st, e := os.Stat(c.SMTPPasswordFile)
		if e != nil || !st.Mode().IsRegular() || st.Mode().Perm()&0077 != 0 {
			return nil, errors.New("SMTP password file must be private")
		}
		b, e := os.ReadFile(c.SMTPPasswordFile)
		if e != nil {
			return nil, e
		}
		m.password = strings.TrimSpace(string(b))
		if m.password == "" {
			return nil, errors.New("empty SMTP password")
		}
	}
	return m, nil
}
func (m *SMTPMailer) Send(ctx context.Context, to, subject, body string) error {
	if !validEmail(to) || strings.ContainsAny(subject, "\r\n") {
		return errors.New("invalid mail recipient or subject")
	}
	d := net.Dialer{Timeout: 10 * time.Second}
	addr := net.JoinHostPort(m.host, m.port)
	conn, err := d.DialContext(ctx, "tcp", addr)
	if err != nil {
		return errors.New("mail connection failed")
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(20 * time.Second))
	tlsConfig := &tls.Config{ServerName: m.host, MinVersion: tls.VersionTLS12}
	if m.port == "465" {
		tc := tls.Client(conn, tlsConfig)
		if err = tc.HandshakeContext(ctx); err != nil {
			return errors.New("mail TLS failed")
		}
		conn = tc
	}
	client, err := smtp.NewClient(conn, m.host)
	if err != nil {
		return errors.New("mail handshake failed")
	}
	defer client.Close()
	if m.port != "465" {
		if ok, _ := client.Extension("STARTTLS"); !ok {
			return errors.New("SMTP STARTTLS required")
		}
		if err = client.StartTLS(tlsConfig); err != nil {
			return errors.New("mail TLS failed")
		}
	}
	if m.user != "" {
		if err = client.Auth(smtp.PlainAuth("", m.user, m.password, m.host)); err != nil {
			return errors.New("mail authentication failed")
		}
	}
	if err = client.Mail(m.from); err != nil {
		return errors.New("mail sender rejected")
	}
	if err = client.Rcpt(to); err != nil {
		return errors.New("mail recipient rejected")
	}
	w, err := client.Data()
	if err != nil {
		return errors.New("mail delivery failed")
	}
	s := fmt.Sprintf("From: CloudFn FreeSSL <%s>\r\nTo: %s\r\nSubject: =?UTF-8?B?%s?=\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n", m.from, to, base64.StdEncoding.EncodeToString([]byte(subject)))
	encoded := base64.StdEncoding.EncodeToString([]byte(body))
	for len(encoded) > 76 {
		s += encoded[:76] + "\r\n"
		encoded = encoded[76:]
	}
	s += encoded + "\r\n"
	if _, err = w.Write([]byte(s)); err != nil {
		return errors.New("mail delivery failed")
	}
	if err = w.Close(); err != nil {
		return errors.New("mail delivery failed")
	}
	return client.Quit()
}
func (a *App) notice(user, dedupe, subject, body string) {
	_, _ = a.db.Exec("INSERT OR IGNORE INTO notices(id,user_id,dedupe,subject,body,next_at,created_at) VALUES(?,?,?,?,?,?,?)", id(), user, dedupe, subject, body, stamp(a.now()), stamp(a.now()))
}
