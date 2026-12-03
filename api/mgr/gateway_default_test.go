package main

import "testing"

func TestDefaultUseCustomGateway(t *testing.T) {
	for typ, want := range map[string]bool{
		"claude": false, "codex": false,
		"gemini": true, "opencode": true, "cursor": true, "copilot": true, "cicy-claude": true,
	} {
		if got := defaultUseCustomGateway(typ); got != want {
			t.Errorf("defaultUseCustomGateway(%q) = %v, want %v", typ, got, want)
		}
	}
}
