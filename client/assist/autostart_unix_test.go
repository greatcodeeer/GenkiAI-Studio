//go:build !windows

package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The Linux autostart against stand-ins for systemctl / loginctl / crontab (PATH holds nothing else, so the machine's
// own user units and crontab are never touched). The flows run on every Unix; autostart_linux.go wires them up.

type fakeSystem struct {
	dir, home, log string
}

func newFakeSystem(t *testing.T, systemd, crontab bool) *fakeSystem {
	t.Helper()
	root := t.TempDir()
	f := &fakeSystem{dir: filepath.Join(root, "state"), home: filepath.Join(root, "home"), log: filepath.Join(root, "calls.log")}
	bin := filepath.Join(root, "bin")
	for _, d := range []string{f.dir, f.home, bin} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	scripts := map[string]string{
		"systemctl": `echo "systemctl $*" >> "$FAKE_LOG"
case "$2" in
  show-environment) [ -n "$FAKE_SYSTEMD" ] || exit 1; echo "HOME=$HOME" ;;
  is-enabled) [ -f "$FAKE_DIR/enabled-$4" ] || exit 1 ;;
  enable) : > "$FAKE_DIR/enabled-$3" ;;
  disable) /bin/rm -f "$FAKE_DIR/enabled-$3" ;;
esac
exit 0`,
		"loginctl": `echo "loginctl $*" >> "$FAKE_LOG"
case "$1" in
  show-user) echo no ;;
  --no-ask-password) echo "Could not enable linger: Access denied" >&2; exit 1 ;;
esac
exit 0`,
	}
	if crontab {
		scripts["crontab"] = `echo "crontab $*" >> "$FAKE_LOG"
case "$1" in
  -l) [ -f "$FAKE_DIR/crontab" ] || { echo "no crontab for tester" >&2; exit 1; }; /bin/cat "$FAKE_DIR/crontab" ;;
  -) /bin/cat > "$FAKE_DIR/crontab" ;;
esac
exit 0`
	}
	for name, body := range scripts {
		if err := os.WriteFile(filepath.Join(bin, name), []byte("#!/bin/sh\n"+body+"\n"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", bin)
	t.Setenv("HOME", f.home)
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(f.home, ".config"))
	t.Setenv("GENKIAI_ASSIST_HOME", filepath.Join(root, "assist"))
	t.Setenv("FAKE_LOG", f.log)
	t.Setenv("FAKE_DIR", f.dir)
	if systemd {
		t.Setenv("FAKE_SYSTEMD", "1")
	} else {
		t.Setenv("FAKE_SYSTEMD", "")
	}
	return f
}

// calls returns the commands run since the last call and forgets them.
func (f *fakeSystem) calls(t *testing.T) string {
	t.Helper()
	raw, err := os.ReadFile(f.log)
	if err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
	_ = os.Remove(f.log)
	return string(raw)
}

func (f *fakeSystem) crontab() string {
	raw, _ := os.ReadFile(filepath.Join(f.dir, "crontab"))
	return string(raw)
}

func hasNote(notes []string, part string) bool {
	for _, n := range notes {
		if strings.Contains(n, part) {
			return true
		}
	}
	return false
}

func TestAutostartUserUnit(t *testing.T) {
	f := newFakeSystem(t, true, true)
	st := &HostState{ProjectID: "p1", ProjectName: "Alpha"}
	exe, err := selfPath()
	if err != nil {
		t.Fatal(err)
	}
	notes, kind := installAutostart(st, false)
	unit := filepath.Join(f.home, ".config", "systemd", "user", "genkiai-assist-p1.service")
	if kind != "systemd" || !hasNote(notes, "added the user service "+unit) || !hasNote(notes, "sudo loginctl enable-linger ") {
		t.Fatalf("install: %q %v", kind, notes)
	}
	if raw, err := os.ReadFile(unit); err != nil || string(raw) != systemdUnit("Alpha", "p1", exe, f.home) {
		t.Fatalf("unit file %v:\n%s", err, raw)
	}
	calls := f.calls(t)
	for _, want := range []string{"systemctl --user daemon-reload\n", "systemctl --user enable genkiai-assist-p1.service\n", "loginctl --no-ask-password enable-linger\n"} {
		if !strings.Contains(calls, want) {
			t.Fatalf("missing %q in\n%s", want, calls)
		}
	}
	if strings.Contains(calls, "--now") || strings.Contains(calls, "crontab -\n") {
		t.Fatalf("started now or wrote the crontab:\n%s", calls)
	}

	// the next start finds it in place and does nothing
	if notes, kind := installAutostart(st, false); kind != "systemd" || len(notes) != 0 {
		t.Fatalf("second start: %q %v", kind, notes)
	}
	if calls := f.calls(t); strings.Contains(calls, " enable ") || strings.Contains(calls, "daemon-reload") {
		t.Fatalf("installed again:\n%s", calls)
	}
	if hint := startHint(st, "systemd"); !strings.Contains(hint, "sudo loginctl enable-linger") || !strings.Contains(hint, "systemctl --user restart genkiai-assist-p1.service") {
		t.Fatalf("hint %q", hint)
	}

	// renamed project (or a moved binary): the unit is rewritten
	st.ProjectName = "Alpha 2"
	if notes, _ := installAutostart(st, false); !hasNote(notes, "added the user service") {
		t.Fatalf("changed unit not rewritten: %v", notes)
	}
	f.calls(t)

	notes = removeAutostart("p1")
	if !hasNote(notes, "removed the user service "+unit) {
		t.Fatalf("remove: %v", notes)
	}
	if _, err := os.Stat(unit); !os.IsNotExist(err) {
		t.Fatalf("unit file left: %v", err)
	}
	if calls := f.calls(t); !strings.Contains(calls, "systemctl --user disable genkiai-assist-p1.service\n") || strings.Contains(calls, " stop ") {
		t.Fatalf("remove calls:\n%s", calls)
	}
	if notes := removeAutostart("p1"); len(notes) != 0 {
		t.Fatalf("second remove: %v", notes)
	}
}

// review#1: `--join <url> --autostart off` on a machine already paired only saves the preference; the next start (the
// same run, right after) removes the unit that is still there.
func TestPreferenceOffRemovesTheUnitAtStart(t *testing.T) {
	f := newFakeSystem(t, true, true)
	st := &HostState{ProjectID: "p1", ProjectName: "Alpha"}
	if _, kind := installAutostart(st, false); kind != "systemd" {
		t.Fatalf("install: %q", kind)
	}
	unit := filepath.Join(f.home, ".config", "systemd", "user", "genkiai-assist-p1.service")
	off := false
	st.Autostart = &off
	notes, hint := unixPrepareStart(st)
	if !hasNote(notes, "removed the user service "+unit) || !strings.HasPrefix(hint, "Next time start it with: ") {
		t.Fatalf("start with the preference off: %v %q", notes, hint)
	}
	if _, err := os.Stat(unit); !os.IsNotExist(err) {
		t.Fatalf("unit file left: %v", err)
	}
	if notes, _ := unixPrepareStart(st); len(notes) != 0 {
		t.Fatalf("second start: %v", notes)
	}
	on := true
	st.Autostart = &on
	if notes, hint := unixPrepareStart(st); !hasNote(notes, "added the user service") || !strings.Contains(hint, "systemctl --user restart") {
		t.Fatalf("start with the preference on: %v %q", notes, hint)
	}
}

func TestAutostartCrontabFallback(t *testing.T) {
	f := newFakeSystem(t, false, true)
	if err := os.WriteFile(filepath.Join(f.dir, "crontab"), []byte("MAILTO=me\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	st := &HostState{ProjectID: "p1", ProjectName: "Alpha"}
	exe, err := selfPath()
	if err != nil {
		t.Fatal(err)
	}
	notes, kind := installAutostart(st, false)
	line := cronLine(f.home, exe, "p1", filepath.Join(stateDir("p1"), "agent.log"))
	if kind != "cron" || !hasNote(notes, "added a crontab @reboot line") || f.crontab() != "MAILTO=me\n"+line+"\n" {
		t.Fatalf("install: %q %v\n%s", kind, notes, f.crontab())
	}
	if _, err := os.Stat(filepath.Join(f.home, ".config", "systemd")); !os.IsNotExist(err) {
		t.Fatalf("a unit directory was made without systemd: %v", err)
	}
	f.calls(t)
	if notes, kind := installAutostart(st, false); kind != "cron" || len(notes) != 0 {
		t.Fatalf("second start: %q %v", kind, notes)
	}
	if calls := f.calls(t); strings.Contains(calls, "crontab -\n") {
		t.Fatalf("crontab rewritten for nothing:\n%s", calls)
	}
	if notes := removeAutostart("p1"); !hasNote(notes, "removed the crontab @reboot line") || f.crontab() != "MAILTO=me\n" {
		t.Fatalf("remove: %v\n%s", notes, f.crontab())
	}

	// no crontab yet at all
	_ = os.Remove(filepath.Join(f.dir, "crontab"))
	if _, kind := installAutostart(st, false); kind != "cron" || f.crontab() != line+"\n" {
		t.Fatalf("first crontab: %q\n%s", kind, f.crontab())
	}

	// later the user manager answers: the unit takes over and the crontab line goes
	t.Setenv("FAKE_SYSTEMD", "1")
	if notes, kind := installAutostart(st, false); kind != "systemd" || !hasNote(notes, "removed the crontab @reboot line") || f.crontab() != "" {
		t.Fatalf("unit after cron: %q %v\n%s", kind, notes, f.crontab())
	}
}

func TestAutostartUnavailable(t *testing.T) {
	newFakeSystem(t, false, false)
	notes, kind := installAutostart(&HostState{ProjectID: "p1", ProjectName: "Alpha"}, false)
	if kind != "" || !hasNote(notes, "neither a systemd user manager nor crontab") || !hasNote(notes, "--project p1") {
		t.Fatalf("%q %v", kind, notes)
	}
	if notes := removeAutostart("p1"); len(notes) != 0 {
		t.Fatalf("remove with nothing installed: %v", notes)
	}
}
