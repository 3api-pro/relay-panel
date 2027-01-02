package main

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/http"
	"strings"
)

// Call once at ingress, before cloning requests for internal attempts.
// Never reuse trace IDs or payload hashes as an instruction to charge once.
func requestIdentity(site string, r *http.Request) (id, issued string, err error) {
	values := r.Header.Values("Idempotency-Key")
	if len(values) > 1 {
		return "", "", errors.New("multiple idempotency keys")
	}
	key := r.Header.Get("Idempotency-Key")
	if len(values) == 1 && (len(key) == 0 || len(key) > 256 || strings.ContainsAny(key, ",\r\n\x00")) {
		return "", "", errors.New("invalid idempotency key")
	}
	var principal string
	for _, name := range []string{"Authorization", "X-Api-Key", "X-Goog-Api-Key"} {
		if len(r.Header.Values(name)) > 1 {
			return "", "", errors.New("ambiguous credentials")
		}
		if v := r.Header.Get(name); v != "" {
			if principal != "" {
				return "", "", errors.New("ambiguous credentials")
			}
			principal = v
			if name == "Authorization" && len(v) > 7 && strings.EqualFold(v[:7], "Bearer ") {
				principal = strings.TrimSpace(v[7:])
			}
		}
	}
	if principal == "" {
		principal = strings.Join(r.Header.Values("Cookie"), "; ")
	}
	// Anonymous requests cannot be safely associated across connections.
	if key == "" || principal == "" {
		var b [24]byte
		if _, err = rand.Read(b[:]); err != nil {
			return "", "", err
		}
		key = hex.EncodeToString(b[:])
		if principal != "" {
			issued = key
			r.Header.Set("Idempotency-Key", key)
		}
	}
	h := sha256.Sum256([]byte(site + "\x00" + principal + "\x00" + key))
	return hex.EncodeToString(h[:]), issued, nil
}
