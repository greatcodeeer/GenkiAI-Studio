//go:build darwin

package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"
)

// macOS autostart (on by default, like Linux): a LaunchAgent in ~/Library/LaunchAgents. launchd loads it when the user
// signs in to the desktop, so a Mac with automatic login starts it at boot. Nothing is loaded into launchd here: this
// program is already running in the foreground, and loading the agent would start a second copy now.

const autostartSupported = true

func launchAgentDir() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, "Library", "LaunchAgents"), nil
}

func prepareStart(st *HostState) (notes []string, hint string) {
	if !st.autostartOn() {
		return removeLaunchAgent(st.ProjectID), "Next time start it with: " + manualStart(st.ProjectID)
	}
	notes, ok := installLaunchAgent(st, false)
	return notes, launchdHint(st, ok)
}

// pairingGone: the pairing was removed — its agent must not start a program that has nothing to connect with.
func pairingGone(projectID string) []string { return removeLaunchAgent(projectID) }

// setAutostart applies `--autostart on|off` (the preference is already saved).
func setAutostart(st *HostState, on bool) []string {
	if !on {
		notes := removeLaunchAgent(st.ProjectID)
		return append(notes, "autostart is off — start it by hand with: "+manualStart(st.ProjectID))
	}
	notes, ok := installLaunchAgent(st, true)
	return append(notes, launchdHint(st, ok))
}

// serviceExit: see launchdExit.
func serviceExit(code int) int { return launchdExit(code) }

// serviceMayStart: a copy that launchd starts honours the saved preference. After `--autostart off` the plist is
// gone, but launchd keeps the agent it loaded until the next sign-out and would start a crashed copy again.
func serviceMayStart(st *HostState) bool { return st.autostartOn() }

// assistHomeForService is GENKIAI_ASSIST_HOME as an absolute path, for the LaunchAgent's environment ("" = not set).
func assistHomeForService() string {
	v := os.Getenv("GENKIAI_ASSIST_HOME")
	if v == "" {
		return ""
	}
	if abs, err := filepath.Abs(v); err == nil {
		return abs
	}
	return v
}

// launchdHint says how this pairing starts again next time; installed = the LaunchAgent is in place.
func launchdHint(st *HostState, installed bool) string {
	if !installed {
		return "Next time start it with: " + manualStart(st.ProjectID)
	}
	return "Starts by itself when " + currentUser() + " signs in. Restart: launchctl kickstart -k gui/" + strconv.Itoa(os.Getuid()) + "/" + agentLabel(st.ProjectID)
}

// installLaunchAgent writes the pairing's LaunchAgent when it is missing or differs; ok = it is in place afterwards.
// verbose also reports one that was already there.
func installLaunchAgent(st *HostState, verbose bool) (notes []string, ok bool) {
	exe, err := selfPath()
	if err != nil {
		return []string{fmt.Sprintf("autostart: cannot tell where this program is (%v)", err)}, false
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return []string{fmt.Sprintf("autostart: no home directory (%v)", err)}, false
	}
	dir, err := launchAgentDir()
	if err != nil {
		return []string{fmt.Sprintf("autostart: %v", err)}, false
	}
	path := filepath.Join(dir, agentLabel(st.ProjectID)+".plist")
	want := launchAgentPlist(st.ProjectID, exe, home, filepath.Join(stateDir(st.ProjectID), "agent.log"), assistHomeForService())
	if cur, err := os.ReadFile(path); err == nil && string(cur) == want {
		if verbose {
			return []string{"autostart is on: " + path}, true
		}
		return nil, true
	}
	if err := writeFileAtomic(path, []byte(want), 0o644); err != nil {
		return []string{fmt.Sprintf("autostart: cannot write %s (%v)", path, err)}, false
	}
	return []string{"added the LaunchAgent " + path + " so it starts again when you sign in (genkiai-assist --autostart off removes it)"}, true
}

// removeLaunchAgent deletes the pairing's LaunchAgent file. A copy that launchd started keeps running (it may be this
// very process); launchd forgets the agent at the next sign-out.
func removeLaunchAgent(projectID string) []string {
	dir, err := launchAgentDir()
	if err != nil {
		return nil
	}
	path := filepath.Join(dir, agentLabel(projectID)+".plist")
	if _, err := os.Stat(path); err != nil {
		return nil
	}
	if err := os.Remove(path); err != nil {
		return []string{fmt.Sprintf("autostart: cannot remove %s (%v)", path, err)}
	}
	return []string{"removed the LaunchAgent " + path}
}
