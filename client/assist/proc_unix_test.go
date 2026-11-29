//go:build !windows

package main

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// startGroup starts `sh -c script` in dir the way runJob does (own session, a procTree) and waits for it in the
// background as runJob does; `exited` closes once Wait has returned and the tree is released.
func startGroup(t *testing.T, dir, script string) (tree *procTree, exited <-chan struct{}) {
	t.Helper()
	cmd := exec.Command("sh", "-c", script)
	cmd.Dir = dir
	detach(cmd)
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	tree, err := newProcTree(cmd)
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() {
		_ = cmd.Wait()
		tree.release()
		close(done)
	}()
	t.Cleanup(func() {
		_ = syscall.Kill(-tree.pid, syscall.SIGKILL) // a survivor of a failed test; ESRCH otherwise
		<-done
	})
	return tree, done
}

// readPid waits for a pid file the script writes and kills that process when the test ends, whatever happened.
func readPid(t *testing.T, path string) int {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		raw, _ := os.ReadFile(path)
		if pid, err := strconv.Atoi(strings.TrimSpace(string(raw))); err == nil && pid > 0 {
			t.Cleanup(func() {
				if alive(pid) {
					_ = syscall.Kill(pid, syscall.SIGKILL)
				}
			})
			return pid
		}
		if time.Now().After(deadline) {
			t.Fatalf("no pid in %s", path)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func alive(pid int) bool {
	return !errors.Is(syscall.Kill(pid, 0), syscall.ESRCH)
}

// waitGone polls until pid has disappeared (reaped) or the deadline passes.
func waitGone(pid int, until time.Time) bool {
	for alive(pid) {
		if time.Now().After(until) {
			return false
		}
		time.Sleep(50 * time.Millisecond)
	}
	return true
}

// waitComm waits until pid runs `comm` (a subshell has set its trap once it has exec'd the command).
func waitComm(t *testing.T, pid int, comm string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		out, _ := exec.Command("ps", "-o", "comm=", "-p", strconv.Itoa(pid)).Output()
		if strings.Contains(string(out), comm) {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("pid %d never became %s (%q)", pid, comm, out)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// review #12 finding 1: the shell exits on SIGTERM at once, its child ignores SIGTERM and is orphaned. The wait must
// follow the group, not the leader, and end in a SIGKILL to the group.
func TestTermKillsAChildThatIgnoresSIGTERM(t *testing.T) {
	dir := t.TempDir()
	tree, exited := startGroup(t, dir, `(trap "" TERM; exec sleep 30) & echo $! > pidfile; wait`)
	child := readPid(t, filepath.Join(dir, "pidfile"))
	// the subshell has set the trap once it has become `sleep`
	deadline := time.Now().Add(5 * time.Second)
	for {
		out, _ := exec.Command("ps", "-o", "comm=", "-p", strconv.Itoa(child)).Output()
		if strings.Contains(string(out), "sleep") {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("child %d never became sleep (%q)", child, out)
		}
		time.Sleep(20 * time.Millisecond)
	}
	t0 := time.Now()
	endProcess(tree, "term")
	took := time.Since(t0)
	select {
	case <-exited:
	case <-time.After(2 * time.Second):
		t.Fatal("the shell outlived term")
	}
	if !waitGone(child, t0.Add(6*time.Second)) {
		t.Fatalf("child %d still alive %s after term (endProcess returned after %s)", child, time.Since(t0).Round(time.Millisecond), took.Round(time.Millisecond))
	}
	if took < termGrace-500*time.Millisecond {
		t.Fatalf("endProcess returned after %s: the leader's exit ended the wait", took)
	}
	if !errors.Is(syscall.Kill(-tree.pid, 0), syscall.ESRCH) {
		t.Fatal("the process group still has members")
	}
}

// A group that obeys SIGTERM is done as soon as its last member is gone, long before the grace runs out.
func TestTermReturnsOnceTheGroupIsGone(t *testing.T) {
	dir := t.TempDir()
	tree, exited := startGroup(t, dir, `sleep 30 & echo $! > pidfile; wait`)
	child := readPid(t, filepath.Join(dir, "pidfile"))
	t0 := time.Now()
	endProcess(tree, "term")
	if took := time.Since(t0); took > 2*time.Second {
		t.Fatalf("endProcess took %s", took)
	}
	select {
	case <-exited:
	case <-time.After(2 * time.Second):
		t.Fatal("the shell outlived term")
	}
	if !waitGone(child, time.Now().Add(time.Second)) {
		t.Fatalf("child %d survived term", child)
	}
}

// Parity with Windows (no KILL_ON_JOB_CLOSE): what a job leaves running after a natural exit keeps running, and a stop
// that comes after the leader was waited for touches nothing (its pid may belong to someone else by then).
func TestStopAfterReleaseIsANoop(t *testing.T) {
	dir := t.TempDir()
	tree, exited := startGroup(t, dir, `sleep 30 & echo $! > pidfile`)
	child := readPid(t, filepath.Join(dir, "pidfile"))
	select {
	case <-exited:
	case <-time.After(5 * time.Second):
		t.Fatal("the shell did not exit")
	}
	t0 := time.Now()
	endProcess(tree, "term")
	endProcess(tree, "kill")
	if took := time.Since(t0); took > 100*time.Millisecond {
		t.Fatalf("endProcess on a released tree took %s", took)
	}
	time.Sleep(200 * time.Millisecond)
	if !alive(child) {
		t.Fatal("a stop after release reached the background child")
	}
}
