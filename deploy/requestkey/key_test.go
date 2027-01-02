package main

import (
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
)

func TestRequestIdentity(t *testing.T) {
	makeReq := func() *http.Request {
		r := httptest.NewRequest("POST", "/v1/messages", nil)
		r.Header.Set("Authorization", "Bearer test-only")
		r.Header.Set("X-Request-ID", "same-trace")
		return r
	}
	r := makeReq()
	a, k, e := requestIdentity("a", r)
	if e != nil || len(k) != 48 || len(a) != 64 {
		t.Fatal("issuance")
	}
	clone := r.Clone(r.Context())
	b, issued, e := requestIdentity("a", clone)
	if e != nil || issued != "" || a != b {
		t.Fatal("internal retry")
	}
	other := makeReq()
	if id, _, _ := requestIdentity("a", other); id == a {
		t.Fatal("separate operation collapsed")
	}
	other.Header.Set("Idempotency-Key", k)
	other.Header.Del("Authorization")
	other.Header.Set("X-Api-Key", "test-only")
	if id, _, _ := requestIdentity("a", other); id != a {
		t.Fatal("credential transport")
	}
	if id, _, _ := requestIdentity("b", other); id == a {
		t.Fatal("site")
	}
	other.Header.Set("X-Api-Key", "different")
	if id, _, _ := requestIdentity("a", other); id == a {
		t.Fatal("user")
	}
	other.Header.Add("Idempotency-Key", k)
	if _, _, e := requestIdentity("a", other); e == nil {
		t.Fatal("duplicate key")
	}
}

func TestLostResponse(t *testing.T) {
	// Disconnect after recording the operation, before any response is sent.
	var claims sync.Map
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id, _, err := requestIdentity("a", r)
		if err != nil {
			w.WriteHeader(400)
			return
		}
		if _, exists := claims.LoadOrStore(id, true); exists {
			w.WriteHeader(409)
			return
		}
		calls.Add(1)
		conn, _, err := w.(http.Hijacker).Hijack()
		if err != nil {
			t.Error(err)
			return
		}
		conn.Close()
	}))
	defer server.Close()
	send := func(standard, legacy string) int {
		r, err := http.NewRequest("POST", server.URL, strings.NewReader("same payload"))
		if err != nil {
			t.Fatal(err)
		}
		r.Header.Set("Authorization", "Bearer synthetic")
		r.Close = true
		if standard != "" {
			r.Header.Set("Idempotency-Key", standard)
		}
		if legacy != "" {
			r.Header.Set("X-Idempotency-Key", legacy)
		}
		res, err := server.Client().Do(r)
		if err != nil {
			if !errors.Is(err, io.EOF) {
				t.Fatal(err)
			}
			return 0
		}
		defer res.Body.Close()
		return res.StatusCode
	}
	if send("", "op-one") != 0 || send("", "op-one") != 409 ||
		send("op-one", "") != 409 || send("op-one", "op-two") != 400 ||
		send("", "op-two") != 0 || calls.Load() != 2 {
		t.Fatal("incorrect disconnect replay handling")
	}
}
