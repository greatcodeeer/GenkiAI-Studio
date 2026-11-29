//go:build windows

package main

import (
	"context"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// Real Windows job trees with bounded memory allocation and simulated machine pressure.

func guardWindowsApp(t *testing.T) (*App, *syncBuf, context.Context, *atomic.Bool) {
	t.Helper()
	withLimits(t, treeLimits{memory: 256 * mib})
	oldM, oldE := guardMachine, guardEvery
	pressure := &atomic.Bool{}
	guardMachine = func() (uint64, uint64, bool) {
		if pressure.Load() {
			return 4000 * mib, 400 * mib, true
		}
		return 4000 * mib, 3000 * mib, true
	}
	guardEvery = 200 * time.Millisecond
	oldG := guardGrowthMin
	guardGrowthMin = 4 * mib // the helper adds 8 MiB per 300 ms, less than 64 MB per two 200 ms samples
	t.Cleanup(func() { guardMachine, guardEvery, guardGrowthMin = oldM, oldE, oldG })
	srv := httptest.NewServer(newFakeStudio().handler())
	t.Cleanup(srv.Close)
	app := testApp(t, srv, 16)
	out := &syncBuf{}
	app.ui.out = out
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	done := make(chan struct{})
	t.Cleanup(func() {
		cancel()
		<-done
		app.guard.mu.Lock()
		defer app.guard.mu.Unlock()
		for _, tree := range app.guard.trees {
			tree.w.kill()
			tree.w.release()
		}
	})
	go func() { defer close(done); app.guard.loop(ctx) }()
	return app, out, ctx, pressure
}

func exitFrame(app *App, id string) map[string]any {
	for _, f := range frames(app) {
		if f["t"] == "exit" && f["jobId"] == id {
			return f
		}
	}
	return nil
}

// The helper allocates at most 128 MiB. No process creates another helper.
func memoryHelperScript(t *testing.T, background bool) string {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	script := "$env:GENKIAI_GUARD_MEMORY_HELPER='1'\n"
	quoted := "'" + strings.ReplaceAll(exe, "'", "''") + "'"
	if background {
		return script + "Start-Process -FilePath " + quoted + " -ArgumentList '-test.run=^TestGuardMemoryHelper$' -WindowStyle Hidden\n"
	}
	return script + "& " + quoted + " '-test.run=^TestGuardMemoryHelper$'\n"
}

func TestGuardStopsGrowingWindowsJob(t *testing.T) {
	app, out, ctx, pressure := guardWindowsApp(t)
	pressure.Store(true)
	app.runner.enqueue(&JobSpec{ID: "growing-job", Script: memoryHelperScript(t, false), TimeoutMs: 20_000})
	job := <-app.runner.queue
	start := time.Now()
	app.runner.runJob(ctx, job)
	ex := exitFrame(app, job.ID)
	if ex == nil || time.Since(start) > 15*time.Second || ex["signal"] != "SIGKILL" || !strings.Contains(str2(ex["error"]), "90 % in use and this job's memory keeps growing") {
		t.Fatalf("exit frame %v, elapsed %s\n%s", ex, time.Since(start), out)
	}
	if s, _, _, _, _ := job.snapshot(); s != "killed" {
		t.Fatalf("state %q", s)
	}
	waitGuardEmpty(t, app)
	t.Logf("stopped after %s:\n%s", time.Since(start).Round(time.Millisecond), out)
}

func TestGuardStopsGrowingWindowsBackgroundJob(t *testing.T) {
	app, out, ctx, pressure := guardWindowsApp(t)
	app.runner.enqueue(&JobSpec{ID: "leaves-memory", Script: memoryHelperScript(t, true), TimeoutMs: 20_000})
	job := <-app.runner.queue
	app.runner.runJob(ctx, job)
	if s, _, _, _, _ := job.snapshot(); s != "done" {
		t.Fatalf("state %q (the shell itself exits 0)\n%s", s, out)
	}
	pressure.Store(true)
	waitGuardEmpty(t, app)
	gf := guardFrames(app)
	if len(gf) != 1 || gf[0]["jobId"] != job.ID || !strings.Contains(str2(gf[0]["reason"]), "memory keeps growing") {
		t.Fatalf("guard frames %v\n%s", gf, out)
	}
}

// The watch reads the job object: processes and their private bytes; the machine's memory is there too.
func TestWinWatchReadsTheJobObject(t *testing.T) {
	withLimits(t, treeLimits{memory: 256 * mib})
	tree, _ := startTree(t, "cmd", "/d", "/c", "start /b ping -n 30 127.0.0.1 & ping -n 30 127.0.0.1")
	w := watchOf(tree)
	if w == nil {
		t.Fatal("no watch")
	}
	defer w.release()
	var u treeUse
	for end := time.Now().Add(5 * time.Second); time.Now().Before(end); time.Sleep(100 * time.Millisecond) {
		if u, _ = w.sample(); u.procs >= 3 {
			break
		}
	}
	if u.procs < 3 || u.mem == 0 {
		t.Fatalf("sample %+v", u)
	}
	w.kill()
	if u, _ := w.sample(); u.procs != 0 {
		// TerminateJobObject is synchronous for the job's accounting
		time.Sleep(500 * time.Millisecond)
		if u, _ = w.sample(); u.procs != 0 {
			t.Fatalf("after kill %+v", u)
		}
	}
	if total, avail, ok := machineMemory(); !ok || avail == 0 || avail > total {
		t.Fatalf("machineMemory %d %d %v", total, avail, ok)
	}
}

func waitGuardEmpty(t *testing.T, app *App) {
	t.Helper()
	for end := time.Now().Add(10 * time.Second); time.Now().Before(end); time.Sleep(100 * time.Millisecond) {
		app.guard.mu.Lock()
		n := len(app.guard.trees)
		app.guard.mu.Unlock()
		if n == 0 {
			return
		}
	}
	t.Fatal("the guard still watches a tree that should be gone")
}

func str2(v any) string {
	s, _ := v.(string)
	return s
}
