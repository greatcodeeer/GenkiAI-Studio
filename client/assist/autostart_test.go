package main

import (
	"bytes"
	"encoding/xml"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The text of restart.bat, the Windows sign-in task, the systemd user unit and the crontab line. Pure builders, so they
// are checked on every OS.

func TestRestartBat(t *testing.T) {
	states := []HostState{
		{ProjectID: "alpha", ProjectName: "Alpha Build"},
		{ProjectID: "beta", ProjectName: "渲染 & \"Box\" 100%"},
		{ProjectID: "gamma", ProjectName: "测试"},
		{ProjectID: "bad id&x", ProjectName: "Skipped"},
	}
	want := "@echo off\r\n" +
		"cd /d \"%~dp0\"\r\n" +
		"start \"GenkiAI Remote Instance - Alpha Build\" \"%~dp0genkiai-assist.exe\" --project alpha\r\n" +
		"start \"GenkiAI Remote Instance - Box 100\" \"%~dp0genkiai-assist.exe\" --project beta\r\n" +
		"start \"GenkiAI Remote Instance - gamma\" \"%~dp0genkiai-assist.exe\" --project gamma\r\n"
	got := restartBat(states, "genkiai-assist.exe")
	if got != want {
		t.Fatalf("restart.bat\n%q\nwant\n%q", got, want)
	}
	if strings.Count(got, "\n") != strings.Count(got, "\r\n") {
		t.Fatal("a line ends without CRLF")
	}
	if got := restartBat(states[:1], "genkiai-assist 100%.exe"); !strings.Contains(got, `"%~dp0genkiai-assist 100%%.exe"`) {
		t.Fatalf("%% in the program name not doubled: %q", got)
	}
	if got := restartBat(nil, "genkiai-assist.exe"); got != "" {
		t.Fatalf("no pairing: %q (the file must be deleted)", got)
	}
	if got := restartBat(states[3:], "genkiai-assist.exe"); got != "" {
		t.Fatalf("only an unusable id: %q", got)
	}
}

// After an update on Windows: the renamed old copies go, everything else in the folder stays.
func TestRemoveOldCopies(t *testing.T) {
	dir := t.TempDir()
	for _, n := range []string{"genkiai-assist.old-20261013231500123.exe", "GenkiAI-Assist.OLD-1.EXE", "genkiai-assist.exe", "genkiai-assist.part.exe", "genkiai-assist.old-note.txt", "restart.bat"} {
		if err := os.WriteFile(filepath.Join(dir, n), []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Mkdir(filepath.Join(dir, "genkiai-assist.old-dir.exe"), 0o755); err != nil {
		t.Fatal(err)
	}
	removeOldCopies(dir)
	var left []string
	entries, _ := os.ReadDir(dir)
	for _, e := range entries {
		left = append(left, e.Name())
	}
	if got := strings.Join(left, ","); got != "genkiai-assist.exe,genkiai-assist.old-dir.exe,genkiai-assist.old-note.txt,genkiai-assist.part.exe,restart.bat" {
		t.Fatalf("left %s", got)
	}
	if !isOldCopy("genkiai-assist.old-1.exe") || isOldCopy("genkiai-assist.exe") || isOldCopy("genkiai-assist.old-1.exe.part") {
		t.Fatal("isOldCopy")
	}
}

func TestSystemdUnit(t *testing.T) {
	want := `[Unit]
Description=GenkiAI Remote Instance (Alpha)
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=/home/u/genkiai-assist --project alpha --service
WorkingDirectory=/home/u
Restart=on-failure
RestartSec=10
RestartPreventExitStatus=2 3 4 5

[Install]
WantedBy=default.target
`
	if got := systemdUnit("Alpha", "alpha", "/home/u/genkiai-assist", "/home/u"); got != want {
		t.Fatalf("unit\n%s\nwant\n%s", got, want)
	}
	if got := unitName("alpha"); got != "genkiai-assist-alpha.service" {
		t.Fatalf("unit name %q", got)
	}
	// a name or path that would break the line or be expanded by systemd
	got := systemdUnit("50% \"done\"\nInjected=1\\", "alpha", "/home/u/my apps/genkiai $x%", "/home/u")
	for _, line := range []string{
		`Description=GenkiAI Remote Instance (50%% "done" Injected=1)`,
		`ExecStart="/home/u/my apps/genkiai $$x%%" --project alpha --service`,
	} {
		if !strings.Contains(got, line+"\n") {
			t.Fatalf("missing %q in\n%s", line, got)
		}
	}
	if strings.Count(got, "\n") != strings.Count(want, "\n") {
		t.Fatalf("line count changed:\n%s", got)
	}
}

func TestCronLine(t *testing.T) {
	if got := cronLine("/home/u", "/home/u/genkiai-assist", "alpha", "/home/u/.config/genkiai-assist/alpha/agent.log"); got != "@reboot cd /home/u && /home/u/genkiai-assist --project alpha --service >> /home/u/.config/genkiai-assist/alpha/agent.log 2>&1 # genkiai-assist alpha" {
		t.Fatalf("line %q", got)
	}
	if got := cronLine("/home/u u", "/home/u u/g%a", "alpha", "/l og"); got != `@reboot cd '/home/u u' && '/home/u u/g\%a' --project alpha --service >> '/l og' 2>&1 # genkiai-assist alpha` {
		t.Fatalf("quoted line %q", got)
	}
}

func TestCronAddRemove(t *testing.T) {
	line := cronLine("/home/u", "/home/u/genkiai-assist", "p1", "/l/p1.log")
	other := cronLine("/home/u", "/home/u/genkiai-assist", "p10", "/l/p10.log")
	mine := "MAILTO=me\n0 * * * * backup.sh\n"

	tab, changed := cronWith("", "p1", line)
	if tab != line+"\n" || !changed {
		t.Fatalf("empty crontab: %q %v", tab, changed)
	}
	tab, changed = cronWith(mine+other+"\n", "p1", line)
	if tab != mine+other+"\n"+line+"\n" || !changed {
		t.Fatalf("added: %q %v", tab, changed)
	}
	if again, changed := cronWith(tab, "p1", line); again != tab || changed {
		t.Fatalf("second add changed it: %q %v", again, changed)
	}
	// moved binary: the stale line is replaced, p10's line stays
	stale := cronLine("/home/u", "/opt/old/genkiai-assist", "p1", "/l/p1.log")
	if got, changed := cronWith(mine+stale+"\n"+other+"\n", "p1", line); got != mine+other+"\n"+line+"\n" || !changed {
		t.Fatalf("stale line: %q %v", got, changed)
	}
	if got, changed := cronWithout(tab, "p1"); got != mine+other+"\n" || !changed {
		t.Fatalf("removed: %q %v", got, changed)
	}
	if got, changed := cronWithout(mine, "p1"); got != mine || changed {
		t.Fatalf("nothing to remove: %q %v", got, changed)
	}
	if got, changed := cronWithout(line+"\n", "p1"); got != "" || !changed {
		t.Fatalf("last line removed: %q %v", got, changed)
	}
}

// The sign-in task: well-formed XML for this user, and the settings that differ from Task Scheduler's defaults.
func TestTaskXML(t *testing.T) {
	got := taskXML(`R&D <"lab">`, `EC2AMAZ\Admin & co`, `C:\Users\Ann Lee\genkiai-assist.exe`, `C:\Users\Ann Lee`, `远程 "Win"`)
	var task struct {
		Description string `xml:"RegistrationInfo>Description"`
		Trigger     string `xml:"Triggers>LogonTrigger>UserId"`
		Principal   struct {
			UserID    string `xml:"UserId"`
			LogonType string `xml:"LogonType"`
			RunLevel  string `xml:"RunLevel"`
		} `xml:"Principals>Principal"`
		Settings struct {
			Multiple   string `xml:"MultipleInstancesPolicy"`
			NoBattery  string `xml:"DisallowStartIfOnBatteries"`
			StopBatt   string `xml:"StopIfGoingOnBatteries"`
			TimeLimit  string `xml:"ExecutionTimeLimit"`
			Priority   string `xml:"Priority"`
			OnDemand   string `xml:"AllowStartOnDemand"`
			NetworkReq string `xml:"RunOnlyIfNetworkAvailable"`
		} `xml:"Settings"`
		Command string `xml:"Actions>Exec>Command"`
		Args    string `xml:"Actions>Exec>Arguments"`
		Dir     string `xml:"Actions>Exec>WorkingDirectory"`
	}
	dec := xml.NewDecoder(strings.NewReader(got))
	dec.CharsetReader = func(_ string, r io.Reader) (io.Reader, error) { return r, nil } // the text is UTF-8 until utf16File
	if err := dec.Decode(&task); err != nil {
		t.Fatalf("not XML: %v\n%s", err, got)
	}
	want := map[string][2]string{
		"trigger user":   {task.Trigger, `EC2AMAZ\Admin & co`},
		"principal user": {task.Principal.UserID, `EC2AMAZ\Admin & co`},
		"logon type":     {task.Principal.LogonType, "InteractiveToken"},
		"run level":      {task.Principal.RunLevel, "LeastPrivilege"},
		"instances":      {task.Settings.Multiple, "IgnoreNew"},
		"battery start":  {task.Settings.NoBattery, "false"},
		"battery stop":   {task.Settings.StopBatt, "false"},
		"time limit":     {task.Settings.TimeLimit, "PT0S"},
		"priority":       {task.Settings.Priority, "5"},
		"on demand":      {task.Settings.OnDemand, "true"},
		"network":        {task.Settings.NetworkReq, "false"},
		"command":        {task.Command, `"C:\Users\Ann Lee\genkiai-assist.exe"`},
		"arguments":      {task.Args, `--project "远程 \"Win\""`},
		"folder":         {task.Dir, `C:\Users\Ann Lee`},
	}
	for name, gw := range want {
		if gw[0] != gw[1] {
			t.Errorf("%s = %q, want %q", name, gw[0], gw[1])
		}
	}
	if !strings.Contains(task.Description, `R&D <"lab">`) {
		t.Errorf("description %q", task.Description)
	}
	if !strings.HasPrefix(got, `<?xml version="1.0" encoding="UTF-16"?>`+"\r\n") || strings.Count(got, "\n") != strings.Count(got, "\r\n") {
		t.Error("want the UTF-16 declaration and CRLF lines")
	}
}

func TestUTF16File(t *testing.T) {
	b := utf16File("aé数")
	want := []byte{0xFF, 0xFE, 'a', 0, 0xE9, 0, 0x70, 0x65}
	if !bytes.Equal(b, want) {
		t.Fatalf("% x, want % x", b, want)
	}
}

func TestSignInEntryNames(t *testing.T) {
	for id, want := range map[string]string{"proj-1": "genkiai-assist-proj-1", "远程Win小主机": "genkiai-assist-远程Win小主机", `a/b:c*?"<>|\d`: "genkiai-assist-a_b_c_______d"} {
		if got := taskName(id); got != want {
			t.Errorf("taskName(%q) = %q, want %q", id, got, want)
		}
	}
	for arg, want := range map[string]string{"proj-1": "proj-1", "远程Win小主机": "远程Win小主机", "": `""`, "a b": `"a b"`, `a"b`: `"a\"b"`, `a\"b c`: `"a\\\"b c"`, `a b\`: `"a b\\"`, `a\b c`: `"a\b c"`} {
		if got := winArg(arg); got != want {
			t.Errorf("winArg(%q) = %s, want %s", arg, got, want)
		}
	}
	if got := runCommand(`C:\Users\Ann Lee\genkiai-assist.exe`, "远程 Win"); got != `"C:\Users\Ann Lee\genkiai-assist.exe" --project "远程 Win"` {
		t.Errorf("runCommand with a space = %q", got)
	}
	if got := runCommand(`C:\Users\Ann Lee\genkiai-assist.exe`, "proj-1"); got != `"C:\Users\Ann Lee\genkiai-assist.exe" --project proj-1` {
		t.Errorf("runCommand = %q", got)
	}
	dir := filepath.Join("C:", "x")
	if got := assistPathFor(filepath.Join(dir, "genkiai-assist.old-20261020.exe")); got != filepath.Join(dir, "genkiai-assist.exe") {
		t.Errorf("old copy → %q", got)
	}
	if got := assistPathFor(filepath.Join(dir, "genkiai-assist.exe")); got != filepath.Join(dir, "genkiai-assist.exe") {
		t.Errorf("current copy → %q", got)
	}
}

func TestWinStartHintNamesWhatWorksByHand(t *testing.T) {
	cases := []struct {
		dir, id, kind, want string
	}{
		{`C:\Users\Administrator`, "genkiai-main", "task", `Starts at sign-in. By hand: restart.bat in C:\Users\Administrator`},
		{`C:\Users\Administrator`, "genkiai-main", "", `Next time: double-click restart.bat in C:\Users\Administrator`},
		{`C:\Users\Administrator`, "远程Win小主机", "task", `Starts at sign-in. By hand: cd C:\Users\Administrator; .\genkiai-assist.exe --project 远程Win小主机`},
		// review#1: a folder with a space is quoted, or cd gets two arguments
		{`C:\Users\Ann Lee`, "远程Win小主机", "run", `Starts at sign-in. By hand: cd 'C:\Users\Ann Lee'; .\genkiai-assist.exe --project 远程Win小主机`},
		{`C:\Users\O'Brien`, "it's a b", "", `Next time: cd 'C:\Users\O''Brien'; .\genkiai-assist.exe --project 'it''s a b'`},
	}
	for _, c := range cases {
		if got := winStartHint(c.dir, c.id, c.kind); got != c.want {
			t.Errorf("winStartHint(%q, %q, %q)\n got %s\nwant %s", c.dir, c.id, c.kind, got, c.want)
		}
	}
}
