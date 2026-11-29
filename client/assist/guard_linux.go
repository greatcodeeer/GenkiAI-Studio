//go:build linux

package main

// The guard on Linux: there is no job object, so the guard's checks are the job's only limit. It watches the job's
// process group by reading /proc (a process that leaves the group with setsid / setpgid is out of its reach, as it is
// out of a stop's).

// pgWatch watches one job's process group. The kernel does not hand out a group id while the group has members, so
// the id stays the job's for as long as there is something to watch.
type pgWatch struct{ pgid int }

func watchOf(t *procTree) watch {
	if t == nil || t.pid <= 0 {
		return nil
	}
	return &pgWatch{pgid: t.pid}
}

func (w *pgWatch) sample() (treeUse, bool) { return groupUsage("/proc", w.pgid) }

func (w *pgWatch) kill() { killGroup(w.pgid) }

func (w *pgWatch) release() {}

func machineMemory() (total, avail uint64, ok bool) { return memInfo("/proc") }
