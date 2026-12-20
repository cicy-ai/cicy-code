package main

import (
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestSTTLiveUpstreamURL(t *testing.T) {
	for in, want := range map[string]string{
		"https://api.openai.com/v1":  "wss://api.openai.com/v1/realtime?intent=transcription",
		"https://api.openai.com/v1/": "wss://api.openai.com/v1/realtime?intent=transcription",
		"https://api.openai.com":     "wss://api.openai.com/v1/realtime?intent=transcription",
		"http://127.0.0.1:9/v1":      "ws://127.0.0.1:9/v1/realtime?intent=transcription",
	} {
		if got, err := sttLiveUpstreamURL(in); err != nil || got != want {
			t.Errorf("sttLiveUpstreamURL(%q) = %q, %v; want %q", in, got, err, want)
		}
	}
}

// The relay against a scripted upstream: session is configured, audio is
// forwarded as base64 PCM, deltas come back as they happen, "stop" commits
// and yields the final text.
func TestSTTLiveRelay(t *testing.T) {
	type seen struct {
		auth    string
		session map[string]any
		audio   []byte
		commit  bool
	}
	got := make(chan seen, 1)
	up := websocket.Upgrader{}
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/realtime" || r.URL.Query().Get("intent") != "transcription" {
			t.Errorf("upstream path %s?%s", r.URL.Path, r.URL.RawQuery)
		}
		c, err := up.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer c.Close()
		s := seen{auth: r.Header.Get("Authorization")}
		for {
			var ev map[string]any
			if err := c.ReadJSON(&ev); err != nil {
				return
			}
			switch ev["type"] {
			case "session.update":
				s.session, _ = ev["session"].(map[string]any)
				c.WriteJSON(map[string]any{"type": "session.updated"})
			case "input_audio_buffer.append":
				b, _ := base64.StdEncoding.DecodeString(ev["audio"].(string))
				s.audio = append(s.audio, b...)
				c.WriteJSON(map[string]any{"type": "conversation.item.input_audio_transcription.delta", "delta": "你"})
			case "input_audio_buffer.commit":
				s.commit = true
				c.WriteJSON(map[string]any{"type": "conversation.item.input_audio_transcription.completed", "transcript": " 你好 "})
				got <- s
			}
		}
	}))
	defer upstream.Close()

	provider := &providerConfig{Key: "p", URL: upstream.URL + "/v1", APIKey: "sk-test"}
	relay := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := up.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer c.Close()
		sttLiveRelay(c, provider, sttLiveOptions{Language: "zh", Prompt: "CiCy"})
	}))
	defer relay.Close()

	c, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(relay.URL, "http"), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	_ = c.SetReadDeadline(time.Now().Add(5 * time.Second))
	next := func() map[string]any {
		var m map[string]any
		if err := c.ReadJSON(&m); err != nil {
			t.Fatalf("read: %v", err)
		}
		return m
	}
	if m := next(); m["type"] != "ready" {
		t.Fatalf("want ready, got %v", m)
	}
	c.WriteMessage(websocket.BinaryMessage, []byte{1, 2, 3, 4, 5}) // odd length: last byte dropped
	if m := next(); m["type"] != "delta" || m["text"] != "你" {
		t.Fatalf("want delta, got %v", m)
	}
	c.WriteJSON(map[string]string{"type": "stop"})
	if m := next(); m["type"] != "final" || m["text"] != "你好" {
		t.Fatalf("want trimmed final, got %v", m)
	}

	s := <-got
	if s.auth != "Bearer sk-test" || !s.commit {
		t.Errorf("auth=%q commit=%v", s.auth, s.commit)
	}
	if string(s.audio) != string([]byte{1, 2, 3, 4}) {
		t.Errorf("audio forwarded as %v", s.audio)
	}
	js, _ := json.Marshal(s.session)
	for _, want := range []string{`"type":"transcription"`, `"model":"gpt-live-transcribe"`, `"languages":["zh"]`, `"prompt":"CiCy"`, `"rate":24000`, `"turn_detection":null`} {
		if !strings.Contains(string(js), want) {
			t.Errorf("session.update missing %s: %s", want, js)
		}
	}
}

// "stop" with nothing recorded must not commit an empty buffer upstream.
func TestSTTLiveRelayStopWithoutAudio(t *testing.T) {
	up := websocket.Upgrader{}
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := up.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer c.Close()
		for {
			var ev map[string]any
			if err := c.ReadJSON(&ev); err != nil {
				return
			}
			if ev["type"] == "input_audio_buffer.commit" {
				t.Error("empty buffer was committed")
			}
		}
	}))
	defer upstream.Close()
	relay := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := up.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer c.Close()
		sttLiveRelay(c, &providerConfig{Key: "p", URL: upstream.URL, APIKey: "k"}, sttLiveOptions{})
	}))
	defer relay.Close()
	c, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(relay.URL, "http"), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	_ = c.SetReadDeadline(time.Now().Add(5 * time.Second))
	c.WriteJSON(map[string]string{"type": "stop"})
	var m map[string]any
	if err := c.ReadJSON(&m); err != nil || m["type"] != "final" || m["text"] != "" {
		t.Fatalf("want empty final, got %v %v", m, err)
	}
}
