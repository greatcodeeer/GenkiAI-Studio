//go:build darwin

package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The macOS autostart against a temporary home: the machine's own ~/Library/LaunchAgents is never touched, and launchd
// is never asked anything (the agent only writes and removes its plist).

func fakeMacHome(t *testing.T) (home, plist string) {
	t.Helper()
	root := t.TempDir()
	home = filepath.Join(root, "home")
	if err := os.MkdirAll(home, 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)
	t.Setenv("GENKIAI_ASSIST_HOME", filepath.Join(root, "assist"))
	t.Setenv("PATH", filepath.Join(root, "no-tools")) // a launchctl call would fail the test instead of reaching launchd
	return home, filepath.Join(home, "Library", "LaunchAgents", "genkiai-assist-p1.plist")
}

func TestAutostartLaunchAgent(t *testing.T) {
	home, plist := fakeMacHome(t)
	st := &HostState{ProjectID: "p1", ProjectName: "Alpha"}
	exe, err := selfPath()
	if err != nil {
		t.Fatal(err)
	}
	assistHome := os.Getenv("GENKIAI_ASSIST_HOME")
	want := launchAgentPlist("p1", exe, home, filepath.Join(stateDir("p1"), "agent.log"), assistHome)
	if !strings.Contains(want, "<key>GENKIAI_ASSIST_HOME</key>\n\t\t<string>"+assistHome+"</string>") {
		t.Fatalf("the plist does not carry the pairing folder:\n%s", want)
	}

	notes, ok := installLaunchAgent(st, false)
	if !ok || !hasNote(notes, "added the LaunchAgent "+plist) {
		t.Fatalf("install: %v %v", ok, notes)
	}
	if raw, err := os.ReadFile(plist); err != nil || string(raw) != want {
		t.Fatalf("plist %v:\n%s", err, raw)
	}
	if _, err := os.Stat(plist + ".tmp"); !os.IsNotExist(err) {
		t.Fatalf("the temp file is still there: %v", err)
	}

	// in place already: silent, and the file is not rewritten
	before, _ := os.Stat(plist)
	if notes, ok := installLaunchAgent(st, false); !ok || len(notes) != 0 {
		t.Fatalf("second install: %v %v", ok, notes)
	}
	if after, _ := os.Stat(plist); !after.ModTime().Equal(before.ModTime()) {
		t.Fatal("the plist was rewritten although nothing changed")
	}
	if notes, ok := installLaunchAgent(st, true); !ok || !hasNote(notes, "autostart is on: "+plist) {
		t.Fatalf("verbose install: %v %v", ok, notes)
	}

	// a plist someone edited is put right again
	if err := os.WriteFile(plist, []byte("stale"), 0o644); err != nil {
		t.Fatal(err)
	}
	if notes, ok := installLaunchAgent(st, false); !ok || !hasNote(notes, "added the LaunchAgent ") {
		t.Fatalf("repair: %v %v", ok, notes)
	}
	if raw, _ := os.ReadFile(plist); string(raw) != want {
		t.Fatalf("repaired plist:\n%s", raw)
	}

	if notes := removeLaunchAgent("p1"); !hasNote(notes, "removed the LaunchAgent "+plist) {
		t.Fatalf("remove: %v", notes)
	}
	if _, err := os.Stat(plist); !os.IsNotExist(err) {
		t.Fatalf("the plist is still there: %v", err)
	}
	if notes := removeLaunchAgent("p1"); len(notes) != 0 {
		t.Fatalf("second remove: %v", notes)
	}
}

func TestPrepareStartOnMac(t *testing.T) {
	_, plist := fakeMacHome(t)
	st := &HostState{ProjectID: "p1", ProjectName: "Alpha"}

	notes, hint := prepareStart(st) // autostart is on by default
	if !hasNote(notes, "added the LaunchAgent ") || !strings.Contains(hint, "signs in") || !strings.Contains(hint, "launchctl kickstart -k gui/") || !strings.HasSuffix(hint, "/genkiai-assist-p1") {
		t.Fatalf("prepareStart on: %v / %q", notes, hint)
	}
	if _, err := os.Stat(plist); err != nil {
		t.Fatal(err)
	}

	off := false
	st.Autostart = &off
	notes, hint = prepareStart(st)
	if !hasNote(notes, "removed the LaunchAgent ") || !strings.HasPrefix(hint, "Next time start it with: ") || !strings.Contains(hint, "--project p1") {
		t.Fatalf("prepareStart off: %v / %q", notes, hint)
	}
	if _, err := os.Stat(plist); !os.IsNotExist(err) {
		t.Fatalf("the plist is still there: %v", err)
	}

	if notes := setAutostart(st, true); !hasNote(notes, "added the LaunchAgent ") || !hasNote(notes, "Starts by itself when ") {
		t.Fatalf("--autostart on: %v", notes)
	}
	if notes := setAutostart(st, false); !hasNote(notes, "removed the LaunchAgent ") || !hasNote(notes, "autostart is off — start it by hand with: ") {
		t.Fatalf("--autostart off: %v", notes)
	}

	_, _ = installLaunchAgent(st, false)
	if notes := pairingGone("p1"); !hasNote(notes, "removed the LaunchAgent ") {
		t.Fatalf("pairingGone: %v", notes)
	}
	if _, err := os.Stat(plist); !os.IsNotExist(err) {
		t.Fatalf("the plist outlived the pairing: %v", err)
	}
}

// A home that cannot take the plist: the start goes on, the note says why, and the hint is the manual command.
func TestLaunchAgentCannotBeWritten(t *testing.T) {
	home, _ := fakeMacHome(t)
	if err := os.WriteFile(filepath.Join(home, "Library"), []byte("a file where the directory should be"), 0o644); err != nil {
		t.Fatal(err)
	}
	st := &HostState{ProjectID: "p1", ProjectName: "Alpha"}
	notes, hint := prepareStart(st)
	if !hasNote(notes, "autostart: cannot write ") || !strings.HasPrefix(hint, "Next time start it with: ") {
		t.Fatalf("%v / %q", notes, hint)
	}
}

// The default pairing folder needs no environment in the plist; a relative GENKIAI_ASSIST_HOME goes in as an
// absolute path (launchd starts the copy in the home directory, not where the installer stood).
func TestLaunchAgentPairingFolder(t *testing.T) {
	home, plist := fakeMacHome(t)
	st := &HostState{ProjectID: "p1", ProjectName: "Alpha"}
	t.Setenv("GENKIAI_ASSIST_HOME", "")
	if assistHomeForService() != "" {
		t.Fatal("no GENKIAI_ASSIST_HOME must give no environment")
	}
	t.Setenv("XDG_CONFIG_HOME", "")
	if notes, ok := installLaunchAgent(st, false); !ok {
		t.Fatalf("install: %v", notes)
	}
	raw, err := os.ReadFile(plist)
	if err != nil || strings.Contains(string(raw), "EnvironmentVariables") || strings.Contains(string(raw), "PATH") {
		t.Fatalf("default folder %v:\n%s", err, raw)
	}
	t.Chdir(home)
	t.Setenv("GENKIAI_ASSIST_HOME", "rel/dir")
	abs, _ := filepath.Abs("rel/dir")
	if got := assistHomeForService(); got != abs || !filepath.IsAbs(got) {
		t.Fatalf("relative folder: %q, want %q", got, abs)
	}
}

// A copy that launchd starts stops when the saved preference is off: launchd keeps an agent it loaded until the next
// sign-out, even after its plist is gone.
func TestServiceMayStartOnMac(t *testing.T) {
	st := &HostState{ProjectID: "p1"}
	if !serviceMayStart(st) {
		t.Fatal("autostart is on by default")
	}
	off, on := false, true
	st.Autostart = &off
	if serviceMayStart(st) {
		t.Fatal("autostart off must stop a copy that launchd starts")
	}
	st.Autostart = &on
	if !serviceMayStart(st) {
		t.Fatal("autostart on")
	}
}

// Only a copy the LaunchAgent started (--service) hides the answers launchd would restart on.
func TestExitCodeOnMac(t *testing.T) {
	old := startedByAutostart
	t.Cleanup(func() { startedByAutostart = old })
	startedByAutostart = false
	for _, c := range []int{0, 1, 2, 3, 4, 5} {
		if got := exitCode(c); got != c {
			t.Fatalf("by hand: exitCode(%d) = %d", c, got)
		}
	}
	startedByAutostart = true
	for c, want := range map[int]int{0: 0, 1: 1, 2: 0, 3: 0, 4: 0, 5: 0, 6: 6} {
		if got := exitCode(c); got != want {
			t.Fatalf("from launchd: exitCode(%d) = %d, want %d", c, got, want)
		}
	}
}
