package main

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// The guard's rules use fake memory samples.

// TestGuardMemoryHelper is a subprocess entry point for platform integration tests.
// It allocates at most 128 MiB and exits in under 12 seconds without guard intervention.
func TestGuardMemoryHelper(t *testing.T) {
	if os.Getenv("GENKIAI_GUARD_MEMORY_HELPER") != "1" {
		t.Skip("subprocess helper")
	}
	time.Sleep(time.Second) // Let the parent shell exit in the background-job test.
	var blocks [][]byte
	for i := 0; i < 16; i++ {
		b := make([]byte, 8*mib)
		for j := 0; j < len(b); j += 4096 {
			b[j] = 1
		}
		blocks = append(blocks, b)
		time.Sleep(300 * time.Millisecond)
	}
	time.Sleep(5 * time.Second)
	runtime.KeepAlive(blocks)
}

func TestJobMemoryLimitIsNinetyPercent(t *testing.T) {
	if got := jobMemoryLimit(4000 * mib); got != 3600*mib {
		t.Fatalf("limit %d, want %d", got, 3600*mib)
	}
}

type fakeWatch struct {
	mu       sync.Mutex
	u        treeUse
	killed   int
	released bool
	fail     bool
}

func (f *fakeWatch) set(procs int, mem uint64) {
	f.mu.Lock()
	f.u = treeUse{procs: procs, mem: mem}
	f.mu.Unlock()
}

func (f *fakeWatch) sample() (treeUse, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.u, !f.fail
}

func (f *fakeWatch) kill() {
	f.mu.Lock()
	f.killed++
	f.u = treeUse{}
	f.mu.Unlock()
}

func (f *fakeWatch) release() {
	f.mu.Lock()
	f.released = true
	f.mu.Unlock()
}

const mib = 1 << 20

// guardApp: a limit of 1000 MB per job on a 4000 MB machine with 3000 MB free; the console lines go
// to the returned buffer.
func guardApp(t *testing.T) (*App, *syncBuf, *[2]uint64) {
	t.Helper()
	srv := httptest.NewServer(http.NotFoundHandler())
	t.Cleanup(srv.Close)
	app := testApp(t, srv, 16)
	out := &syncBuf{}
	app.ui.out = out
	mem := &[2]uint64{4000 * mib, 3000 * mib}
	oldL, oldM := guardLimitsOf, guardMachine
	guardLimitsOf = func() guardLimits { return guardLimits{memory: 1000 * mib} }
	guardMachine = func() (uint64, uint64, bool) { return mem[0], mem[1], true }
	t.Cleanup(func() { guardLimitsOf, guardMachine = oldL, oldM })
	return app, out, mem
}

func runningJob(id string) *Job { return &Job{ID: id, Kind: "run", State: "running"} }

func guardFrames(app *App) []map[string]any {
	var out []map[string]any
	for _, f := range frames(app) {
		if f["t"] == "guard" {
			out = append(out, f)
		}
	}
	return out
}

func TestGuardDoesNotLimitProcessCount(t *testing.T) {
	app, out, _ := guardApp(t)
	job, w := runningJob("job-procs"), &fakeWatch{}
	app.guard.add(job, w)
	for _, n := range []int{10, 256, 1000, 10000} {
		w.set(n, 60*mib)
		app.guard.check()
	}
	if w.killed != 0 || job.killer != "" || out.String() != "" {
		t.Fatalf("process count affected guard: killed %d, console %s", w.killed, out)
	}
}

func TestGuardStopsGrowingMemoryAtNinetyPercent(t *testing.T) {
	app, out, mem := guardApp(t)
	job, w := runningJob("job-growing"), &fakeWatch{}
	app.guard.add(job, w)
	mem[1] = 401 * mib // Just below 90 % use.
	for _, mb := range []uint64{50, 90, 130} {
		w.set(1, mb*mib)
		app.guard.check()
	}
	if w.killed != 0 {
		t.Fatal("stopped below 90 % machine use")
	}
	mem[1] = 400 * mib
	w.set(1, 170*mib)
	app.guard.check()
	if w.killed != 1 || job.killer != "guard" || !strings.Contains(job.guardWhy, "90 % in use") || !strings.Contains(job.guardWhy, "up 80 MB to 170 MB") {
		t.Fatalf("killed %d killer %q why %q", w.killed, job.killer, job.guardWhy)
	}
	f := guardFrames(app)
	if len(f) != 1 || f[0]["level"] != "stop" || f[0]["jobId"] != job.ID || f[0]["procs"] != float64(1) {
		t.Fatalf("guard frames %v", f)
	}
	// The same sample also warns about the machine. Studio keeps the last event of a host: the stop goes out last.
	warn, stop := strings.Index(out.String(), "warning — this machine"), strings.Index(out.String(), "memory keeps growing")
	if warn < 0 || stop < 0 || warn > stop {
		t.Fatalf("console (want the machine warning before the stop): %s", out)
	}
	w.set(1, 210*mib)
	app.guard.check()
	if w.killed != 1 {
		t.Fatal("stopped twice")
	}
}

func TestGuardRequiresConsecutiveMemoryGrowth(t *testing.T) {
	for _, failSample := range []bool{false, true} {
		t.Run(strconv.FormatBool(failSample), func(t *testing.T) {
			app, _, mem := guardApp(t)
			mem[1] = 400 * mib
			job, w := runningJob("growth-reset"), &fakeWatch{}
			app.guard.add(job, w)
			for _, mb := range []uint64{100, 140, 140, 180} {
				w.set(1, mb*mib)
				app.guard.check()
			}
			w.fail = failSample
			w.set(1, 100*mib)
			app.guard.check()
			w.fail = false
			for _, mb := range []uint64{100, 140} {
				w.set(1, mb*mib)
				app.guard.check()
			}
			if w.killed != 0 {
				t.Fatal("a flat, falling or failed sample did not reset growth")
			}
			w.set(1, 180*mib)
			app.guard.check()
			if w.killed != 1 {
				t.Fatal("two consecutive increases did not stop the job")
			}
		})
	}
}

// Only the last two increases count, and together they must reach guardGrowthMin (64 MB).
func TestGuardIgnoresSmallMemoryGrowth(t *testing.T) {
	app, _, mem := guardApp(t)
	mem[1] = 400 * mib
	job, w := runningJob("small-growth"), &fakeWatch{}
	app.guard.add(job, w)
	m := uint64(100 * mib)
	for i := 0; i < 30; i++ { // 30 MB in 1 MB steps
		m += mib
		w.set(1, m)
		app.guard.check()
	}
	if w.killed != 0 {
		t.Fatal("stopped a job that grows by 1 MB per sample")
	}
	for _, step := range []uint64{mib, 63*mib - 1} { // together 1 byte short of 64 MB
		m += step
		w.set(1, m)
		app.guard.check()
	}
	if w.killed != 0 {
		t.Fatal("stopped below 64 MB of growth over the last two increases")
	}
	m += 2 * mib // the last two increases are now 63 MB - 1 B and 2 MB
	w.set(1, m)
	app.guard.check()
	if w.killed != 1 {
		t.Fatal("did not stop at 64 MB of growth over the last two increases")
	}
}

func TestGuardStopsAtTheMemoryLimitOnTheSecondSample(t *testing.T) {
	app, _, _ := guardApp(t)
	job, w := runningJob("job-mem"), &fakeWatch{}
	app.guard.add(job, w)
	for _, mb := range []uint64{1000, 960, 1000} { // a dip below the limit starts the count again
		w.set(3, mb*mib)
		app.guard.check()
	}
	if w.killed != 0 {
		t.Fatal("stopped on single samples")
	}
	w.set(3, 1010*mib)
	app.guard.check()
	if w.killed != 1 || !strings.Contains(job.guardWhy, "1010 MB of memory (limit 1000 MB)") {
		t.Fatalf("killed %d why %q", w.killed, job.guardWhy)
	}
}

func TestGuardWarnsOnceAtHalfALimit(t *testing.T) {
	app, out, _ := guardApp(t)
	job, w := runningJob("job-half"), &fakeWatch{}
	app.guard.add(job, w)
	w.set(5, 500*mib)
	app.guard.check()
	app.guard.check()
	if w.killed != 0 || strings.Count(out.String(), "warning — job "+shortID("job-half")+": 5 processes") != 1 {
		t.Fatalf("console:\n%s", out)
	}
	if len(guardFrames(app)) != 0 {
		t.Fatal("a warning was kept for the next connection (only stops are)")
	}
}

// What the shell left running is watched until it is gone; then the watch lets go of it.
func TestGuardFollowsWhatTheShellLeft(t *testing.T) {
	app, _, _ := guardApp(t)
	job, w := &Job{ID: "job-left", Kind: "run", State: "done"}, &fakeWatch{}
	app.guard.add(job, w)
	app.guard.ended("job-left")
	w.set(2, 10*mib)
	app.guard.check()
	if w.released || len(app.guard.trees) != 1 {
		t.Fatal("let go while processes were left")
	}
	w.set(10, 1000*mib)
	app.guard.check()
	app.guard.check()
	if w.killed != 1 || job.killer != "" {
		t.Fatalf("leftovers: killed %d, killer %q (the job has ended: its state is not touched)", w.killed, job.killer)
	}
	app.guard.check()
	if !w.released || len(app.guard.trees) != 0 {
		t.Fatal("still watching an empty tree")
	}
}

func TestGuardOnAMachineOutOfMemory(t *testing.T) {
	app, out, mem := guardApp(t)
	small, ws := runningJob("job-small"), &fakeWatch{}
	big, wb := &Job{ID: "job-big", Kind: "run", State: "done"}, &fakeWatch{}
	app.guard.add(small, ws)
	app.guard.add(big, wb)
	app.guard.ended("job-big")
	ws.set(1, 100*mib)
	wb.set(4, 900*mib) // more than a fifth of 4000 MB
	mem[1] = 100 * mib // 2.5 % free
	app.guard.check()
	app.guard.check()
	if wb.killed+ws.killed != 0 {
		t.Fatal("stopped before three samples")
	}
	app.guard.check()
	if wb.killed != 1 || ws.killed != 0 {
		t.Fatalf("big killed %d, small killed %d (the one that holds the most goes)", wb.killed, ws.killed)
	}
	if strings.Count(out.String(), "warning — this machine: the machine's memory is 97 % in use") != 1 || !strings.Contains(out.String(), "the machine was out of memory (97 % in use) and this job held 900 MB") {
		t.Fatalf("console:\n%s", out)
	}
	// memory short again, and what is left is small: not this program's doing, so nothing is stopped
	wb.set(0, 0)
	for i := 0; i < 4; i++ {
		app.guard.check()
	}
	if ws.killed != 0 {
		t.Fatal("stopped a small job for a machine that is short of memory anyway")
	}
	if app.guard.memLoad() != 97 {
		t.Fatalf("memLoad %d", app.guard.memLoad())
	}
}

func TestParseStat(t *testing.T) {
	state, pgrp, rss, ok := parseStat("4242 (my (odd) name) S 1 4240 4240 0 -1 4194560 100 0 0 0 1 2 0 0 20 0 1 0 12345 1000000 321 18446744073709551615 0 0 0 0 0 0 0 0 0 0 0 0 17 3 0 0 0 0 0")
	if !ok || state != "S" || pgrp != 4240 || rss != 321 {
		t.Fatalf("parseStat = %q %d %d %v", state, pgrp, rss, ok)
	}
	if _, _, _, ok := parseStat("garbage"); ok {
		t.Fatal("garbage parsed")
	}
}

func TestGroupUsageAndMemInfo(t *testing.T) {
	root := t.TempDir()
	stat := func(pid, state string, pgrp, rss int) {
		dir := filepath.Join(root, pid)
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		line := pid + " (sh) " + state + " 1 " + strconv.Itoa(pgrp) + " " + strconv.Itoa(pgrp) + " 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 1000 " + strconv.Itoa(rss) + " 0\n"
		if err := os.WriteFile(filepath.Join(dir, "stat"), []byte(line), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	stat("100", "S", 100, 10)
	stat("101", "R", 100, 5)
	stat("102", "Z", 100, 0) // a zombie: not counted
	stat("200", "S", 200, 99)
	if err := os.MkdirAll(filepath.Join(root, "self"), 0o755); err != nil {
		t.Fatal(err)
	}
	u, ok := groupUsage(root, 100)
	if !ok || u.procs != 2 || u.mem != 15*uint64(os.Getpagesize()) {
		t.Fatalf("groupUsage = %+v %v", u, ok)
	}
	if err := os.WriteFile(filepath.Join(root, "meminfo"), []byte("MemTotal:        8000000 kB\nMemFree:          100000 kB\nMemAvailable:    2000000 kB\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if total, avail, ok := memInfo(root); !ok || total != 8000000*1024 || avail != 2000000*1024 {
		t.Fatalf("memInfo = %d %d %v", total, avail, ok)
	}
}
