package main

// Live transcription: the client streams microphone audio over a WebSocket
// and gets the words back while the user is still speaking.
//
//	client ──ws──▶ /api/stt/live ──ws (egressProxy)──▶ provider realtime API
//
// The relay exists for two reasons: the provider key never leaves this host,
// and neither a browser nor this host may be able to reach the provider
// directly (region blocks) — the provider's egressProxy is honoured here just
// as it is for /api/stt.
//
// Client protocol (deliberately tiny, provider-agnostic):
//
//	→ binary frame      PCM16 little-endian, mono, 24 kHz
//	→ {"type":"stop"}   end of speech: finish the transcript, then close
//	→ {"type":"cancel"} throw the recording away
//	← {"type":"ready"}
//	← {"type":"delta","text":"…"}   newly recognised text, append it
//	← {"type":"final","text":"…"}   the whole utterance; the socket then closes
//	← {"type":"error","message":"…"}

import (
	"encoding/base64"
	"encoding/json"
	"log"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

const (
	sttLiveDefaultModel = "gpt-live-transcribe"
	sttLiveMaxDuration  = 5 * time.Minute
	sttLiveFinalWait    = 20 * time.Second
)

type sttLiveOptions struct {
	Model    string
	Language string
	Prompt   string
}

func handleSTTLive(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	if t := q.Get("token"); t == "" || !verifyToken(t) {
		httpErr(w, 401, "unauthorized")
		return
	}
	provider, ok := pickOpenAISTTProvider(strings.TrimSpace(loadSTTDefaultKey()))
	if !ok {
		httpErr(w, 500, "no openai-compatible provider configured for stt")
		return
	}
	opts := sttLiveOptions{
		Model:    strings.TrimSpace(q.Get("model")),
		Language: strings.TrimSpace(q.Get("language")),
		Prompt:   sttWhisperPrompt(loadSTTAgentContext(strings.TrimSpace(q.Get("agent_id")))),
	}
	conn, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer conn.Close()
	sttLiveRelay(conn, provider, opts)
}

// sttLiveUpstreamURL turns a provider base URL (https://api.openai.com/v1)
// into its realtime transcription socket.
func sttLiveUpstreamURL(base string) (string, error) {
	u, err := url.Parse(strings.TrimRight(base, "/"))
	if err != nil {
		return "", err
	}
	if u.Scheme == "http" {
		u.Scheme = "ws"
	} else {
		u.Scheme = "wss"
	}
	if !strings.HasSuffix(u.Path, "/v1") {
		u.Path += "/v1"
	}
	u.Path += "/realtime"
	u.RawQuery = "intent=transcription"
	return u.String(), nil
}

func sttLiveDialer(provider *providerConfig) *websocket.Dialer {
	d := &websocket.Dialer{HandshakeTimeout: 15 * time.Second}
	if ep := strings.TrimSpace(provider.EgressProxy); ep != "" {
		if pu, err := url.Parse(ep); err == nil && pu.Host != "" {
			d.Proxy = http.ProxyURL(pu)
		} else {
			log.Printf("[stt-live] bad egressProxy for provider %s: %v", provider.Key, err)
		}
	}
	return d
}

func sttLiveSessionUpdate(opts sttLiveOptions) map[string]any {
	model := opts.Model
	if model == "" {
		model = sttLiveDefaultModel
	}
	tr := map[string]any{"model": model}
	if opts.Language != "" {
		tr["languages"] = []string{opts.Language}
	}
	if opts.Prompt != "" {
		tr["prompt"] = opts.Prompt
	}
	return map[string]any{
		"type": "session.update",
		"session": map[string]any{
			"type": "transcription",
			"audio": map[string]any{
				"input": map[string]any{
					"format":         map[string]any{"type": "audio/pcm", "rate": 24000},
					"transcription":  tr,
					"turn_detection": nil,
				},
			},
		},
	}
}

func sttLiveRelay(client *websocket.Conn, provider *providerConfig, opts sttLiveOptions) {
	var clientMu sync.Mutex
	send := func(v map[string]any) {
		clientMu.Lock()
		defer clientMu.Unlock()
		_ = client.SetWriteDeadline(time.Now().Add(10 * time.Second))
		_ = client.WriteJSON(v)
	}
	fail := func(msg string) { send(map[string]any{"type": "error", "message": msg}) }

	upURL, err := sttLiveUpstreamURL(provider.URL)
	if err != nil {
		fail("bad provider url")
		return
	}
	hdr := http.Header{}
	hdr.Set("Authorization", "Bearer "+provider.APIKey)
	up, resp, err := sttLiveDialer(provider).Dial(upURL, hdr)
	if err != nil {
		status := 0
		if resp != nil {
			status = resp.StatusCode
		}
		log.Printf("[stt-live] dial upstream failed (status %d): %v", status, err)
		fail("upstream unavailable")
		return
	}
	defer up.Close()

	var upMu sync.Mutex
	upSend := func(v map[string]any) error {
		upMu.Lock()
		defer upMu.Unlock()
		_ = up.SetWriteDeadline(time.Now().Add(10 * time.Second))
		return up.WriteJSON(v)
	}
	if err := upSend(sttLiveSessionUpdate(opts)); err != nil {
		fail("upstream unavailable")
		return
	}

	// Upstream → client. `final` carries the finished utterance; `gone` closes
	// when the upstream socket ends for any reason.
	final := make(chan string, 1)
	gone := make(chan struct{})
	go func() {
		defer close(gone)
		var heard strings.Builder
		for {
			_, raw, err := up.ReadMessage()
			if err != nil {
				return
			}
			var ev struct {
				Type       string `json:"type"`
				Delta      string `json:"delta"`
				Transcript string `json:"transcript"`
				Error      struct {
					Message string `json:"message"`
				} `json:"error"`
			}
			if json.Unmarshal(raw, &ev) != nil {
				continue
			}
			switch ev.Type {
			case "session.updated":
				send(map[string]any{"type": "ready"})
			case "conversation.item.input_audio_transcription.delta":
				if ev.Delta != "" {
					heard.WriteString(ev.Delta)
					send(map[string]any{"type": "delta", "text": ev.Delta})
				}
			case "conversation.item.input_audio_transcription.completed":
				text := ev.Transcript
				if strings.TrimSpace(text) == "" {
					text = heard.String()
				}
				select {
				case final <- text:
				default:
				}
			case "conversation.item.input_audio_transcription.failed", "error":
				log.Printf("[stt-live] upstream %s: %s", ev.Type, ev.Error.Message)
				msg := ev.Error.Message
				if msg == "" {
					msg = "transcription failed"
				}
				fail(msg)
			}
		}
	}()

	deadline := time.Now().Add(sttLiveMaxDuration)
	_ = client.SetReadDeadline(deadline)
	sentAudio := false
	for {
		mt, data, err := client.ReadMessage()
		if err != nil {
			return // client went away: drop the recording
		}
		if mt == websocket.BinaryMessage {
			if len(data) == 0 {
				continue
			}
			if len(data)%2 == 1 {
				data = data[:len(data)-1] // whole 16-bit samples only
			}
			if err := upSend(map[string]any{"type": "input_audio_buffer.append", "audio": base64.StdEncoding.EncodeToString(data)}); err != nil {
				fail("upstream unavailable")
				return
			}
			sentAudio = true
			continue
		}
		var msg struct {
			Type string `json:"type"`
		}
		_ = json.Unmarshal(data, &msg)
		switch msg.Type {
		case "cancel":
			return
		case "stop":
			if !sentAudio {
				send(map[string]any{"type": "final", "text": ""})
				return
			}
			if err := upSend(map[string]any{"type": "input_audio_buffer.commit"}); err != nil {
				fail("upstream unavailable")
				return
			}
			select {
			case text := <-final:
				send(map[string]any{"type": "final", "text": strings.TrimSpace(text)})
			case <-gone:
				fail("upstream closed before the transcript was complete")
			case <-time.After(sttLiveFinalWait):
				fail("timed out waiting for the transcript")
			}
			return
		}
	}
}
