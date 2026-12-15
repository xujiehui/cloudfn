package main

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"os"
	"strings"
)

// Key IDs permit offline rotation without storing the wrapping keys in SQLite.
type Vault struct {
	Current string
	Keys    map[string][]byte
}

func loadVault(path string) (*Vault, error) {
	st, err := os.Stat(path)
	if err != nil {
		return nil, err
	}
	if !st.Mode().IsRegular() || st.Mode().Perm()&0077 != 0 {
		return nil, errors.New("master key file must be a regular private (0600) file")
	}
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	v := &Vault{Keys: map[string][]byte{}}
	for _, line := range strings.Split(strings.TrimSpace(string(b)), "\n") {
		p := strings.SplitN(strings.TrimSpace(line), ":", 2)
		if len(p) != 2 || p[0] == "" || strings.Contains(p[0], ".") {
			return nil, errors.New("invalid key file; expected key-id:base64-key")
		}
		key, e := base64.StdEncoding.DecodeString(p[1])
		if e != nil || len(key) != 32 {
			return nil, errors.New("master keys must contain 32 random bytes")
		}
		if _, ok := v.Keys[p[0]]; ok {
			return nil, errors.New("duplicate key ID")
		}
		v.Keys[p[0]] = key
		if v.Current == "" {
			v.Current = p[0]
		}
	}
	if v.Current == "" {
		return nil, errors.New("empty key file")
	}
	return v, nil
}
func (v *Vault) seal(context string, plaintext []byte) ([]byte, error) {
	block, err := aes.NewCipher(v.Keys[v.Current])
	if err != nil {
		return nil, err
	}
	g, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	nonce := make([]byte, g.NonceSize())
	if _, err = rand.Read(nonce); err != nil {
		return nil, err
	}
	sealed := g.Seal(nonce, nonce, plaintext, []byte(context))
	return []byte(v.Current + "." + base64.RawStdEncoding.EncodeToString(sealed)), nil
}
func (v *Vault) open(context string, sealed []byte) ([]byte, error) {
	p := strings.SplitN(string(sealed), ".", 2)
	if len(p) != 2 {
		return nil, errors.New("invalid sealed data")
	}
	key, ok := v.Keys[p[0]]
	if !ok {
		return nil, errors.New("unknown wrapping key")
	}
	raw, err := base64.RawStdEncoding.DecodeString(p[1])
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	g, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	if len(raw) < g.NonceSize() {
		return nil, errors.New("truncated sealed data")
	}
	return g.Open(nil, raw[:g.NonceSize()], raw[g.NonceSize():], []byte(context))
}
func (v *Vault) digest(purpose, value string) string {
	m := hmac.New(sha256.New, v.Keys[v.Current])
	m.Write([]byte(purpose + "\x00" + value))
	return hex.EncodeToString(m.Sum(nil))
}
