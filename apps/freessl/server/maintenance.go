package main

import (
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
)

type backupManifest struct {
	Schema int      `json:"schema"`
	SHA256 string   `json:"sha256"`
	KeyIDs []string `json:"keyIds"`
}

func privateWrite(path string, b []byte) error {
	f, e := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if e != nil {
		return e
	}
	defer f.Close()
	if _, e = f.Write(b); e != nil {
		return e
	}
	return f.Sync()
}
func maintenance(args []string) error {
	if len(args) < 3 {
		return errors.New("usage: freessl backup DB DEST_DIR | restore BACKUP_DIR NEW_DB KEY_FILE | rewrap DB KEY_FILE (stop service first)")
	}
	operation, dbPath := args[0], args[1]
	if operation == "restore" {
		if len(args) != 4 {
			return errors.New("restore requires backup directory, new DB path and key file")
		}
		dbPath = args[2]
	}
	if e := os.MkdirAll(filepath.Dir(dbPath), 0700); e != nil {
		return e
	}
	f, e := os.OpenFile(dbPath+".lock", os.O_CREATE|os.O_RDWR, 0600)
	if e != nil {
		return e
	}
	defer f.Close()
	if e = syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); e != nil {
		return errors.New("stop freessl before maintenance")
	}
	if operation == "restore" {
		b, e := os.ReadFile(filepath.Join(args[1], "manifest.json"))
		if e != nil {
			return e
		}
		var manifest backupManifest
		if json.Unmarshal(b, &manifest) != nil || manifest.Schema != 1 {
			return errors.New("invalid backup manifest")
		}
		b, e = os.ReadFile(filepath.Join(args[1], "freessl.sqlite"))
		if e != nil {
			return e
		}
		digest := sha256.Sum256(b)
		if hex.EncodeToString(digest[:]) != manifest.SHA256 {
			return errors.New("backup checksum mismatch")
		}
		v, e := loadVault(args[3])
		if e != nil {
			return e
		}
		for _, key := range manifest.KeyIDs {
			if _, ok := v.Keys[key]; !ok {
				return errors.New("backup requires unavailable wrapping key")
			}
		}
		temporary := dbPath + ".restore-" + id()
		defer os.Remove(temporary)
		if e = privateWrite(temporary, b); e != nil {
			return e
		}
		db, e := openDB(temporary)
		if e != nil {
			return e
		}
		defer db.Close()
		if e = verifyVault(db, v); e != nil {
			return e
		}
		if e = db.Close(); e != nil {
			return e
		}
		// Link is atomic and refuses an existing destination, unlike Rename.
		if e = os.Link(temporary, dbPath); e != nil {
			return e
		}
		fmt.Println("Restored and verified encrypted records; renewals remain queued.")
		return nil
	}
	if _, e = os.Stat(dbPath); e != nil {
		return e
	}
	db, e := openDB(dbPath)
	if e != nil {
		return e
	}
	defer db.Close()
	if operation == "backup" {
		if e = os.Mkdir(args[2], 0700); e != nil {
			return e
		}
		target := filepath.Join(args[2], "freessl.sqlite")
		if _, e = db.Exec("VACUUM INTO ?", target); e != nil {
			return e
		}
		if e = os.Chmod(target, 0600); e != nil {
			return e
		}
		b, e := os.ReadFile(target)
		if e != nil {
			return e
		}
		digest := sha256.Sum256(b)
		manifest := backupManifest{Schema: 1, SHA256: hex.EncodeToString(digest[:]), KeyIDs: []string{}}
		rows, e := db.Query("SELECT substr(sealed,1,instr(sealed,'.')-1) FROM credentials UNION SELECT substr(sealed,1,instr(sealed,'.')-1) FROM versions UNION SELECT substr(sealed,1,instr(sealed,'.')-1) FROM acme_accounts UNION SELECT substr(sealed,1,instr(sealed,'.')-1) FROM dns_journal UNION SELECT substr(sealed,1,instr(sealed,'.')-1) FROM manual_orders UNION SELECT substr(value,1,instr(value,'.')-1) FROM settings WHERE key='vault_check'")
		if e != nil {
			return e
		}
		for rows.Next() {
			var key string
			_ = rows.Scan(&key)
			manifest.KeyIDs = append(manifest.KeyIDs, key)
		}
		rows.Close()
		if e = privateWrite(filepath.Join(args[2], "manifest.json"), []byte(jsonText(manifest)+"\n")); e != nil {
			return e
		}
		fmt.Println("Created private database backup. Back up the keyring separately.")
		return nil
	}
	if operation != "rewrap" {
		return errors.New("unknown maintenance operation")
	}
	v, e := loadVault(args[2])
	if e != nil {
		return e
	}
	if e = rewrap(db, v); e != nil {
		return e
	}
	fmt.Println("Rewrapped encrypted records. Existing sessions and login codes should be reverified.")
	return nil
}

type sealedRecord struct {
	table, key, owner, context string
	data                       []byte
}

func encryptedRecords(db *sql.DB) ([]sealedRecord, error) {
	out := []sealedRecord{}
	for _, spec := range []struct{ table, query string }{
		{"credentials", "SELECT id,user_id,sealed FROM credentials"},
		{"versions", "SELECT v.id,c.user_id,v.sealed FROM versions v JOIN certificates c ON c.id=v.certificate_id"},
		{"acme_accounts", "SELECT environment,'',sealed FROM acme_accounts"},
		{"dns_journal", "SELECT id,'',sealed FROM dns_journal"},
		{"manual_orders", "SELECT job_id,'',sealed FROM manual_orders"},
		{"settings", "SELECT key,'',value FROM settings WHERE key='vault_check'"},
	} {
		rows, e := db.Query(spec.query)
		if e != nil {
			return nil, e
		}
		for rows.Next() {
			r := sealedRecord{table: spec.table}
			if e = rows.Scan(&r.key, &r.owner, &r.data); e != nil {
				rows.Close()
				return nil, e
			}
			switch spec.table {
			case "credentials":
				r.context = "credential:" + r.owner + ":" + r.key
			case "versions":
				r.context = "version:" + r.owner + ":" + r.key
			case "acme_accounts":
				r.context = "acme:" + r.key
			case "dns_journal":
				r.context = "dns-journal:" + r.key
			case "manual_orders":
				r.context = "manual-order:" + r.key
			case "settings":
				r.context = "vault-check"
			}
			out = append(out, r)
		}
		e = rows.Err()
		rows.Close()
		if e != nil {
			return nil, e
		}
	}
	return out, nil
}
func verifyVault(db *sql.DB, v *Vault) error {
	records, e := encryptedRecords(db)
	if e != nil {
		return e
	}
	for _, r := range records {
		if _, e = v.open(r.context, r.data); e != nil {
			return errors.New("keyring does not unlock all encrypted records")
		}
	}
	return nil
}
func rewrap(db *sql.DB, v *Vault) error {
	records, e := encryptedRecords(db)
	if e != nil {
		return e
	}
	tx, e := db.Begin()
	if e != nil {
		return e
	}
	defer rollback(tx)
	for _, r := range records {
		b, e := v.open(r.context, r.data)
		if e != nil {
			return e
		}
		b, e = v.seal(r.context, b)
		if e != nil {
			return e
		}
		column := "id"
		value := "sealed"
		if r.table == "acme_accounts" {
			column = "environment"
		}
		if r.table == "manual_orders" {
			column = "job_id"
		}
		if r.table == "settings" {
			column = "key"
			value = "value"
		}
		if _, e = tx.Exec("UPDATE "+r.table+" SET "+value+"=? WHERE "+column+"=?", b, r.key); e != nil {
			return e
		}
	}
	if _, e = tx.Exec("DELETE FROM sessions"); e != nil {
		return e
	}
	if _, e = tx.Exec("DELETE FROM codes"); e != nil {
		return e
	}
	return tx.Commit()
}
