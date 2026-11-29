//go:build linux

package main

// Linux autostart (Ethan 2026-10-13: on by default): a systemd --user unit when the user manager answers, else a
// crontab @reboot line, else the manual command (autostart_unix.go does the work).

const autostartSupported = true

func prepareStart(st *HostState) (notes []string, hint string) { return unixPrepareStart(st) }

// pairingGone: the pairing was removed — its autostart must not start a program that has nothing to connect with.
func pairingGone(projectID string) []string { return removeAutostart(projectID) }

// setAutostart applies `--autostart on|off` (the preference is already saved).
func setAutostart(st *HostState, on bool) []string {
	if !on {
		notes := removeAutostart(st.ProjectID)
		return append(notes, "autostart is off — start it by hand with: "+manualStart(st.ProjectID))
	}
	notes, kind := installAutostart(st, true)
	return append(notes, startHint(st, kind))
}

// serviceExit: the unit names the exit codes systemd must not restart on (RestartPreventExitStatus), so the code goes
// out as it is.
func serviceExit(code int) int { return code }

// serviceMayStart: systemd forgets a unit that was disabled and removed, so a copy it starts is wanted.
func serviceMayStart(st *HostState) bool { return true }
