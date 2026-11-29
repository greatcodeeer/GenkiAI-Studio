//go:build windows

package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unicode/utf16"

	"golang.org/x/sys/windows/registry"
)

// The Windows sign-in entries against the real Task Scheduler and the real HKCU Run key. They change this machine
// (a task and a Run value named after a throw-away project, removed at the end), so they run only with
// GENKIAI_ASSIST_SYSTEM_TESTS=1.

// argsFile is where this test binary, started by a test's sign-in task as `<exe> --project <id>`, writes the id it got.
func argsFile() string {
	return filepath.Join(os.Getenv("LOCALAPPDATA"), "genkiai-assist-selftest-args.txt")
}

func TestMain(m *testing.M) {
	if len(os.Args) == 3 && os.Args[1] == "--project" {
		_ = os.WriteFile(argsFile(), []byte(os.Args[2]), 0o600)
		os.Exit(0)
	}
	os.Exit(m.Run())
}

func systemTest(t *testing.T) *HostState {
	t.Helper()
	if os.Getenv("GENKIAI_ASSIST_SYSTEM_TESTS") != "1" {
		t.Skip("changes Task Scheduler and HKCU Run: set GENKIAI_ASSIST_SYSTEM_TESTS=1")
	}
	t.Setenv("GENKIAI_ASSIST_HOME", t.TempDir())
	st := &HostState{ProjectID: fmt.Sprintf("selftest-%d", os.Getpid()), ProjectName: `Self & <test>`}
	if err := os.MkdirAll(stateDir(st.ProjectID), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_, _ = schtasks("/delete", "/tn", taskName(st.ProjectID), "/f")
		_ = dropRunValue(st.ProjectID)
	})
	return st
}

// queryTask is the task's definition as Task Scheduler keeps it ("" when there is none). schtasks prints it UTF-16
// on some systems and in the console code page on others.
func queryTask(t *testing.T, projectID string) string {
	t.Helper()
	out, err := schtasks("/query", "/tn", taskName(projectID), "/xml")
	if err != nil {
		return ""
	}
	if b := []byte(out); len(b) > 1 && b[1] == 0 || len(b) > 2 && b[0] == 0xFF && b[1] == 0xFE {
		if b[0] == 0xFF {
			b = b[2:]
		}
		u := make([]uint16, len(b)/2)
		for i := range u {
			u[i] = uint16(b[2*i]) | uint16(b[2*i+1])<<8
		}
		return string(utf16.Decode(u))
	}
	return out
}

func hasNote(notes []string, part string) bool {
	for _, n := range notes {
		if strings.Contains(n, part) {
			return true
		}
	}
	return false
}

func runValue(projectID string) (string, bool) {
	k, err := registry.OpenKey(registry.CURRENT_USER, runKey, registry.QUERY_VALUE)
	if err != nil {
		return "", false
	}
	defer k.Close()
	v, _, err := k.GetStringValue(taskName(projectID))
	return v, err == nil
}

func TestSignInTaskInstallAndRemove(t *testing.T) {
	st := systemTest(t)
	notes, kind := installAutostart(st, false)
	if kind != "task" || len(notes) != 1 || !strings.Contains(notes[0], "added the Task Scheduler task "+taskName(st.ProjectID)) {
		t.Fatalf("install: kind %q notes %q", kind, notes)
	}
	def := queryTask(t, st.ProjectID)
	t.Logf("task as Task Scheduler keeps it:\n%s", def)
	exe, _ := selfPath()
	for _, want := range []string{"<LogonTrigger>", "<UserId>" + currentUser() + "</UserId>", "<LogonType>InteractiveToken</LogonType>", "<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>", "<Priority>5</Priority>", "--project " + st.ProjectID, exe} {
		if !strings.Contains(def, want) {
			t.Errorf("task lacks %q", want)
		}
	}
	if strings.Contains(def, "HighestAvailable") { // LeastPrivilege is the default, so Task Scheduler drops the element
		t.Error("task runs elevated")
	}
	if notes, kind := installAutostart(st, false); kind != "task" || len(notes) != 0 {
		t.Fatalf("second start: kind %q notes %q (want silence)", kind, notes)
	}
	if notes, kind := installAutostart(st, true); kind != "task" || len(notes) != 1 || !strings.HasPrefix(notes[0], "autostart is on") {
		t.Fatalf("--autostart on: kind %q notes %q", kind, notes)
	}
	// the definition changed (here: the project name): the task is given again
	st.ProjectName = "Renamed"
	if notes, kind := installAutostart(st, false); kind != "task" || len(notes) != 1 || !strings.Contains(queryTask(t, st.ProjectID), "Renamed") {
		t.Fatalf("after a change: kind %q notes %q", kind, notes)
	}
	// review#1: the preference off (as `--join <url> --autostart off` saves it) removes the task at the next start
	off := false
	st.Autostart = &off
	notes, hint := prepareStart(st)
	if !hasNote(notes, "removed the Task Scheduler task") || !strings.HasPrefix(hint, "Next time: ") {
		t.Fatalf("start with the preference off: %q %q", notes, hint)
	}
	if notes, _ := prepareStart(st); hasNote(notes, "removed") {
		t.Fatalf("second start: %q", notes)
	}
	st.Autostart = nil
	installAutostart(st, false)
	notes = removeAutostart(st.ProjectID)
	if len(notes) != 1 || !strings.Contains(notes[0], "removed the Task Scheduler task") {
		t.Fatalf("remove: %q", notes)
	}
	if def := queryTask(t, st.ProjectID); def != "" {
		t.Fatal("task still there after removal")
	}
	if _, err := os.Stat(filepath.Join(stateDir(st.ProjectID), taskFile)); !os.IsNotExist(err) {
		t.Fatalf("task file still there: %v", err)
	}
}

func TestRunKeyFallback(t *testing.T) {
	st := systemTest(t)
	old := schtasksPath
	schtasksPath = func() string { return filepath.Join(t.TempDir(), "no-schtasks.exe") }
	notes, kind := installAutostart(st, false)
	if kind != "run" || len(notes) != 2 || !strings.Contains(notes[0], "Task Scheduler refused") || !strings.Contains(notes[1], "added the value") {
		t.Fatalf("fallback: kind %q notes %q", kind, notes)
	}
	exe, _ := selfPath()
	if v, ok := runValue(st.ProjectID); !ok || v != runCommand(exe, st.ProjectID) {
		t.Fatalf("Run value %q %v", v, ok)
	}
	if notes, kind := installAutostart(st, false); kind != "run" || len(notes) != 0 {
		t.Fatalf("second start on the fallback: kind %q notes %q (want silence)", kind, notes)
	}
	// Task Scheduler works again: the task goes in and the Run value goes away (one sign-in entry, not two)
	schtasksPath = old
	notes, kind = installAutostart(st, false)
	if kind != "task" || len(notes) != 2 || !strings.Contains(notes[1], "removed the value") {
		t.Fatalf("back to the task: kind %q notes %q", kind, notes)
	}
	if _, ok := runValue(st.ProjectID); ok {
		t.Fatal("Run value still there next to the task")
	}
	removeAutostart(st.ProjectID)
	if queryTask(t, st.ProjectID) != "" {
		t.Fatal("task still there")
	}
}

// A project id with Chinese letters and a space: the task keeps the letters in its name, Task Scheduler starts the
// program in this desktop session, and the id arrives whole as one argument.
func TestSignInTaskWithAUnicodeProjectID(t *testing.T) {
	st := systemTest(t)
	st.ProjectID = fmt.Sprintf("远程 自测 %d", os.Getpid())
	t.Cleanup(func() {
		_, _ = schtasks("/delete", "/tn", taskName(st.ProjectID), "/f")
		_ = dropRunValue(st.ProjectID)
	})
	if err := os.MkdirAll(stateDir(st.ProjectID), 0o700); err != nil {
		t.Fatal(err)
	}
	_ = os.Remove(argsFile())
	if notes, kind := installAutostart(st, false); kind != "task" {
		t.Fatalf("install: kind %q notes %q", kind, notes)
	}
	if _, err := schtasks("/run", "/tn", taskName(st.ProjectID)); err != nil {
		t.Fatalf("schtasks /run: %v", err)
	}
	var got []byte
	for end := time.Now().Add(20 * time.Second); time.Now().Before(end); time.Sleep(200 * time.Millisecond) {
		if b, err := os.ReadFile(argsFile()); err == nil {
			got = b
			break
		}
	}
	_ = os.Remove(argsFile())
	if string(got) != st.ProjectID {
		t.Fatalf("the task started the program with --project %q, want %q", got, st.ProjectID)
	}
	if notes := removeAutostart(st.ProjectID); len(notes) != 1 {
		t.Fatalf("remove: %q", notes)
	}
}
