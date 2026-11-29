package main

import (
	"os"
	"os/exec"
	"sync"
	"time"
)

// termGrace is how long `term` waits for every process of a job to go before it forces them.
const termGrace = 5 * time.Second

// procTree is one job's processes as endProcess reaches them: the leader plus whatever it started — the process group
// on Unix (Setsid: pgid == pid), the job object on Windows (treeSys). It is made right after Start and stays usable
// until runJob has waited for the leader (release) and no endProcess is still under way; then the platform handles
// are closed and endProcess is a no-op.
type procTree struct {
	pid  int
	proc *os.Process
	sys  treeSys

	mu     sync.Mutex
	users  int  // endProcess calls in flight
	waited bool // runJob is done with the leader
	closed bool
}

// newProcTree runs right after cmd.Start. An error is a note, not a failure: the tree still works, with less reach.
func newProcTree(cmd *exec.Cmd) (*procTree, error) {
	sys, err := openTreeSys(cmd.Process.Pid)
	return &procTree{pid: cmd.Process.Pid, proc: cmd.Process, sys: sys}, err
}

// acquire marks an endProcess under way; false once the tree is closed.
func (t *procTree) acquire() bool {
	if t == nil {
		return false
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.closed {
		return false
	}
	t.users++
	return true
}

func (t *procTree) drop() {
	t.mu.Lock()
	t.users--
	t.mu.Unlock()
	t.closeIfIdle()
}

// open: endProcess can still reach the tree — the leader has not been waited for, or a stop is still under way on what
// it left behind (a `term` in its grace period after the shell already exited).
func (t *procTree) open() bool {
	if t == nil {
		return false
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	return !t.closed
}

// release: the leader has been waited for; the handles go as soon as no endProcess needs them.
func (t *procTree) release() {
	t.mu.Lock()
	t.waited = true
	t.mu.Unlock()
	t.closeIfIdle()
}

func (t *procTree) closeIfIdle() {
	t.mu.Lock()
	last := t.waited && t.users == 0 && !t.closed
	if last {
		t.closed = true
	}
	t.mu.Unlock()
	if last {
		t.sys.close()
	}
}
