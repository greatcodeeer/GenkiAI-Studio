//go:build !linux && !windows && !darwin

package main

// Not a target (Windows, Linux and macOS are): nothing starts by itself, nothing is written; the binary still builds
// for development.

const autostartSupported = false

func prepareStart(st *HostState) (notes []string, hint string) {
	return nil, "Next time start it with: " + manualStart(st.ProjectID)
}

func pairingGone(projectID string) []string { return nil }

func setAutostart(st *HostState, on bool) []string { return nil } // never called: main refuses --autostart here

// serviceExit: no autostart entry here, so the exit code goes out as it is.
func serviceExit(code int) int { return code }

// serviceMayStart: no autostart entry here.
func serviceMayStart(st *HostState) bool { return true }
