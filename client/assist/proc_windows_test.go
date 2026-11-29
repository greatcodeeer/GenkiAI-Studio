//go:build windows

package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

// startTree starts a command the way runJob does (own process group, job object) and waits for it in the background;
// `exited` closes once Wait has returned. The job object is terminated and released when the test ends.
func startTree(t *testing.T, name string, args ...string) (tree *procTree, exited <-chan struct{}) {
	t.Helper()
	cmd := exec.Command(name, args...)
	detach(cmd)
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	tree, err := newProcTree(cmd)
	if err != nil {
		t.Fatalf("job object: %v", err)
	}
	done := make(chan struct{})
	go func() {
		_ = cmd.Wait()
		close(done)
	}()
	t.Cleanup(func() {
		endProcess(tree, "kill")
		<-done
		tree.release()
	})
	return tree, done
}

// waitActive polls the job object until its live process count satisfies ok or the deadline passes.
func waitActive(t *testing.T, tree *procTree, until time.Time, ok func(n uint32) bool) uint32 {
	t.Helper()
	for {
		n, err := activeProcesses(tree.sys.job)
		if err != nil {
			t.Fatal(err)
		}
		if ok(n) || time.Now().After(until) {
			return n
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// The leader exits at once and leaves a child behind: `taskkill /T` can no longer find it from the leader's pid, the
// job object still can. term must not end on the leader's exit and must end the child at the deadline. (No quoted
// title for `start`: Go escapes `""` to `\"\"`, which cmd does not read back, and cmd then hangs on a dialog.)
func TestTermEndsWhatTheLeaderLeftBehind(t *testing.T) {
	tree, exited := startTree(t, "cmd", "/d", "/c", "start /b ping -n 60 127.0.0.1")
	select {
	case <-exited:
	case <-time.After(10 * time.Second):
		t.Fatal("cmd did not exit")
	}
	if n := waitActive(t, tree, time.Now().Add(5*time.Second), func(n uint32) bool { return n >= 1 }); n < 1 {
		t.Fatal("the child is not in the job object")
	}
	t0 := time.Now()
	endProcess(tree, "term")
	if took := time.Since(t0); took < termGrace-500*time.Millisecond {
		t.Fatalf("term returned after %s with the child still running", took)
	}
	if n := waitActive(t, tree, time.Now().Add(2*time.Second), func(n uint32) bool { return n == 0 }); n != 0 {
		t.Fatalf("%d process(es) left in the job after term", n)
	}
}

func TestKillEndsTheJobObjectAtOnce(t *testing.T) {
	tree, exited := startTree(t, "ping", "-n", "60", "127.0.0.1")
	t0 := time.Now()
	endProcess(tree, "kill")
	select {
	case <-exited:
	case <-time.After(2 * time.Second):
		t.Fatal("kill did not end the leader")
	}
	if n := waitActive(t, tree, time.Now().Add(time.Second), func(n uint32) bool { return n == 0 }); n != 0 || time.Since(t0) > 2*time.Second {
		t.Fatalf("%d process(es) left after %s", n, time.Since(t0))
	}
}

// The leader starts suspended (detach) and runs only once newProcTree has put it in its job object, so nothing it
// starts can come before the job's limits.
func TestLeaderRunsOnlyOnceInItsJobObject(t *testing.T) {
	dir := t.TempDir()
	cmd := exec.Command(systemDirectory()+`\cmd.exe`, "/d", "/c", "echo ran > ran.txt")
	cmd.Dir = dir
	detach(cmd)
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	time.Sleep(500 * time.Millisecond)
	if _, err := os.Stat(filepath.Join(dir, "ran.txt")); err == nil {
		t.Fatal("the leader ran before it was in its job object")
	}
	tree, err := newProcTree(cmd)
	if err != nil {
		t.Fatalf("job object: %v", err)
	}
	defer tree.release()
	if err := cmd.Wait(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, "ran.txt")); err != nil {
		t.Fatalf("the leader did not run after the resume: %v", err)
	}
	if tree.sys.job == 0 {
		t.Fatal("no job object")
	}
}
