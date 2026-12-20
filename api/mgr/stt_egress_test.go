package main

import (
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
)

// A provider's egressProxy must carry its STT traffic; without one the call
// goes direct.
func TestSTTHTTPClientHonoursEgressProxy(t *testing.T) {
	var viaProxy int32
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&viaProxy, 1)
		if r.URL.Host != "stt.invalid" {
			t.Errorf("proxy saw host %q, want the upstream", r.URL.Host)
		}
		w.WriteHeader(204)
	}))
	defer proxy.Close()

	resp, err := sttHTTPClient(&providerConfig{Key: "p", EgressProxy: proxy.URL}).Get("http://stt.invalid/v1/audio/transcriptions")
	if err != nil {
		t.Fatalf("request through egress proxy: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != 204 || atomic.LoadInt32(&viaProxy) != 1 {
		t.Fatalf("status=%d viaProxy=%d, want 204 and 1", resp.StatusCode, viaProxy)
	}

	if tr := sttHTTPClient(&providerConfig{Key: "p"}).Transport; tr != nil {
		t.Fatalf("no egressProxy must leave the default transport, got %T", tr)
	}
	if tr := sttHTTPClient(&providerConfig{Key: "p", EgressProxy: "::bad"}).Transport; tr != nil {
		t.Fatalf("an unparsable egressProxy must fall back to direct, got %T", tr)
	}
}
