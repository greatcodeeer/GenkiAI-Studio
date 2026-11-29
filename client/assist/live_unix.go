//go:build !windows

package main

import (
	"os"
	"os/exec"
	"syscall"
)

// liveDetach gives the helper its own session, as a job gets (the console's Ctrl+C never reaches it), so a stop
// reaches what it started for the moment too. What it means to outlive it (WDA, the watcher) iphone.py starts in a
// session of its own (start_new_session), out of reach of this group.
func liveDetach(cmd *exec.Cmd) { detach(cmd) }

// liveSignal sends SIGTERM (kill: SIGKILL) to the helper's process group and to the helper itself.
func liveSignal(p *os.Process, kill bool) {
	sig := syscall.SIGTERM
	if kill {
		sig = syscall.SIGKILL
	}
	_ = syscall.Kill(-p.Pid, sig)
	_ = p.Signal(sig)
}
