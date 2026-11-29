package main

import (
	"bytes"
	"encoding/xml"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"unicode"
	"unicode/utf16"
)

// Starting again after a reboot, unless `--autostart off`. Windows (Ethan 2026-10-20): the pairing starts when the user
// signs in — a Task Scheduler task with a sign-in trigger, else a value under HKCU\...\Run — and restart.bat next to the
// program starts every pairing saved on this machine by hand (double-click it). Linux (Ethan 2026-10-13): a systemd
// --user unit, else a crontab @reboot line. The text builders live here so their tests run on every OS; what touches
// the machine is in autostart_<os>.go (prepareStart / pairingGone / setAutostart / startHint).

// onPairingGone runs after a saved pairing was removed (--leave, revoked, permanently denied): it drops the pairing's
// autostart, and on Windows rewrites restart.bat. Tests replace it so they never touch the machine.
var onPairingGone = pairingGone

// autostartOn: the preference saved with the pairing, on unless set off (pairings saved before it existed are on).
func (s *HostState) autostartOn() bool { return s.Autostart == nil || *s.Autostart }

// selfPath is the absolute path of this program as the autostart entries and restart.bat name it.
func selfPath() (string, error) {
	exe, err := os.Executable()
	if err != nil {
		return "", err
	}
	if real, err := filepath.EvalSymlinks(exe); err == nil {
		exe = real
	}
	return filepath.Abs(exe)
}

// writeFileAtomic replaces path in one step: a temp file next to it, then rename.
func writeFileAtomic(path string, data []byte, perm os.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, perm); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

// ─── Windows: restart.bat ──────────────────────────────────────────────

// restartBat is the content of restart.bat (CRLF): one `start` line per saved pairing, each in its own console window.
// "" when no pairing can be started from it (then the file is deleted).
func restartBat(states []HostState, exeBase string) string {
	var b strings.Builder
	for _, s := range states {
		if !plainID(s.ProjectID) { // a batch file cannot quote every character: such an id is started by hand
			continue
		}
		if b.Len() == 0 {
			b.WriteString("@echo off\r\ncd /d \"%~dp0\"\r\n")
		}
		fmt.Fprintf(&b, "start \"GenkiAI Remote Instance - %s\" \"%%~dp0%s\" --project %s\r\n", batName(s.ProjectName, s.ProjectID), strings.ReplaceAll(exeBase, "%", "%%"), s.ProjectID)
	}
	return b.String()
}

// plainID: letters, digits, '.', '_' and '-' only — safe unquoted in a batch file, a unit name and a shell line.
func plainID(s string) bool {
	if s == "" {
		return false
	}
	for _, r := range s {
		if !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '.' || r == '_' || r == '-') {
			return false
		}
	}
	return true
}

// batName keeps [A-Za-z0-9 ._-] of the project name for the window title (anything else could end the quoted title or
// be expanded by cmd); the project id when nothing is left.
func batName(name, projectID string) string {
	var b strings.Builder
	for _, r := range name {
		if r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == ' ' || r == '.' || r == '_' || r == '-' {
			b.WriteRune(r)
		}
	}
	out := strings.Join(strings.Fields(b.String()), " ")
	if len(out) > 60 {
		out = strings.TrimSpace(out[:60])
	}
	if out == "" {
		return projectID
	}
	return out
}

// ─── Windows: sign-in task, Run key fallback ───────────────────────────

// taskName is the Task Scheduler task of one pairing, in the root folder (a standard user may not add a folder there).
// The Run value of the fallback has the same name. Any letter may stay (a project id can be "远程Win小主机"); what a
// file name may not hold becomes '_'.
func taskName(projectID string) string {
	return "genkiai-assist-" + strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f || strings.ContainsRune(`\/:*?"<>|`, r) {
			return '_'
		}
		return r
	}, projectID)
}

// runCommand is the command line a sign-in entry starts.
func runCommand(exe, projectID string) string { return `"` + exe + `" --project ` + winArg(projectID) }

// winArg quotes one argument the way Windows programs (Go's os.Args among them) split a command line: in quotes when
// it holds a space, a tab or a quote; a quote and the backslashes before it escaped with backslashes.
func winArg(s string) string {
	if s == "" {
		return `""`
	}
	if !strings.ContainsAny(s, " \t\"") {
		return s
	}
	var b strings.Builder
	b.WriteByte('"')
	slashes := 0
	for _, r := range s {
		switch r {
		case '\\':
			slashes++
		case '"':
			b.WriteString(strings.Repeat(`\`, slashes+1))
			slashes = 0
		default:
			slashes = 0
		}
		b.WriteRune(r)
	}
	b.WriteString(strings.Repeat(`\`, slashes))
	b.WriteByte('"')
	return b.String()
}

// taskXML is the Task Scheduler definition of one pairing: start the program when `user` signs in, in that user's
// desktop session (screenshots need it, so not a service), without elevation. The settings that differ from Task
// Scheduler's defaults all matter: no run-time limit (the default 72 h stops the program), on battery too, a second
// start while one runs is ignored, and normal priority (the default 7 is below normal, and the jobs inherit it).
func taskXML(projectName, user, exe, dir, projectID string) string {
	return `<?xml version="1.0" encoding="UTF-16"?>` + "\r\n" +
		`<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">` + "\r\n" +
		`  <RegistrationInfo>` + "\r\n" +
		`    <Description>` + xmlText("GenkiAI Remote Instance ("+projectName+"): starts genkiai-assist when "+user+" signs in. genkiai-assist --autostart off removes it.") + `</Description>` + "\r\n" +
		`  </RegistrationInfo>` + "\r\n" +
		`  <Triggers>` + "\r\n" +
		`    <LogonTrigger>` + "\r\n" +
		`      <Enabled>true</Enabled>` + "\r\n" +
		`      <UserId>` + xmlText(user) + `</UserId>` + "\r\n" +
		`    </LogonTrigger>` + "\r\n" +
		`  </Triggers>` + "\r\n" +
		`  <Principals>` + "\r\n" +
		`    <Principal id="Author">` + "\r\n" +
		`      <UserId>` + xmlText(user) + `</UserId>` + "\r\n" +
		`      <LogonType>InteractiveToken</LogonType>` + "\r\n" +
		`      <RunLevel>LeastPrivilege</RunLevel>` + "\r\n" +
		`    </Principal>` + "\r\n" +
		`  </Principals>` + "\r\n" +
		`  <Settings>` + "\r\n" +
		`    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>` + "\r\n" +
		`    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>` + "\r\n" +
		`    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>` + "\r\n" +
		`    <StartWhenAvailable>false</StartWhenAvailable>` + "\r\n" +
		`    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>` + "\r\n" +
		`    <IdleSettings>` + "\r\n" +
		`      <StopOnIdleEnd>false</StopOnIdleEnd>` + "\r\n" +
		`      <RestartOnIdle>false</RestartOnIdle>` + "\r\n" +
		`    </IdleSettings>` + "\r\n" +
		`    <AllowStartOnDemand>true</AllowStartOnDemand>` + "\r\n" +
		`    <Enabled>true</Enabled>` + "\r\n" +
		`    <Hidden>false</Hidden>` + "\r\n" +
		`    <RunOnlyIfIdle>false</RunOnlyIfIdle>` + "\r\n" +
		`    <WakeToRun>false</WakeToRun>` + "\r\n" +
		`    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>` + "\r\n" +
		`    <Priority>5</Priority>` + "\r\n" +
		`  </Settings>` + "\r\n" +
		`  <Actions Context="Author">` + "\r\n" +
		`    <Exec>` + "\r\n" +
		`      <Command>` + xmlText(`"`+exe+`"`) + `</Command>` + "\r\n" +
		`      <Arguments>--project ` + xmlText(winArg(projectID)) + `</Arguments>` + "\r\n" +
		`      <WorkingDirectory>` + xmlText(dir) + `</WorkingDirectory>` + "\r\n" +
		`    </Exec>` + "\r\n" +
		`  </Actions>` + "\r\n" +
		`</Task>` + "\r\n"
}

// xmlText escapes s for XML character data; control characters other than tab become spaces (XML 1.0 forbids them).
func xmlText(s string) string {
	s = strings.Map(func(r rune) rune {
		if r < 0x20 && r != '\t' || r == 0x7f {
			return ' '
		}
		return r
	}, s)
	var b bytes.Buffer
	_ = xml.EscapeText(&b, []byte(s))
	return b.String()
}

// utf16File is text as schtasks /xml reads it without fuss: UTF-16LE with a byte order mark.
func utf16File(s string) []byte {
	units := utf16.Encode([]rune(s))
	out := make([]byte, 2, 2+2*len(units))
	out[0], out[1] = 0xFF, 0xFE
	for _, u := range units {
		out = append(out, byte(u), byte(u>>8))
	}
	return out
}

// winStartHint is the Windows line that says how a pairing starts next time: dir is the folder of genkiai-assist.exe,
// kind the autostart in place ("task", "run" or ""). restart.bat holds only plain project ids (restartBat): any other
// pairing gets its PowerShell line.
func winStartHint(dir, projectID, kind string) string {
	hand := "cd " + psArg(dir) + `; .\genkiai-assist.exe --project ` + psArg(projectID)
	if plainID(projectID) {
		hand = "restart.bat in " + dir
		if kind == "" {
			hand = "double-click " + hand
		}
	}
	if kind == "" {
		return "Next time: " + hand
	}
	return "Starts at sign-in. By hand: " + hand
}

// psArg is one PowerShell argument: as it is when it holds letters, digits and "._-:\" only (a plain path), else in
// single quotes.
func psArg(s string) string {
	plain := s != ""
	for _, r := range s {
		if !unicode.IsLetter(r) && !unicode.IsDigit(r) && !strings.ContainsRune(`._-:\`, r) {
			plain = false
		}
	}
	if plain {
		return s
	}
	return "'" + strings.ReplaceAll(s, "'", "''") + "'"
}

// assistPathFor is the program a sign-in entry or restart.bat names: genkiai-assist.exe in the same folder when this is an
// old copy that still runs after an update.
func assistPathFor(exe string) string {
	if isOldCopy(filepath.Base(exe)) {
		return filepath.Join(filepath.Dir(exe), assistExe)
	}
	return exe
}

// The panel's update command (client/server/src/remote-assist/manager.ts) cannot overwrite a running exe on Windows. It
// renames genkiai-assist.exe to genkiai-assist.old-<time>.exe (a running exe can be renamed), puts the new one in its place
// and starts it; the copies still running from the old file go on until they exit. A later start deletes the old copies
// that no longer run.
const (
	assistExe     = "genkiai-assist.exe"
	oldCopyPrefix = "genkiai-assist.old-"
)

func isOldCopy(base string) bool {
	b := strings.ToLower(base)
	return strings.HasPrefix(b, oldCopyPrefix) && strings.HasSuffix(b, ".exe")
}

// removeOldCopies deletes the old copies in dir. One that still runs cannot be deleted and stays for a later start.
func removeOldCopies(dir string) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, e := range entries {
		if !e.IsDir() && isOldCopy(e.Name()) {
			_ = os.Remove(filepath.Join(dir, e.Name()))
		}
	}
}

// ─── Linux: systemd --user unit, crontab fallback ──────────────────────

// unitName is the user unit of one pairing; client/server builds the same name for the panel's start command.
func unitName(projectID string) string { return "genkiai-assist-" + safeSegment(projectID) + ".service" }

// systemdUnit is the user unit that starts this pairing at boot. Exit codes 2 / 3 / 4 / 5 (no pairing, revoked, token
// refused, denied) are answers a restart would not change, so systemd does not restart on them.
func systemdUnit(projectName, projectID, exe, home string) string {
	return "[Unit]\n" +
		"Description=GenkiAI Remote Instance (" + unitText(projectName) + ")\n" +
		"After=network-online.target\n" +
		"Wants=network-online.target\n" +
		"\n" +
		"[Service]\n" +
		"ExecStart=" + unitArg(exe) + " --project " + unitArg(projectID) + " --service\n" +
		"WorkingDirectory=" + unitText(home) + "\n" +
		"Restart=on-failure\n" +
		"RestartSec=10\n" +
		"RestartPreventExitStatus=2 3 4 5\n" +
		"\n" +
		"[Install]\n" +
		"WantedBy=default.target\n"
}

// unitText makes a free value safe for one unit-file line: no control characters, '%' (specifiers) doubled, no
// trailing backslash (it would continue the line).
func unitText(s string) string {
	var b strings.Builder
	for _, r := range s {
		switch {
		case r < 0x20 || r == 0x7f:
			b.WriteRune(' ')
		case r == '%':
			b.WriteString("%%")
		default:
			b.WriteRune(r)
		}
	}
	return strings.TrimRight(b.String(), "\\")
}

// unitArg quotes one ExecStart word when it needs it: '"' and '\' escaped, '%' and '$' doubled (specifier and variable
// expansion), control characters as \xNN.
func unitArg(s string) string {
	if plainWord(s) {
		return s
	}
	var b strings.Builder
	b.WriteByte('"')
	for _, r := range s {
		switch {
		case r == '"' || r == '\\':
			b.WriteByte('\\')
			b.WriteRune(r)
		case r == '%':
			b.WriteString("%%")
		case r == '$':
			b.WriteString("$$")
		case r < 0x20 || r == 0x7f:
			fmt.Fprintf(&b, "\\x%02x", r)
		default:
			b.WriteRune(r)
		}
	}
	b.WriteByte('"')
	return b.String()
}

// plainWord: needs no quoting in a unit file's ExecStart nor in a shell line.
func plainWord(s string) bool {
	if s == "" {
		return false
	}
	for _, r := range s {
		if !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || strings.ContainsRune("/._+:@=,-", r)) {
			return false
		}
	}
	return true
}

// shQuote quotes one word for sh.
func shQuote(s string) string {
	if plainWord(s) {
		return s
	}
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// cronTag ends the crontab line of one pairing so it can be found and removed again.
func cronTag(projectID string) string { return "# genkiai-assist " + safeSegment(projectID) }

// cronLine is the @reboot fallback where there is no systemd user manager. cron turns an unescaped '%' into a newline.
func cronLine(home, exe, projectID, logPath string) string {
	cmd := "@reboot cd " + shQuote(home) + " && " + shQuote(exe) + " --project " + shQuote(projectID) + " --service >> " + shQuote(logPath) + " 2>&1"
	return strings.ReplaceAll(cmd, "%", `\%`) + " " + cronTag(projectID)
}

func cronTagged(line, projectID string) bool {
	return strings.HasSuffix(strings.TrimRight(line, " \t\r"), " "+cronTag(projectID))
}

func cronLines(tab string) []string {
	tab = strings.TrimRight(tab, "\n")
	if tab == "" {
		return nil
	}
	return strings.Split(tab, "\n")
}

// cronWith returns the crontab with exactly `line` for this pairing (any other line tagged for it dropped);
// changed = false when it was already so.
func cronWith(tab, projectID, line string) (string, bool) {
	var keep []string
	have, changed := false, false
	for _, l := range cronLines(tab) {
		switch {
		case !cronTagged(l, projectID):
			keep = append(keep, l)
		case l == line && !have:
			have = true
			keep = append(keep, l)
		default:
			changed = true
		}
	}
	if !have {
		keep = append(keep, line)
		changed = true
	}
	return strings.Join(keep, "\n") + "\n", changed
}

// cronWithout returns the crontab without this pairing's line; changed = false when there was none.
func cronWithout(tab, projectID string) (string, bool) {
	var keep []string
	changed := false
	for _, l := range cronLines(tab) {
		if cronTagged(l, projectID) {
			changed = true
			continue
		}
		keep = append(keep, l)
	}
	if len(keep) == 0 {
		return "", changed
	}
	return strings.Join(keep, "\n") + "\n", changed
}

// ─── macOS: one LaunchAgent per pairing ──────────────────────────────────

// agentLabel is the launchd label of this pairing's LaunchAgent; its file is <label>.plist under ~/Library/LaunchAgents.
// client/server builds the same label for the panel's start command.
func agentLabel(projectID string) string { return "genkiai-assist-" + safeSegment(projectID) }

// launchAgentPlist is the LaunchAgent that starts this pairing when the user signs in (launchd loads the user's
// agents with the desktop session; screenshots need that session). KeepAlive.SuccessfulExit=false starts it again
// 10 s after a failure, and launchd cannot except single exit codes, so serviceExit turns the answers a restart would
// not change into 0. The log gets the lines that --service prints.
// The agent and its jobs keep launchd's own PATH (/usr/bin:/bin:/usr/sbin:/sbin): a directory that another account
// can write to, such as a Homebrew prefix, must not supply the shell of a job. assistHome is GENKIAI_ASSIST_HOME when
// the pairing was saved under it ("" = the default place): the copy launchd starts must look in the same place.
func launchAgentPlist(projectID, exe, home, logPath, assistHome string) string {
	str := func(s string) string { return "<string>" + xmlText(s) + "</string>" }
	env := ""
	if assistHome != "" {
		env = `	<key>EnvironmentVariables</key>` + "\n" +
			`	<dict>` + "\n" +
			`		<key>GENKIAI_ASSIST_HOME</key>` + "\n" +
			`		` + str(assistHome) + "\n" +
			`	</dict>` + "\n"
	}
	return `<?xml version="1.0" encoding="UTF-8"?>` + "\n" +
		`<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">` + "\n" +
		`<plist version="1.0">` + "\n" +
		`<dict>` + "\n" +
		`	<key>Label</key>` + "\n" +
		`	` + str(agentLabel(projectID)) + "\n" +
		`	<key>ProgramArguments</key>` + "\n" +
		`	<array>` + "\n" +
		`		` + str(exe) + "\n" +
		`		<string>--project</string>` + "\n" +
		`		` + str(projectID) + "\n" +
		`		<string>--service</string>` + "\n" +
		`	</array>` + "\n" +
		`	<key>WorkingDirectory</key>` + "\n" +
		`	` + str(home) + "\n" +
		env +
		`	<key>RunAtLoad</key>` + "\n" +
		`	<true/>` + "\n" +
		`	<key>KeepAlive</key>` + "\n" +
		`	<dict>` + "\n" +
		`		<key>SuccessfulExit</key>` + "\n" +
		`		<false/>` + "\n" +
		`	</dict>` + "\n" +
		`	<key>ThrottleInterval</key>` + "\n" +
		`	<integer>10</integer>` + "\n" +
		`	<key>StandardOutPath</key>` + "\n" +
		`	` + str(logPath) + "\n" +
		`	<key>StandardErrorPath</key>` + "\n" +
		`	` + str(logPath) + "\n" +
		`</dict>` + "\n" +
		`</plist>` + "\n"
}

// launchdExit is the exit code a copy started by the LaunchAgent leaves with: 2 / 3 / 4 / 5 (no pairing, pairing ended,
// token refused, denied) become 0 so launchd does not start it again; the reason is in the log.
func launchdExit(code int) int {
	if code >= 2 && code <= 5 {
		return 0
	}
	return code
}
