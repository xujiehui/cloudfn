package main

import (
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/go-acme/lego/v5/challenge"
)

type Config struct {
	MetricsToken, DelegationFile, OperatorName                                                                                 string
	Origin, Listen, DBPath, StaticDir, KeyFile, Environment, Contact, SMTPHost, SMTPPort, SMTPUser, SMTPPasswordFile, MailFrom string
	Admins                                                                                                                     map[string]bool
	TrustedProxies                                                                                                             map[string]bool
	MaxUsers, MaxCertificates, Workers                                                                                         int
}
type App struct {
	cfg         Config
	db          *sql.DB
	vault       *Vault
	mailer      Mailer
	issuer      Issuer
	now         func() time.Time
	mu          sync.Mutex
	running     map[string]context.CancelFunc
	wake        chan struct{}
	dnsFactory  func(Credential, map[string]string) (challenge.Provider, error)
	lookupTXT   func(context.Context, string) ([]string, error)
	lookupCNAME func(context.Context, string) (string, error)
	delegation  *delegationConfig
}

func env(key, def string) string {
	if s := os.Getenv(key); s != "" {
		return s
	}
	return def
}
func configuration() (Config, error) {
	c := Config{OperatorName: strings.TrimSpace(os.Getenv("FREESSL_OPERATOR_NAME")), DelegationFile: os.Getenv("FREESSL_DELEGATION_FILE"), Origin: env("FREESSL_PUBLIC_ORIGIN", "https://freessl.cloudfn.cn"), Listen: env("FREESSL_LISTEN", "127.0.0.1:8090"), DBPath: env("FREESSL_DB_PATH", "data/freessl.sqlite"), StaticDir: env("FREESSL_STATIC_DIR", "dist"), KeyFile: os.Getenv("FREESSL_KEY_FILE"), Environment: env("FREESSL_ACME_ENV", "staging"), Contact: strings.ToLower(os.Getenv("FREESSL_CONTACT_EMAIL")), SMTPHost: os.Getenv("FREESSL_SMTP_HOST"), SMTPPort: env("FREESSL_SMTP_PORT", "587"), SMTPUser: os.Getenv("FREESSL_SMTP_USER"), SMTPPasswordFile: os.Getenv("FREESSL_SMTP_PASSWORD_FILE"), MailFrom: os.Getenv("FREESSL_MAIL_FROM"), Admins: map[string]bool{}, TrustedProxies: map[string]bool{}, MaxUsers: 100, MaxCertificates: 1000, Workers: 2}
	u, err := url.Parse(c.Origin)
	if err != nil || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || u.Path != "" && u.Path != "/" {
		return c, errors.New("invalid public origin")
	}
	if u.Scheme != "https" && !(u.Scheme == "http" && (u.Hostname() == "localhost" || u.Hostname() == "127.0.0.1")) {
		return c, errors.New("public origin must use HTTPS")
	}
	c.Origin = strings.TrimSuffix(c.Origin, "/")
	if path := os.Getenv("FREESSL_METRICS_TOKEN_FILE"); path != "" {
		st, e := os.Stat(path)
		if e != nil || !st.Mode().IsRegular() || st.Mode().Perm()&0077 != 0 {
			return c, errors.New("metrics token file must be private")
		}
		b, e := os.ReadFile(path)
		if e != nil {
			return c, errors.New("metrics token file could not be read")
		}
		c.MetricsToken = strings.TrimSpace(string(b))
		if len(c.MetricsToken) < 32 || len(c.MetricsToken) > 256 || strings.ContainsAny(c.MetricsToken, " \r\n\t") {
			return c, errors.New("metrics token must contain 32 to 256 non-whitespace characters")
		}
	}
	if c.Environment != "staging" && c.Environment != "production" {
		return c, errors.New("ACME environment must be staging or production")
	}
	if len(c.OperatorName) > 120 || strings.ContainsAny(c.OperatorName, "\r\n") || c.Environment == "production" && c.OperatorName == "" {
		return c, errors.New("a valid operator name is required in production")
	}
	if !validEmail(c.Contact) || !validEmail(c.MailFrom) || c.SMTPHost == "" || c.KeyFile == "" {
		return c, errors.New("contact email, mail sender, SMTP host and master key file are required")
	}
	for _, s := range strings.Split(os.Getenv("FREESSL_ADMIN_EMAILS"), ",") {
		s = strings.ToLower(strings.TrimSpace(s))
		if s != "" {
			if !validEmail(s) {
				return c, errors.New("invalid administrator email")
			}
			c.Admins[s] = true
		}
	}
	if len(c.Admins) == 0 {
		return c, errors.New("at least one administrator email is required")
	}
	for _, s := range strings.Split(os.Getenv("FREESSL_TRUSTED_PROXY_IPS"), ",") {
		s = strings.TrimSpace(s)
		if s != "" {
			ip := net.ParseIP(s)
			if ip == nil {
				return c, errors.New("trusted proxies must be exact IP addresses")
			}
			c.TrustedProxies[ip.String()] = true
		}
	}
	return c, nil
}
func main() {
	if len(os.Args) > 1 && os.Args[1] == "health" {
		client := http.Client{Timeout: 3 * time.Second}
		resp, e := client.Get("http://127.0.0.1:8090/healthz")
		if e != nil {
			os.Exit(1)
		}
		resp.Body.Close()
		if resp.StatusCode != 200 {
			os.Exit(1)
		}
		return
	}
	if len(os.Args) > 1 && os.Args[1] == "keygen" {
		if len(os.Args) != 3 {
			log.Fatal("usage: freessl keygen /private/path/keyring")
		}
		b := make([]byte, 32)
		if _, err := randomRead(b); err != nil {
			log.Fatal(err)
		}
		f, err := os.OpenFile(os.Args[2], os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		if err != nil {
			log.Fatal(err)
		}
		_, err = f.WriteString("v1:" + base64.StdEncoding.EncodeToString(b) + "\n")
		if err != nil {
			log.Fatal(err)
		}
		if err = f.Close(); err != nil {
			log.Fatal(err)
		}
		fmt.Println("Created private keyring.")
		return
	}
	if len(os.Args) > 1 && (os.Args[1] == "backup" || os.Args[1] == "restore" || os.Args[1] == "rewrap") {
		if err := maintenance(os.Args[1:]); err != nil {
			log.Fatal(err)
		}
		return
	}
	c, err := configuration()
	if err != nil {
		log.Fatal(err)
	}
	v, err := loadVault(c.KeyFile)
	if err != nil {
		log.Fatal(err)
	}
	if err = os.MkdirAll(filepath.Dir(c.DBPath), 0700); err != nil {
		log.Fatal(err)
	}
	lock, err := os.OpenFile(c.DBPath+".lock", os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		log.Fatal(err)
	}
	defer lock.Close()
	if err = syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		log.Fatal("another freessl process is using this database")
	}
	db, err := openDB(c.DBPath)
	if err != nil {
		log.Fatal(err)
	}
	defer db.Close()
	var stored string
	err = db.QueryRow("SELECT value FROM settings WHERE key='vault_check'").Scan(&stored)
	if err == sql.ErrNoRows {
		b, e := v.seal("vault-check", []byte("cloudfn-freessl-v1"))
		if e != nil {
			log.Fatal(e)
		}
		_, err = db.Exec("INSERT INTO settings VALUES('vault_check',?)", string(b))
	} else if err == nil {
		b, e := v.open("vault-check", []byte(stored))
		if e != nil || string(b) != "cloudfn-freessl-v1" {
			log.Fatal("master key does not unlock this database")
		}
	}
	if err != nil {
		log.Fatal(err)
	}
	var recordedEnvironment string
	envErr := db.QueryRow("SELECT value FROM settings WHERE key='acme_environment'").Scan(&recordedEnvironment)
	if envErr == sql.ErrNoRows {
		_, envErr = db.Exec("INSERT INTO settings VALUES('acme_environment',?)", c.Environment)
	} else if envErr == nil && recordedEnvironment != c.Environment {
		log.Fatal("use a separate database for staging and production")
	}
	if envErr != nil {
		log.Fatal(envErr)
	}
	m, err := newSMTP(c)
	if err != nil {
		log.Fatal(err)
	}
	a := &App{cfg: c, db: db, vault: v, mailer: m, now: time.Now, running: map[string]context.CancelFunc{}, wake: make(chan struct{}, 1)}
	if err = a.loadDelegation(c.DelegationFile); err != nil {
		log.Fatal(err)
	}
	a.issuer = &ACMEIssuer{app: a}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	var workers sync.WaitGroup
	workers.Add(1)
	go func() { defer workers.Done(); a.background(ctx) }()
	srv := &http.Server{Addr: c.Listen, Handler: a.routes(), ReadHeaderTimeout: 10 * time.Second, ReadTimeout: 20 * time.Second, WriteTimeout: 45 * time.Second, IdleTimeout: 60 * time.Second, MaxHeaderBytes: 16 << 10}
	go func() {
		<-ctx.Done()
		shutdown, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		_ = srv.Shutdown(shutdown)
	}()
	log.Printf("freessl listening on %s (%s)", c.Listen, c.Environment)
	if err = srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		stop()
		log.Print("HTTP server stopped unexpectedly")
	}
	stop()
	workers.Wait()
}
func (a *App) signal() {
	select {
	case a.wake <- struct{}{}:
	default:
	}
}
func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
func apiError(w http.ResponseWriter, status int, code, message string) {
	writeJSON(w, status, map[string]string{"code": code, "message": message})
}
func decode(w http.ResponseWriter, r *http.Request, v any) bool {
	r.Body = http.MaxBytesReader(w, r.Body, 32<<10)
	d := json.NewDecoder(r.Body)
	d.DisallowUnknownFields()
	if err := d.Decode(v); err != nil {
		apiError(w, 400, "invalid_input", "请求格式不正确")
		return false
	}
	var extra any
	if d.Decode(&extra) != io.EOF {
		apiError(w, 400, "invalid_input", "请求只能包含一个 JSON 对象")
		return false
	}
	return true
}
