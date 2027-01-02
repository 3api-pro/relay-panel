package main

import (
	"net/http"
	"net/http/httptest"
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
