package main

import (
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"time"

	_ "modernc.org/sqlite"
)

const schema = `
PRAGMA journal_mode=WAL;
PRAGMA foreign_keys=ON;
PRAGMA busy_timeout=10000;
CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY,email TEXT NOT NULL UNIQUE,disabled INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS codes(id TEXT PRIMARY KEY,email TEXT NOT NULL,digest TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,expires_at INTEGER NOT NULL,created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(digest TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id),expires_at INTEGER NOT NULL,verified_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS rate_events(bucket TEXT NOT NULL,at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS rate_events_bucket ON rate_events(bucket,at);
CREATE TABLE IF NOT EXISTS credentials(id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id),name TEXT NOT NULL,provider TEXT NOT NULL,zone TEXT NOT NULL,sealed BLOB NOT NULL,status TEXT NOT NULL DEFAULT 'unchecked',error TEXT NOT NULL DEFAULT '',disabled INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS certificates(id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id),name TEXT NOT NULL,domains TEXT NOT NULL,key_type TEXT NOT NULL,auto_renew INTEGER NOT NULL DEFAULT 1,status TEXT NOT NULL DEFAULT 'pending',latest_version TEXT,error TEXT NOT NULL DEFAULT '',renew_at INTEGER NOT NULL DEFAULT 0,ari_check_at INTEGER NOT NULL DEFAULT 0,retry_after INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS bindings(certificate_id TEXT NOT NULL REFERENCES certificates(id),domain TEXT NOT NULL,credential_id TEXT NOT NULL REFERENCES credentials(id),PRIMARY KEY(certificate_id,domain));
CREATE TABLE IF NOT EXISTS versions(id TEXT PRIMARY KEY,certificate_id TEXT NOT NULL REFERENCES certificates(id),sealed BLOB NOT NULL,not_before INTEGER NOT NULL,not_after INTEGER NOT NULL,serial TEXT NOT NULL,created_at INTEGER NOT NULL,revoked INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id),certificate_id TEXT REFERENCES certificates(id),credential_id TEXT REFERENCES credentials(id),kind TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'queued',stage TEXT NOT NULL DEFAULT '等待处理',error TEXT NOT NULL DEFAULT '',attempts INTEGER NOT NULL DEFAULT 0,next_at INTEGER NOT NULL,lease_until INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL,finished_at INTEGER NOT NULL DEFAULT 0,idempotency_key TEXT,UNIQUE(user_id,idempotency_key));
CREATE UNIQUE INDEX IF NOT EXISTS jobs_one_active_certificate ON jobs(certificate_id) WHERE status IN ('queued','running');
CREATE INDEX IF NOT EXISTS jobs_due ON jobs(status,next_at,kind);
CREATE TABLE IF NOT EXISTS locks(name TEXT PRIMARY KEY,job_id TEXT NOT NULL,expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS dns_journal(id TEXT PRIMARY KEY,job_id TEXT NOT NULL,credential_id TEXT NOT NULL,sealed BLOB NOT NULL,cleaned INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS acme_accounts(environment TEXT PRIMARY KEY,sealed BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS notices(id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id),dedupe TEXT NOT NULL UNIQUE,subject TEXT NOT NULL,body TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'queued',attempts INTEGER NOT NULL DEFAULT 0,next_at INTEGER NOT NULL,created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS audit(id TEXT PRIMARY KEY,user_id TEXT NOT NULL,action TEXT NOT NULL,target TEXT NOT NULL,created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS manual_orders(job_id TEXT PRIMARY KEY REFERENCES jobs(id),sealed BLOB NOT NULL,expires_at INTEGER NOT NULL,confirmed INTEGER NOT NULL DEFAULT 0,completed_version TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS delegations(id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id),domain TEXT NOT NULL,target TEXT NOT NULL UNIQUE,status TEXT NOT NULL DEFAULT 'pending',error TEXT NOT NULL DEFAULT '',disabled INTEGER NOT NULL DEFAULT 0,verified_at INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS delegations_active_domain ON delegations(user_id,domain) WHERE disabled=0;
CREATE TABLE IF NOT EXISTS delegation_bindings(certificate_id TEXT NOT NULL REFERENCES certificates(id),delegation_id TEXT NOT NULL REFERENCES delegations(id),PRIMARY KEY(certificate_id,delegation_id));
INSERT OR IGNORE INTO settings(key,value) VALUES('schema_version','1');
`

func openDB(path string) (*sql.DB, error) {
	if path != ":memory:" {
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			return nil, err
		}
	}
	db, err := sql.Open("sqlite", path)
	if err != nil {
		return nil, err
	}
	// One connection makes read/check/write transactions deterministic on one host.
	db.SetMaxOpenConns(1)
	if _, err = db.Exec(schema); err != nil {
		db.Close()
		return nil, err
	}
	// Additive migration keeps existing API-authorized certificates unchanged.
	var hasMethod int
	if err = db.QueryRow("SELECT count(*) FROM pragma_table_info('certificates') WHERE name='validation_method'").Scan(&hasMethod); err == nil && hasMethod == 0 {
		_, err = db.Exec("ALTER TABLE certificates ADD COLUMN validation_method TEXT NOT NULL DEFAULT 'dns_api'")
	}
	if err == nil {
		var hasDelegation int
		err = db.QueryRow("SELECT count(*) FROM pragma_table_info('jobs') WHERE name='delegation_id'").Scan(&hasDelegation)
		if err == nil && hasDelegation == 0 {
			_, err = db.Exec("ALTER TABLE jobs ADD COLUMN delegation_id TEXT REFERENCES delegations(id)")
		}
	}
	if err == nil {
		_, err = db.Exec(`CREATE UNIQUE INDEX IF NOT EXISTS jobs_one_active_delegation ON jobs(delegation_id) WHERE status IN ('queued','running');
DROP INDEX IF EXISTS jobs_one_active_certificate;
CREATE UNIQUE INDEX jobs_one_active_certificate ON jobs(certificate_id) WHERE status IN ('queued','running','waiting_dns');
UPDATE settings SET value='3' WHERE key='schema_version';`)
	}
	if err != nil {
		db.Close()
		return nil, err
	}
	if path != ":memory:" {
		if err = os.Chmod(path, 0600); err != nil {
			db.Close()
			return nil, err
		}
	}
	return db, nil
}

func id() string {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b)
}
func stamp(t time.Time) int64 { return t.UTC().Unix() }
func jsonText(v any) string {
	b, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	return string(b)
}
func rollback(tx *sql.Tx) { _ = tx.Rollback() }

type User struct {
	ID       string `json:"id"`
	Email    string `json:"email"`
	Admin    bool   `json:"admin"`
	Disabled bool   `json:"disabled"`
}
type Credential struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Provider string `json:"provider"`
	Zone     string `json:"zone"`
	Status   string `json:"status"`
	Error    string `json:"error"`
	Disabled bool   `json:"disabled"`
	UserID   string `json:"-"`
	Sealed   []byte `json:"-"`
}
type Binding struct {
	Domain       string `json:"domain"`
	CredentialID string `json:"credentialId"`
}
type Certificate struct {
	Delegations      []DNSDelegation `json:"delegations"`
	ValidationMethod string          `json:"validationMethod"`
	ID               string          `json:"id"`
	Name             string          `json:"name"`
	Domains          []string        `json:"domains"`
	KeyType          string          `json:"keyType"`
	AutoRenew        bool            `json:"autoRenew"`
	Status           string          `json:"status"`
	LatestVersion    *string         `json:"latestVersion"`
	Error            string          `json:"error"`
	RenewAt          int64           `json:"renewAt"`
	CreatedAt        int64           `json:"createdAt"`
	Bindings         []Binding       `json:"bindings"`
	Versions         []Version       `json:"versions"`
	UserID           string          `json:"-"`
}
type Version struct {
	ID        string `json:"id"`
	NotBefore int64  `json:"notBefore"`
	NotAfter  int64  `json:"notAfter"`
	Serial    string `json:"serial"`
	Revoked   bool   `json:"revoked"`
	CreatedAt int64  `json:"createdAt"`
}
type Job struct {
	ID            string         `json:"id"`
	UserID        string         `json:"-"`
	CertificateID sql.NullString `json:"-"`
	CredentialID  sql.NullString `json:"-"`
	DelegationID  sql.NullString `json:"-"`
	Kind          string         `json:"kind"`
	Status        string         `json:"status"`
	Stage         string         `json:"stage"`
	Error         string         `json:"error"`
	Attempts      int            `json:"attempts"`
	NextAt        int64          `json:"nextAt"`
	CreatedAt     int64          `json:"createdAt"`
}

func (a *App) audit(user, action, target string) {
	_, _ = a.db.Exec("INSERT INTO audit VALUES(?,?,?,?,?)", id(), user, action, target, stamp(a.now()))
}
func (a *App) credential(owner, key string) (Credential, error) {
	var c Credential
	err := a.db.QueryRow("SELECT id,user_id,name,provider,zone,sealed,status,error,disabled FROM credentials WHERE id=? AND user_id=?", key, owner).Scan(&c.ID, &c.UserID, &c.Name, &c.Provider, &c.Zone, &c.Sealed, &c.Status, &c.Error, &c.Disabled)
	return c, err
}
func (a *App) certificate(owner, key string) (Certificate, error) {
	var c Certificate
	var domains string
	err := a.db.QueryRow("SELECT id,user_id,name,domains,key_type,auto_renew,status,latest_version,error,renew_at,created_at,validation_method FROM certificates WHERE id=? AND user_id=?", key, owner).Scan(&c.ID, &c.UserID, &c.Name, &domains, &c.KeyType, &c.AutoRenew, &c.Status, &c.LatestVersion, &c.Error, &c.RenewAt, &c.CreatedAt, &c.ValidationMethod)
	if err != nil {
		return c, err
	}
	if err = json.Unmarshal([]byte(domains), &c.Domains); err != nil {
		return c, err
	}
	c.Delegations, err = a.certificateDelegations(owner, key)
	if err != nil {
		return c, err
	}
	c.Bindings = []Binding{}
	c.Versions = []Version{}
	rows, err := a.db.Query("SELECT domain,credential_id FROM bindings WHERE certificate_id=? ORDER BY domain", key)
	if err != nil {
		return c, err
	}
	for rows.Next() {
		var b Binding
		if err = rows.Scan(&b.Domain, &b.CredentialID); err != nil {
			rows.Close()
			return c, err
		}
		c.Bindings = append(c.Bindings, b)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return c, err
	}
	rows, err = a.db.Query("SELECT id,not_before,not_after,serial,revoked,created_at FROM versions WHERE certificate_id=? ORDER BY created_at DESC,id DESC", key)
	if err != nil {
		return c, err
	}
	defer rows.Close()
	for rows.Next() {
		var v Version
		if err = rows.Scan(&v.ID, &v.NotBefore, &v.NotAfter, &v.Serial, &v.Revoked, &v.CreatedAt); err != nil {
			return c, err
		}
		c.Versions = append(c.Versions, v)
	}
	return c, rows.Err()
}
