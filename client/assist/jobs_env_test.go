package main

import "testing"

// The Studio address a job gets has no credentials, query or fragment, and no trailing slash; what is not an
// address gives "".
func TestStudioOrigin(t *testing.T) {
	for in, want := range map[string]string{
		"https://zion.rsi.am":                      "https://zion.rsi.am",
		"https://zion.rsi.am/":                     "https://zion.rsi.am",
		"http://127.0.0.1:9800":                    "http://127.0.0.1:9800",
		"https://user:secret@node.example/studio/": "https://node.example/studio",
		"https://user@node.example":                "https://node.example",
		" https://node.example/a?token=abc#frag ":  "https://node.example/a",
		"":               "",
		"not an address": "",
		"//node.example": "",
	} {
		if got := studioOrigin(in); got != want {
			t.Fatalf("studioOrigin(%q) = %q, want %q", in, got, want)
		}
	}
}
