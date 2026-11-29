//go:build windows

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

	"golang.org/x/sys/windows/registry"
)

// Windows autostart (Ethan 2026-10-20: on by default, as on Linux). Screenshots need the signed-in desktop, so the
// pairing starts when the user signs in, not as a service: a Task Scheduler task with a sign-in trigger for this user
// (taskXML), else — where Task Scheduler refuses it (policy, a locked-down account) — a value under
// HKCU\Software\Microsoft\Windows\CurrentVersion\Run. A machine that restarts and nobody signs in stays offline.
// restart.bat next to the program starts every pairing saved on this machine by hand (double-click it). It is
// rewritten on every start, after pairing and when a pairing goes away; with no pairing left it is deleted.

const autostartSupported = true

// runKey is the per-user key whose values Windows starts at sign-in (the fallback).
const runKey = `Software\Microsoft\Windows\CurrentVersion\Run`

// taskFile is the task definition last given to Task Scheduler, kept in the pairing's folder: the same text and a task
// that is still there mean nothing to do.
const taskFile = "autostart-task.xml"

// schtasksPath is Task Scheduler's command-line tool, from System32 (never from the current folder). A test points it
// at a missing file to take the fallback.
var schtasksPath = func() string { return filepath.Join(systemDirectory(), "schtasks.exe") }

func prepareStart(st *HostState) (notes []string, hint string) {
	if exe, err := selfPath(); err == nil {
		removeOldCopies(filepath.Dir(exe))
	}
	notes = writeRestartBat()
	if !st.autostartOn() { // a sign-in entry still there goes (`--join <url> --autostart off` only saves the preference)
		return append(notes, removeAutostart(st.ProjectID)...), startHint(st, "")
	}
	more, kind := installAutostart(st, false)
	return append(notes, more...), startHint(st, kind)
}

// pairingGone: the pairing was removed — its sign-in entry must not start a program that has nothing to connect with.
func pairingGone(projectID string) []string {
	return append(removeAutostart(projectID), writeRestartBat()...)
}

// setAutostart applies `--autostart on|off` (the preference is already saved).
func setAutostart(st *HostState, on bool) []string {
	if !on {
		return append(removeAutostart(st.ProjectID), "autostart is off. "+startHint(st, ""))
	}
	notes, kind := installAutostart(st, true)
	return append(notes, startHint(st, kind))
}

// startHint says how this pairing starts again next time, given the autostart kind in place ("task", "run" or "").
func startHint(st *HostState, kind string) string {
	dir := "the folder of genkiai-assist.exe"
	if exe, err := selfPath(); err == nil {
		dir = filepath.Dir(exe)
	}
	return winStartHint(dir, st.ProjectID, kind)
}

// installAutostart makes the pairing start at sign-in; kind is what is in place afterwards ("task", "run" or "").
// verbose also reports an autostart that was already there. It never fails the start: problems come back as notes.
func installAutostart(st *HostState, verbose bool) (notes []string, kind string) {
	if st.ProjectID == "" {
		return []string{"autostart: the pairing has no project id"}, ""
	}
	exe, err := selfPath()
	if err != nil {
		return []string{fmt.Sprintf("autostart: cannot tell where this program is (%v)", err)}, ""
	}
	exe = assistPathFor(exe)
	name := currentUser()
	if name == "" {
		return []string{"autostart: cannot tell the signed-in user"}, ""
	}
	notes, err = installTask(st, exe, name, verbose)
	if err == nil {
		if note := dropRunValue(st.ProjectID); note != "" { // an earlier start fell back to the Run key
			notes = append(notes, note)
		}
		return notes, "task"
	}
	more, added, err := installRunValue(st.ProjectID, exe)
	switch {
	case err != nil:
		return []string{fmt.Sprintf("autostart: Task Scheduler refused the sign-in task (%v) and the Run key could not be written (%v)", errTask(notes), err)}, ""
	case added || verbose: // said once, when the fallback goes in (and on --autostart on)
		return append([]string{fmt.Sprintf("autostart: Task Scheduler refused the sign-in task (%v)", errTask(notes))}, more), "run"
	}
	return nil, "run"
}

// errTask is the reason installTask gave, for the fallback's note.
func errTask(notes []string) string {
	if len(notes) == 0 {
		return "no reason given"
	}
	return notes[0]
}

// installTask gives Task Scheduler the sign-in task of this pairing; on failure the one note is the reason.
func installTask(st *HostState, exe, userName string, verbose bool) ([]string, error) {
	task := taskName(st.ProjectID)
	want := utf16File(taskXML(st.ProjectName, userName, exe, filepath.Dir(exe), st.ProjectID))
	path := filepath.Join(stateDir(st.ProjectID), taskFile)
	if cur, err := os.ReadFile(path); err == nil && bytes.Equal(cur, want) {
		if _, err := schtasks("/query", "/tn", task); err == nil {
			if verbose {
				return []string{"autostart is on: Task Scheduler task " + task}, nil
			}
			return nil, nil
		}
	}
	if err := writeFileAtomic(path, want, 0o600); err != nil {
		return []string{fmt.Sprintf("cannot write %s: %v", path, err)}, err
	}
	if _, err := schtasks("/create", "/tn", task, "/xml", path, "/f"); err != nil {
		_ = os.Remove(path) // the next start tries again
		return []string{err.Error()}, err
	}
	return []string{"added the Task Scheduler task " + task + " so it starts again when " + userName + " signs in (genkiai-assist --autostart off removes it)"}, nil
}

// installRunValue writes the fallback; added = false when it was already there.
func installRunValue(projectID, exe string) (note string, added bool, err error) {
	k, _, err := registry.CreateKey(registry.CURRENT_USER, runKey, registry.QUERY_VALUE|registry.SET_VALUE)
	if err != nil {
		return "", false, err
	}
	defer k.Close()
	name, want := taskName(projectID), runCommand(exe, projectID)
	if cur, _, err := k.GetStringValue(name); err == nil && cur == want {
		return `autostart is on: HKCU\` + runKey + ` value ` + name, false, nil
	}
	if err := k.SetStringValue(name, want); err != nil {
		return "", false, err
	}
	return `added the value ` + name + ` under HKCU\` + runKey + ` so it starts again when you sign in (genkiai-assist --autostart off removes it)`, true, nil
}

// removeAutostart drops the pairing's task and Run value, whichever exist. Neither stops a copy that runs now.
func removeAutostart(projectID string) []string {
	var notes []string
	task := taskName(projectID)
	if _, err := schtasks("/query", "/tn", task); err == nil {
		if _, err := schtasks("/delete", "/tn", task, "/f"); err != nil {
			notes = append(notes, fmt.Sprintf("autostart: cannot remove the Task Scheduler task %s (%v)", task, err))
		} else {
			notes = append(notes, "removed the Task Scheduler task "+task)
		}
	}
	_ = os.Remove(filepath.Join(stateDir(projectID), taskFile))
	if note := dropRunValue(projectID); note != "" {
		notes = append(notes, note)
	}
	return notes
}

// dropRunValue removes the pairing's Run value when there is one; the note says what happened ("" = nothing to do).
func dropRunValue(projectID string) string {
	k, err := registry.OpenKey(registry.CURRENT_USER, runKey, registry.QUERY_VALUE|registry.SET_VALUE)
	if err != nil {
		return ""
	}
	defer k.Close()
	name := taskName(projectID)
	if _, _, err := k.GetStringValue(name); err != nil {
		return ""
	}
	if err := k.DeleteValue(name); err != nil {
		return fmt.Sprintf(`autostart: cannot remove the value %s under HKCU\%s (%v)`, name, runKey, err)
	}
	return `removed the value ` + name + ` under HKCU\` + runKey
}

// currentUser is the signed-in user as Task Scheduler names it (COMPUTER\name or DOMAIN\name).
func currentUser() string {
	if u, err := user.Current(); err == nil && u.Username != "" {
		return u.Username
	}
	if d, n := os.Getenv("USERDOMAIN"), os.Getenv("USERNAME"); n != "" {
		if d != "" {
			return d + `\` + n
		}
		return n
	}
	return ""
}

// schtasks runs Task Scheduler's tool with a deadline. The error carries the first line it printed.
func schtasks(args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, schtasksPath(), args...)
	var out, errOut bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errOut
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(errOut.String())
		if msg == "" {
			msg = strings.TrimSpace(out.String())
		}
		var ee *exec.ExitError
		if errors.As(err, &ee) {
			err = fmt.Errorf("schtasks exited %d", ee.ExitCode())
		}
		if msg != "" {
			return out.String(), fmt.Errorf("%s: %s", err, firstLine(msg))
		}
		return out.String(), err
	}
	return out.String(), nil
}

// writeRestartBat brings restart.bat up to date with the saved pairings; the file is left alone when it already says
// the same (cmd reads a running batch file line by line, so it is not rewritten under itself for nothing).
func writeRestartBat() []string {
	exe, err := selfPath()
	if err != nil {
		return []string{fmt.Sprintf("restart.bat: cannot tell where this program is (%v)", err)}
	}
	path := filepath.Join(filepath.Dir(exe), "restart.bat")
	states, err := loadStates()
	if err != nil {
		return []string{fmt.Sprintf("restart.bat: cannot read the pairings (%v)", err)}
	}
	want := restartBat(states, filepath.Base(assistPathFor(exe))) // an old copy that still runs: restart.bat names the new file
	if want == "" {
		if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			return []string{fmt.Sprintf("restart.bat: cannot delete %s (%v)", path, err)}
		}
		return nil
	}
	if cur, err := os.ReadFile(path); err == nil && string(cur) == want {
		return nil
	}
	if err := writeFileAtomic(path, []byte(want), 0o644); err != nil {
		return []string{fmt.Sprintf("restart.bat: cannot write %s (%v)", path, err)}
	}
	return nil
}

// serviceExit: the task has no restart-on-failure setting, so the exit code goes out as it is.
func serviceExit(code int) int { return code }

// serviceMayStart: the task does not start the program again by itself.
func serviceMayStart(st *HostState) bool { return true }
