//go:build !windows

package main

import (
	"errors"
	"os/exec"
	"syscall"
	"time"
)

// detach puts the job in its own session so the terminal's Ctrl+C never reaches it and we can signal the whole group.
func detach(cmd *exec.Cmd) {
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	cmd.SysProcAttr.Setsid = true
}

// powershellCommand runs job.ps1 with pwsh, which reads and writes UTF-8 by default.
func powershellCommand(path string) *exec.Cmd {
	return exec.Command("pwsh", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path)
}

// cmdCommand / chcpLine: the `cmd` shell is Windows' (proc_windows.go names cmd.exe and chcp.com by absolute path);
// here they only keep buildCommand's `cmd` case compiling.
func cmdCommand(path string) *exec.Cmd { return exec.Command("cmd", "/d", "/c", path) }

func chcpLine() string { return "@chcp 65001 >nul\r\n" }

// treeSys: the process group needs no handle on Unix.
type treeSys struct{}

func openTreeSys(int) (treeSys, error) { return treeSys{}, nil }

func (treeSys) close() {}

// leftovers names what the job leaves running once its shell has exited, for the job's last log line ("" when
// nothing): a member of the group other than the leader (Wait has reaped the leader) keeps kill(-pgid, 0) succeeding.
// They go on without this program, as a process group does.
func leftovers(t *procTree) string {
	if t == nil || syscall.Kill(-t.pid, 0) != nil {
		return ""
	}
	return ", its process group still has processes running — they go on without this program"
}

// endProcess: term = SIGTERM to the group, then SIGKILL to the group after 5 s unless every member is gone by then;
// kill = SIGKILL to the group at once. Liveness is the group's, not the leader's: a shell that exits on SIGTERM can
// leave a child that ignores it, and that child must not outlive the stop. cmd.ProcessState is never read here (Wait
// writes it concurrently).
func endProcess(t *procTree, kind string) {
	if !t.acquire() {
		return
	}
	defer t.drop()
	group := -t.pid
	if kind == "kill" {
		_ = syscall.Kill(group, syscall.SIGKILL)
		_ = t.proc.Kill()
		return
	}
	_ = syscall.Kill(group, syscall.SIGTERM)
	_ = t.proc.Signal(syscall.SIGTERM)
	deadline := time.Now().Add(termGrace)
	for time.Now().Before(deadline) {
		if errors.Is(syscall.Kill(group, 0), syscall.ESRCH) { // no member left (Wait reaps the leader)
			return
		}
		time.Sleep(100 * time.Millisecond)
	}
	_ = syscall.Kill(group, syscall.SIGKILL)
	_ = t.proc.Kill()
}

// killGroup sends SIGKILL to process group pgid until no member is left: members that forked between two rounds are
// in the group too.
func killGroup(pgid int) {
	for i := 0; i < 40; i++ {
		if errors.Is(syscall.Kill(-pgid, syscall.SIGKILL), syscall.ESRCH) {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
}
