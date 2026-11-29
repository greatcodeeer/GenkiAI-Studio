package main

import (
	"bytes"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

// Machine identity (reconnect approval, 2026-10-13): the vectors are the contract with client/server — the same
// bytes must give the same pub, fingerprint and signature on both sides.

// shortChallengeWait: a fake Studio that sends no challenge (one from before 2026-10-13) gets the hello this soon.
func shortChallengeWait(t *testing.T) {
	t.Helper()
	old := challengeWait
	challengeWait = 100 * time.Millisecond
	t.Cleanup(func() { challengeWait = old })
}

func TestFingerprintVector(t *testing.T) {
	pub := make([]byte, 32)
	for i := range pub {
		pub[i] = byte(i + 1)
	}
	if got := base64.RawURLEncoding.EncodeToString(pub); got != "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA" {
		t.Fatalf("pub %q", got)
	}
	if got := fingerprint(pub); got != "VYQW-YLXV-ER5D-PAWB" {
		t.Fatalf("fingerprint %q", got)
	}
}

func TestHelloSignatureVector(t *testing.T) {
	id := newIdentity(ed25519.NewKeyFromSeed(bytes.Repeat([]byte{7}, 32)), "b0b0")
	if id.Pub != "6kpsY-KcUgq-9VB7Ey7F-ZVHdq6-vnuSQh7qaRRG0iw" {
		t.Fatalf("pub %q", id.Pub)
	}
	if got := id.sign("h0123456789abcdef", "nonce123"); got != "6WU-Vm0D4obtbuw2_BjqPYbUg0d6-IDp8-YwxyQO1YyUvFg57dJ-2dBBmDw7e5i0JHcz7EY44F0Wr-uld8ZJBA" {
		t.Fatalf("sig %q", got)
	}
}

func TestWireBoot(t *testing.T) {
	if got := wireBoot("6d1f3a9e-4c2b-4e8a-9f1d-2b7c5e0a8d31"); got != "72fad3b2791e04cc0b05f99e332e12de" {
		t.Fatalf("wireBoot %q", got)
	}
	t.Setenv("GENKIAI_ASSIST_BOOT_ID", "boot-a")
	a, err := currentBoot()
	if err != nil || a != wireBoot("boot-a") {
		t.Fatalf("override: %q %v", a, err)
	}
	t.Setenv("GENKIAI_ASSIST_BOOT_ID", "")
	b1, err1 := currentBoot()
	b2, err2 := currentBoot()
	if err1 != nil || err2 != nil || b1 != b2 || len(b1) != 32 || b1 == a {
		t.Fatalf("this boot: %q %q %v %v", b1, b2, err1, err2)
	}
}

func TestTokenHostID(t *testing.T) {
	st := &HostState{HostID: "saved", Token: "ra1.0123456789abcdef." + strings.Repeat("A", 43)}
	if got := tokenHostID(st); got != "0123456789abcdef" {
		t.Fatalf("from the token: %q", got)
	}
	st.Token = "tok"
	if got := tokenHostID(st); got != "saved" {
		t.Fatalf("fallback: %q", got)
	}
}

// One key per machine user: made on first need (0600, JSON v1 with the seed), the same on every later start, and a
// damaged file is an error rather than a silent new key (the project would see the key change).
func TestMachineKeyMadeOnceAndKept(t *testing.T) {
	home := t.TempDir()
	t.Setenv("GENKIAI_ASSIST_HOME", home)
	t.Setenv("GENKIAI_ASSIST_BOOT_ID", "boot-1")
	a, err := loadIdentity()
	if err != nil {
		t.Fatal(err)
	}
	b, err := loadIdentity()
	if err != nil || a.Pub != b.Pub || a.FP != b.FP || a.Boot != wireBoot("boot-1") {
		t.Fatalf("second load: %v %+v %+v", err, a, b)
	}
	if len(a.FP) != 19 || strings.Count(a.FP, "-") != 3 {
		t.Fatalf("fingerprint %q", a.FP)
	}
	path := filepath.Join(home, "machine.key")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var f machineKeyFile
	if json.Unmarshal(raw, &f) != nil || f.V != 1 || len(f.Seed) != 43 {
		t.Fatalf("machine.key %s", raw)
	}
	if fi, _ := os.Stat(path); runtime.GOOS != "windows" && fi.Mode().Perm() != 0o600 {
		t.Fatalf("machine.key mode %v", fi.Mode().Perm())
	}
	if left, _ := filepath.Glob(filepath.Join(home, "*.tmp")); len(left) != 0 {
		t.Fatalf("temp files left: %v", left)
	}
	if states, err := loadStates(); err != nil || len(states) != 0 {
		t.Fatalf("machine.key read as a pairing: %v %v", states, err)
	}
	if err := os.WriteFile(path, []byte(`{"v":1,"seed":"short"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := loadIdentity(); err == nil {
		t.Fatal("a damaged machine.key was accepted")
	}
}

// Re-running the install command with a used-up link falls back to the pairing saved for that Studio.
func TestJoinFallback(t *testing.T) {
	a := HostState{Base: "https://demo.rsi.am", ProjectID: "alpha", ProjectName: "Alpha", Token: "t"}
	b := HostState{Base: "https://other.rsi.am", ProjectID: "beta", ProjectName: "Beta", Token: "t"}
	c := HostState{Base: "https://demo.rsi.am/", ProjectID: "gamma", ProjectName: "Gamma", Token: "t"}
	if st, same := joinFallback([]HostState{a, b}, "https://DEMO.rsi.am/", ""); st == nil || st.ProjectID != "alpha" || len(same) != 1 {
		t.Fatalf("one pairing on that Studio: %+v %v", st, same)
	}
	if st, same := joinFallback([]HostState{b}, "https://demo.rsi.am", ""); st != nil || len(same) != 0 {
		t.Fatalf("no pairing on that Studio: %+v %v", st, same)
	}
	if st, same := joinFallback([]HostState{a, b, c}, "https://demo.rsi.am", ""); st != nil || len(same) != 2 {
		t.Fatalf("two pairings on that Studio, no --project: %+v %v", st, same)
	}
	if st, _ := joinFallback([]HostState{a, b, c}, "https://demo.rsi.am", "gamma"); st == nil || st.ProjectID != "gamma" {
		t.Fatalf("--project picks: %+v", st)
	}
	if st, _ := joinFallback([]HostState{a, b, c}, "https://demo.rsi.am", "beta"); st != nil {
		t.Fatalf("--project of another Studio: %+v", st)
	}
}
