//go:build darwin

package main

import (
	"context"
	"os/exec"
	"time"

	"golang.org/x/sys/unix"
)

// The guard on macOS: there is no job object, so the guard's checks are the job's only limit, as on Linux. It watches
// the job's process group through ps (a process that leaves the group with setsid / setpgid is out of its reach, as it
// is out of a stop's). ps is the system's own tool: reading another process's memory any other way needs cgo.

// pgWatch watches one job's process group. The kernel does not hand out a group id while the group has members, so
// the id stays the job's for as long as there is something to watch.
type pgWatch struct{ pgid int }

func watchOf(t *procTree) watch {
	if t == nil || t.pid <= 0 {
		return nil
	}
	return &pgWatch{pgid: t.pid}
}

func (w *pgWatch) sample() (treeUse, bool) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "/bin/ps", "-axo", "pgid=,rss=,stat=").Output()
	if err != nil {
		return treeUse{}, false
	}
	return psGroupUsage(string(out), w.pgid), true
}

func (w *pgWatch) kill() { killGroup(w.pgid) }

func (w *pgWatch) release() {}

// machineMemory: physical memory, and what the kernel counts as available (kern.memorystatus_level, the figure
// memory_pressure prints as "free percentage": free, inactive and purgeable pages together).
func machineMemory() (total, avail uint64, ok bool) {
	total, err := unix.SysctlUint64("hw.memsize")
	if err != nil || total == 0 {
		return 0, 0, false
	}
	level, err := unix.SysctlUint32("kern.memorystatus_level")
	if err != nil {
		return 0, 0, false
	}
	return total, availableFromLevel(total, level), true
}
