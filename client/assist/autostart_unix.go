//go:build !windows

package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strings"
	"time"
)

// Autostart on Linux (wired up in autostart_linux.go; built on every Unix so its tests run on a Mac too): a systemd
// --user unit when the user manager answers, else a crontab @reboot line. The unit starts with the user manager — at
// boot once lingering is on for the user, otherwise at their first sign-in.

// unixPrepareStart is prepareStart on Linux and runs on every start (and right after pairing): with the preference on,
// the autostart is installed when it is missing; with it off, one that is still there goes (`--join <url> --autostart
// off` on a machine already paired only saves the preference). It never fails the start — what could not be done comes
// back as a note. hint says how this pairing starts again next time.
func unixPrepareStart(st *HostState) (notes []string, hint string) {
	if !st.autostartOn() {
		return removeAutostart(st.ProjectID), "Next time start it with: " + manualStart(st.ProjectID)
	}
	notes, kind := installAutostart(st, false)
	return notes, startHint(st, kind)
}

// startHint says how this pairing starts again next time, given the autostart kind in place.
func startHint(st *HostState, kind string) string {
	switch kind {
	case "systemd":
		h := "Starts by itself at boot. Restart: systemctl --user restart " + unitName(st.ProjectID)
		if on, known := lingerOn(); known && !on {
			name := currentUser()
			h = "Starts by itself when " + name + " signs in (at boot: sudo loginctl enable-linger " + name + "). Restart: systemctl --user restart " + unitName(st.ProjectID)
		}
		return h
	case "cron":
		return "Starts by itself at boot (crontab @reboot). By hand: " + manualStart(st.ProjectID)
	}
	return "Next time start it with: " + manualStart(st.ProjectID)
}

// manualStart is the shell command that starts this pairing in the foreground.
func manualStart(projectID string) string {
	exe, err := selfPath()
	if err != nil {
		return "./genkiai-assist --project " + shQuote(projectID)
	}
	if home, err := os.UserHomeDir(); err == nil && filepath.Dir(exe) == filepath.Clean(home) {
		return "cd ~ && ./" + shQuote(filepath.Base(exe)) + " --project " + shQuote(projectID)
	}
	return shQuote(exe) + " --project " + shQuote(projectID)
}

// installAutostart makes the pairing start at boot; kind is what is in place afterwards ("systemd", "cron" or "").
// verbose also reports an autostart that was already there.
func installAutostart(st *HostState, verbose bool) (notes []string, kind string) {
	exe, err := selfPath()
	if err != nil {
		return []string{fmt.Sprintf("autostart: cannot tell where this program is (%v)", err)}, ""
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return []string{fmt.Sprintf("autostart: no home directory (%v)", err)}, ""
	}
	if _, err := sysRun("", "systemctl", "--user", "show-environment"); err == nil {
		return installUnit(st, exe, home, verbose)
	}
	if _, err := exec.LookPath("crontab"); err == nil {
		return installCron(st, exe, home, verbose)
	}
	return []string{"autostart: this machine has neither a systemd user manager nor crontab — after a reboot start it with: " + manualStart(st.ProjectID)}, ""
}

func userUnitDir() (string, error) {
	if v := os.Getenv("XDG_CONFIG_HOME"); v != "" && filepath.IsAbs(v) {
		return filepath.Join(v, "systemd", "user"), nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".config", "systemd", "user"), nil
}

func installUnit(st *HostState, exe, home string, verbose bool) ([]string, string) {
	dir, err := userUnitDir()
	if err != nil {
		return []string{fmt.Sprintf("autostart: %v", err)}, ""
	}
	unit := unitName(st.ProjectID)
	path := filepath.Join(dir, unit)
	want := systemdUnit(st.ProjectName, st.ProjectID, exe, home)
	if cur, err := os.ReadFile(path); err == nil && string(cur) == want {
		if _, err := sysRun("", "systemctl", "--user", "is-enabled", "--quiet", unit); err == nil {
			if verbose {
				return []string{"autostart is on: " + path}, "systemd"
			}
			return nil, "systemd"
		}
	}
	if err := writeFileAtomic(path, []byte(want), 0o644); err != nil {
		return []string{fmt.Sprintf("autostart: cannot write %s (%v)", path, err)}, ""
	}
	if _, err := sysRun("", "systemctl", "--user", "daemon-reload"); err != nil {
		return []string{fmt.Sprintf("autostart: systemctl --user daemon-reload failed (%v)", err)}, ""
	}
	// not --now: this program is already running in the foreground
	if _, err := sysRun("", "systemctl", "--user", "enable", unit); err != nil {
		return []string{fmt.Sprintf("autostart: systemctl --user enable %s failed (%v)", unit, err)}, ""
	}
	notes := []string{"added the user service " + path + " so it starts again after a reboot (genkiai-assist --autostart off removes it)"}
	if note := dropCronLine(st.ProjectID); note != "" { // an earlier start without the user manager fell back to cron
		notes = append(notes, note)
	}
	if on, known := lingerOn(); !known || !on {
		if _, err := sysRun("", "loginctl", "--no-ask-password", "enable-linger"); err != nil {
			notes = append(notes, "to start it at boot without anyone signing in, run once: sudo loginctl enable-linger "+currentUser())
		}
	}
	return notes, "systemd"
}

func installCron(st *HostState, exe, home string, verbose bool) ([]string, string) {
	tab, err := crontabRead()
	if err != nil {
		return []string{fmt.Sprintf("autostart: cannot read the crontab (%v) — after a reboot start it with: %s", err, manualStart(st.ProjectID))}, ""
	}
	line := cronLine(home, exe, st.ProjectID, filepath.Join(stateDir(st.ProjectID), "agent.log"))
	next, changed := cronWith(tab, st.ProjectID, line)
	if !changed {
		if verbose {
			return []string{"autostart is on: crontab @reboot"}, "cron"
		}
		return nil, "cron"
	}
	if _, err := sysRun(next, "crontab", "-"); err != nil {
		return []string{fmt.Sprintf("autostart: cannot write the crontab (%v) — after a reboot start it with: %s", err, manualStart(st.ProjectID))}, ""
	}
	return []string{"added a crontab @reboot line so it starts again after a reboot (genkiai-assist --autostart off removes it)"}, "cron"
}

// removeAutostart drops the pairing's unit and crontab line, whichever exist.
func removeAutostart(projectID string) []string {
	var notes []string
	unit := unitName(projectID)
	if dir, err := userUnitDir(); err == nil {
		path := filepath.Join(dir, unit)
		if _, err := os.Stat(path); err == nil {
			_, _ = sysRun("", "systemctl", "--user", "disable", unit) // not stop: that may be this very process
			_ = os.Remove(filepath.Join(dir, "default.target.wants", unit))
			if err := os.Remove(path); err != nil {
				notes = append(notes, fmt.Sprintf("autostart: cannot remove %s (%v)", path, err))
			} else {
				_, _ = sysRun("", "systemctl", "--user", "daemon-reload")
				notes = append(notes, "removed the user service "+path)
			}
		}
	}
	if note := dropCronLine(projectID); note != "" {
		notes = append(notes, note)
	}
	return notes
}

// dropCronLine removes the pairing's crontab line when there is one; the note says what happened ("" = nothing to do).
func dropCronLine(projectID string) string {
	if _, err := exec.LookPath("crontab"); err != nil {
		return ""
	}
	tab, err := crontabRead()
	if err != nil {
		return ""
	}
	next, changed := cronWithout(tab, projectID)
	if !changed {
		return ""
	}
	if _, err := sysRun(next, "crontab", "-"); err != nil { // an empty next reads /dev/null: an empty crontab
		return fmt.Sprintf("autostart: cannot remove the crontab line (%v)", err)
	}
	return "removed the crontab @reboot line"
}

// crontabRead: the user's crontab, "" when there is none yet.
func crontabRead() (string, error) {
	out, err := sysRun("", "crontab", "-l")
	if err != nil {
		if msg := err.Error(); strings.Contains(msg, "no crontab") || strings.Contains(msg, "No such file") { // cronie / busybox
			return "", nil
		}
		return "", err
	}
	return out, nil
}

// lingerOn: whether the user manager starts at boot for this user; known = false when logind could not tell.
func lingerOn() (on, known bool) {
	out, err := sysRun("", "loginctl", "show-user", currentUser(), "--property=Linger", "--value")
	if err != nil {
		return false, false
	}
	return strings.TrimSpace(out) == "yes", true
}

func currentUser() string {
	if u, err := user.Current(); err == nil && u.Username != "" {
		return u.Username
	}
	return os.Getenv("USER")
}

// sysRun runs a short system command (systemctl, loginctl, crontab) with a deadline; stdin is fed when not empty. The
// error carries the first line the command printed to stderr.
func sysRun(stdin, name string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, name, args...)
	if stdin != "" {
		cmd.Stdin = strings.NewReader(stdin)
	}
	var out, errOut bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errOut
	if err := cmd.Run(); err != nil {
		if msg := strings.TrimSpace(errOut.String()); msg != "" {
			return out.String(), fmt.Errorf("%s: %s", firstLine(msg), err)
		}
		var ee *exec.ExitError
		if errors.As(err, &ee) {
			return out.String(), fmt.Errorf("%s exited %d", name, ee.ExitCode())
		}
		return out.String(), err
	}
	return out.String(), nil
}
