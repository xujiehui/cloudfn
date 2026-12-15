package main

import (
	"crypto/hmac"
	"crypto/rand"
	"database/sql"
	"encoding/base64"
	"errors"
	"fmt"
	"math/big"
	"net"
	"net/http"
	"strings"
	"time"
)

var randomRead = rand.Read

func (a *App) cookieName() string {
	if strings.HasPrefix(a.cfg.Origin, "https://") {
		return "__Host-freessl"
	}
	return "freessl_dev"
}
func (a *App) cookie(w http.ResponseWriter, value string, maxAge int) {
	http.SetCookie(w, &http.Cookie{Name: a.cookieName(), Value: value, Path: "/", Secure: strings.HasPrefix(a.cfg.Origin, "https://"), HttpOnly: true, SameSite: http.SameSiteStrictMode, MaxAge: maxAge})
}
func (a *App) clientIP(r *http.Request) string {
	host, _, _ := net.SplitHostPort(r.RemoteAddr)
	ip := net.ParseIP(host)
	if ip != nil && a.cfg.TrustedProxies[ip.String()] {
		forward := strings.TrimSpace(r.Header.Get("X-Forwarded-For"))
		if !strings.Contains(forward, ",") {
			if p := net.ParseIP(forward); p != nil {
				return p.String()
			}
		}
	}
	return host
}
func (a *App) session(r *http.Request) (User, int64, error) {
	var u User
	var verified int64
	c, err := r.Cookie(a.cookieName())
	if err != nil || len(c.Value) > 256 {
		return u, 0, errors.New("no session")
	}
	err = a.db.QueryRow("SELECT u.id,u.email,u.disabled,s.verified_at FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.digest=? AND s.expires_at>? AND u.disabled=0", a.vault.digest("session", c.Value), stamp(a.now())).Scan(&u.ID, &u.Email, &u.Disabled, &verified)
	u.Admin = a.cfg.Admins[u.Email]
	return u, verified, err
}
func (a *App) require(w http.ResponseWriter, r *http.Request, recent bool) (User, bool) {
	u, at, err := a.session(r)
	if err != nil {
		apiError(w, 401, "login_required", "请先登录")
		return u, false
	}
	if recent && stamp(a.now())-at > 600 {
		apiError(w, 403, "recent_login_required", "请重新验证邮箱后下载私钥或执行此操作")
		return u, false
	}
	return u, true
}
func (a *App) takeRate(tx *sql.Tx, bucket string, window time.Duration, limit int) bool {
	now := stamp(a.now())
	var count int
	if err := tx.QueryRow("SELECT count(*) FROM rate_events WHERE bucket=? AND at>?", bucket, now-int64(window.Seconds())).Scan(&count); err != nil || count >= limit {
		return false
	}
	_, err := tx.Exec("INSERT INTO rate_events VALUES(?,?)", bucket, now)
	return err == nil
}
func (a *App) sendCode(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Email string `json:"email"`
	}
	if !decode(w, r, &in) {
		return
	}
	in.Email = strings.ToLower(strings.TrimSpace(in.Email))
	if !validEmail(in.Email) {
		apiError(w, 400, "invalid_email", "请输入有效邮箱")
		return
	}
	now := stamp(a.now())
	tx, err := a.db.Begin()
	if err != nil {
		apiError(w, 503, "busy", "请稍后重试")
		return
	}
	defer rollback(tx)
	if !a.takeRate(tx, "otp-minute:"+in.Email, time.Minute, 1) || !a.takeRate(tx, "otp-hour:"+in.Email, time.Hour, 10) || !a.takeRate(tx, "otp-ip:"+a.clientIP(r), time.Hour, 30) {
		apiError(w, 429, "rate_limited", "验证码发送过于频繁，请稍后再试")
		return
	}
	n, err := rand.Int(rand.Reader, big.NewInt(100000000))
	if err != nil {
		apiError(w, 503, "unavailable", "服务暂不可用")
		return
	}
	code := fmt.Sprintf("%08d", n.Int64())
	key := id()
	_, err = tx.Exec("DELETE FROM codes WHERE email=?", in.Email)
	if err == nil {
		_, err = tx.Exec("INSERT INTO codes(id,email,digest,expires_at,created_at) VALUES(?,?,?,?,?)", key, in.Email, a.vault.digest("otp", key+":"+code), now+600, now)
	}
	if err != nil || tx.Commit() != nil {
		apiError(w, 503, "busy", "请稍后重试")
		return
	}
	if err = a.mailer.Send(r.Context(), in.Email, "CloudFn FreeSSL 登录验证码", "你的验证码是："+code+"\n\n10 分钟内有效，最多尝试 5 次。请勿向他人提供验证码。\n如果不是你发起的操作，请忽略。\n"+a.cfg.Origin); err != nil {
		_, _ = a.db.Exec("DELETE FROM codes WHERE id=?", key)
		apiError(w, 503, "mail_unavailable", "邮件暂未发送成功，请稍后重试")
		return
	}
	writeJSON(w, 202, map[string]string{"challengeId": key, "message": "验证码已发送"})
}
func (a *App) verifyCode(w http.ResponseWriter, r *http.Request) {
	var in struct {
		ChallengeID string `json:"challengeId"`
		Code        string `json:"code"`
	}
	if !decode(w, r, &in) {
		return
	}
	if len(in.ChallengeID) != 32 || len(in.Code) != 8 {
		apiError(w, 400, "invalid_code", "验证码无效或已过期")
		return
	}
	tx, err := a.db.Begin()
	if err != nil {
		apiError(w, 503, "busy", "请稍后重试")
		return
	}
	defer rollback(tx)
	if !a.takeRate(tx, "verify-ip:"+a.clientIP(r), time.Minute, 30) {
		apiError(w, 429, "rate_limited", "尝试过于频繁")
		return
	}
	var email, digest string
	var expires int64
	var attempts int
	err = tx.QueryRow("SELECT email,digest,expires_at,attempts FROM codes WHERE id=?", in.ChallengeID).Scan(&email, &digest, &expires, &attempts)
	if err != nil || expires <= stamp(a.now()) || attempts >= 5 {
		_ = tx.Commit()
		apiError(w, 400, "invalid_code", "验证码无效或已过期")
		return
	}
	if !hmac.Equal([]byte(digest), []byte(a.vault.digest("otp", in.ChallengeID+":"+in.Code))) {
		_, _ = tx.Exec("UPDATE codes SET attempts=attempts+1 WHERE id=?", in.ChallengeID)
		_ = tx.Commit()
		apiError(w, 400, "invalid_code", "验证码无效或已过期")
		return
	}
	u := User{Email: email, Admin: a.cfg.Admins[email]}
	err = tx.QueryRow("SELECT id,disabled FROM users WHERE email=?", email).Scan(&u.ID, &u.Disabled)
	if err == sql.ErrNoRows {
		var count int
		_ = tx.QueryRow("SELECT count(*) FROM users").Scan(&count)
		if count >= a.cfg.MaxUsers {
			apiError(w, 403, "trial_full", "公开试用名额已满，请联系管理员")
			return
		}
		u.ID = id()
		_, err = tx.Exec("INSERT INTO users(id,email,created_at) VALUES(?,?,?)", u.ID, email, stamp(a.now()))
	}
	if err != nil || u.Disabled {
		apiError(w, 403, "account_disabled", "此账户暂不可用")
		return
	}
	_, err = tx.Exec("DELETE FROM codes WHERE id=?", in.ChallengeID)
	tokenBytes := make([]byte, 32)
	if _, e := rand.Read(tokenBytes); e != nil {
		apiError(w, 503, "unavailable", "服务暂不可用")
		return
	}
	token := base64.RawURLEncoding.EncodeToString(tokenBytes)
	if err == nil {
		_, err = tx.Exec("INSERT INTO sessions VALUES(?,?,?,?)", a.vault.digest("session", token), u.ID, stamp(a.now().Add(12*time.Hour)), stamp(a.now()))
	}
	if err != nil || tx.Commit() != nil {
		apiError(w, 503, "busy", "请稍后重试")
		return
	}
	a.cookie(w, token, 43200)
	a.audit(u.ID, "login", u.ID)
	writeJSON(w, 200, u)
}
func (a *App) logout(w http.ResponseWriter, r *http.Request) {
	if c, err := r.Cookie(a.cookieName()); err == nil {
		_, _ = a.db.Exec("DELETE FROM sessions WHERE digest=?", a.vault.digest("session", c.Value))
	}
	a.cookie(w, "", -1)
	writeJSON(w, 200, map[string]bool{"ok": true})
}
