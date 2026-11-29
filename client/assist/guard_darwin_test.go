//go:build darwin

package main

import (
	"context"
	"net/http/httptest"
	"os"
	"os/exec"
	"strings"
	"syscall"
	"testing"
	"time"
)

// The watch reads a real process group through ps, and its kill leaves the group empty.
func TestGroupWatchOnMac(t *testing.T) {
	cmd := exec.Command("/bin/sh", "-c", "/bin/sleep 60 & /bin/sleep 60 & wait")
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	waited := make(chan struct{})
	go func() { _ = cmd.Wait(); close(waited) }()
	w := &pgWatch{pgid: cmd.Process.Pid}
	t.Cleanup(func() { w.kill(); <-waited })

	var u treeUse
	deadline := time.Now().Add(10 * time.Second)
	for { // the shell forks its two children a moment after Start
		var ok bool
		if u, ok = w.sample(); !ok {
			t.Fatal("ps gave no sample")
		}
		if u.procs == 3 || time.Now().After(deadline) {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if u.procs != 3 || u.mem == 0 {
		t.Fatalf("a shell and two sleeps: %+v", u)
	}
	w.kill()
	<-waited
	if u, ok := w.sample(); !ok || u.procs != 0 || u.mem != 0 {
		t.Fatalf("after kill: %+v %v", u, ok)
	}
}

func TestMachineMemoryOnMac(t *testing.T) {
	total, avail, ok := machineMemory()
	if !ok || total < 1<<30 || avail == 0 || avail > total {
		t.Fatalf("total %d avail %d ok %v", total, avail, ok)
	}
	if limit := defaultGuardLimits().memory; limit != jobMemoryLimit(total) {
		t.Fatalf("job memory limit %d, want %d", limit, jobMemoryLimit(total))
	}
}

// The guard stops a bounded memory helper at simulated 90 % machine use.
func TestGuardStopsGrowingJobOnMac(t *testing.T) {
	oldM, oldE := guardMachine, guardEvery
	guardMachine = func() (uint64, uint64, bool) { return 4000 * mib, 400 * mib, true }
	guardEvery = 200 * time.Millisecond
	oldG := guardGrowthMin
	guardGrowthMin = 4 * mib // the helper adds 8 MiB per 300 ms, less than 64 MB per two 200 ms samples
	t.Cleanup(func() { guardMachine, guardEvery, guardGrowthMin = oldM, oldE, oldG })
	srv := httptest.NewServer(newFakeStudio().handler())
	t.Cleanup(srv.Close)
	app := testApp(t, srv, 16)
	out := &syncBuf{}
	app.ui.out = out
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	done := make(chan struct{})
	defer func() { cancel(); <-done }()
	go func() { defer close(done); app.guard.loop(ctx) }()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	script := "GENKIAI_GUARD_MEMORY_HELPER=1 '" + strings.ReplaceAll(exe, "'", "'\"'\"'") + "' -test.run=^TestGuardMemoryHelper$\n"
	app.runner.enqueue(&JobSpec{ID: "runaway-mac", Shell: "bash", Script: script, TimeoutMs: 60_000})
	job := <-app.runner.queue
	start := time.Now()
	app.runner.runJob(ctx, job)
	if took := time.Since(start); took > 20*time.Second {
		t.Fatalf("took %s\n%s", took, out)
	}
	var ex map[string]any
	for _, f := range frames(app) {
		if f["t"] == "exit" && f["jobId"] == "runaway-mac" {
			ex = f
		}
	}
	if ex == nil || !strings.Contains(ex["error"].(string), "stopped by genkiai-assist:") {
		t.Fatalf("exit frame %v\n%s", ex, out)
	}
	if u, ok := (&pgWatch{pgid: job.tree.pid}).sample(); !ok || u.procs != 0 {
		t.Fatalf("group still has %d process(es) (sampled %v)", u.procs, ok)
	}
}
