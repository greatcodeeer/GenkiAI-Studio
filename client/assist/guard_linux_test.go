//go:build linux

package main

import (
	"context"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

// The guard stops a bounded memory helper at simulated 90 % machine use.
func TestGuardStopsGrowingJobOnLinux(t *testing.T) {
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
	app.runner.enqueue(&JobSpec{ID: "runaway-linux", Shell: "bash", Script: script, TimeoutMs: 60_000})
	job := <-app.runner.queue
	start := time.Now()
	app.runner.runJob(ctx, job)
	if took := time.Since(start); took > 20*time.Second {
		t.Fatalf("took %s\n%s", took, out)
	}
	var ex map[string]any
	for _, f := range frames(app) {
		if f["t"] == "exit" && f["jobId"] == "runaway-linux" {
			ex = f
		}
	}
	if ex == nil || !strings.Contains(ex["error"].(string), "stopped by genkiai-assist:") {
		t.Fatalf("exit frame %v\n%s", ex, out)
	}
	if u, _ := groupUsage("/proc", job.tree.pid); u.procs != 0 {
		t.Fatalf("group still has %d process(es)", u.procs)
	}
}
