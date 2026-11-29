//go:build !windows

package main

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// The real loop on this machine: sh job → files → out/err pumps → exit frame → artifact parts → done frame.

func runOne(t *testing.T, fs *fakeStudio, spec *JobSpec) (*App, []map[string]any) {
	t.Helper()
	srv := httptest.NewServer(fs.handler())
	t.Cleanup(srv.Close)
	app := testApp(t, srv, 16)
	app.runner.enqueue(spec)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	done := make(chan struct{})
	go func() {
		job := <-app.runner.queue
		app.runner.runJob(ctx, job)
		close(done)
	}()
	select {
	case <-done:
	case <-ctx.Done():
		t.Fatal("job did not finish")
	}
	return app, frames(app)
}

func TestRunJobFullLoop(t *testing.T) {
	fs := newFakeStudio()
	fs.files["j10/input.txt"] = []byte("from studio\n")
	spec := &JobSpec{ID: "j10", Shell: "sh", Script: "cat input.txt\necho line two\necho oops >&2\nprintf 'ARTIFACT-DATA-12345' > result.bin\nmkdir -p sub; echo deep > sub/notes.txt\necho \"$GENKIAI_JOB_ID $MY_VAR\"\nexit 3\n",
		Env: map[string]string{"MY_VAR": "v1"}, TimeoutMs: 10000, Files: []string{"input.txt"}, Artifacts: []string{"*.bin", "sub/*.txt", "missing-*.zip"}}
	app, fr := runOne(t, fs, spec)
	if got := frameTypes(fr); got != "start,exit,done" {
		t.Fatalf("frames %s", got)
	}
	exit := fr[1]
	if exit["code"] != float64(3) || exit["signal"] != nil || exit["error"] != nil {
		t.Fatalf("exit frame %+v", exit)
	}
	if got := fs.outOf("j10/out"); got != "from studio\nline two\nj10 v1\n" {
		t.Fatalf("stdout %q", got)
	}
	if got := fs.outOf("j10/err"); got != "oops\n" {
		t.Fatalf("stderr %q", got)
	}
	data, done := fs.partsOf("j10/result.bin")
	if !done || string(data) != "ARTIFACT-DATA-12345" {
		t.Fatalf("artifact %q done=%v", data, done)
	}
	if notes, done := fs.partsOf("j10/notes.txt"); !done || string(notes) != "deep\n" {
		t.Fatalf("notes %q", notes)
	}
	raw, _ := json.Marshal(fr[2]["artifacts"])
	if string(raw) != `["result.bin","notes.txt"]` {
		t.Fatalf("done artifacts %s", raw)
	}
	job := app.runner.get("j10")
	if s, code, _, _, last := job.snapshot(); s != "failed" || code == nil || *code != 3 || (last != "j10 v1" && last != "oops") {
		t.Fatalf("job %s %v %q", s, code, last)
	}
	if len(app.runner.statusJobs()) != 0 {
		t.Fatal("finished job still in the heartbeat")
	}
	hello := helloOf(t, app)
	if exit := checkHelloExit(t, app, hello, "j10", "failed"); len(hello) != 1 || exit["code"] != float64(3) || exit["signal"] != nil {
		t.Fatalf("hello %+v", hello)
	}
}

// A job that ends while the control connection is down: the next hello carries its exit (Studio settles it from there
// instead of marking it lost); a job still queued is listed without one.
func TestHelloListsJobFinishedOffline(t *testing.T) {
	fs := newFakeStudio()
	app, fr := runOne(t, fs, &JobSpec{ID: "j15", Shell: "sh", Script: "echo ok\n", TimeoutMs: 10000})
	if got := frameTypes(fr); got != "start,exit,done" {
		t.Fatalf("frames %s", got)
	}
	app.runner.enqueue(&JobSpec{ID: "j16", Shell: "sh", Script: "echo later"})
	hello := helloOf(t, app)
	if len(hello) != 2 || hello[0]["id"] != "j15" || hello[1]["id"] != "j16" {
		t.Fatalf("hello %+v", hello)
	}
	if exit := checkHelloExit(t, app, hello, "j15", "done"); exit["code"] != float64(0) || exit["signal"] != nil || exit["error"] != nil {
		t.Fatalf("done exit %+v", exit)
	}
	if _, has := hello[1]["exit"]; hello[1]["state"] != "queued" || has {
		t.Fatalf("queued entry %+v", hello[1])
	}
}

func TestRunJobTimeout(t *testing.T) {
	fs := newFakeStudio()
	t0 := time.Now()
	app, fr := runOne(t, fs, &JobSpec{ID: "j11", Shell: "sh", Script: "echo started\nsleep 30\necho never\n", TimeoutMs: 500})
	if time.Since(t0) > 10*time.Second {
		t.Fatalf("timeout took %s", time.Since(t0))
	}
	if got := frameTypes(fr); got != "start,exit,done" {
		t.Fatalf("frames %s", got)
	}
	if fr[1]["signal"] != "timeout" || fr[1]["code"] != nil {
		t.Fatalf("exit frame %+v", fr[1])
	}
	if got := fs.outOf("j11/out"); got != "started\n" {
		t.Fatalf("stdout %q", got)
	}
	checkHelloExit(t, app, helloOf(t, app), "j11", "timeout")
}

func TestRunJobSignalTerm(t *testing.T) {
	fs := newFakeStudio()
	srv := httptest.NewServer(fs.handler())
	defer srv.Close()
	app := testApp(t, srv, 16)
	// a child that spawns its own child: the whole group must go
	app.runner.enqueue(&JobSpec{ID: "j12", Shell: "sh", Script: "sleep 40 &\necho $! > child.pid\nsleep 40\n", TimeoutMs: 60000, Cwd: filepath.Join(t.TempDir(), "cwd")})
	done := make(chan struct{})
	go func() {
		app.runner.runJob(context.Background(), <-app.runner.queue)
		close(done)
	}()
	job := app.runner.get("j12")
	deadline := time.Now().Add(5 * time.Second)
	for {
		if s, _, _, _, _ := job.snapshot(); s == "running" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("job never ran")
		}
		time.Sleep(20 * time.Millisecond)
	}
	time.Sleep(300 * time.Millisecond)
	if e := entryOf(helloOf(t, app), "j12"); e == nil || e["state"] != "running" || e["exit"] != nil {
		t.Fatalf("running job in hello %+v", e)
	}
	app.runner.signal("j12", "term")
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("term did not end the job")
	}
	fr := frames(app)
	if fr[1]["signal"] != "SIGTERM" {
		t.Fatalf("exit frame %+v", fr[1])
	}
	if exit := checkHelloExit(t, app, helloOf(t, app), "j12", "killed"); exit["signal"] != "SIGTERM" || exit["code"] != nil {
		t.Fatalf("killed exit %+v", exit)
	}
	pid, _ := os.ReadFile(filepath.Join(job.workdir, "child.pid"))
	if p := strings.TrimSpace(string(pid)); p != "" {
		time.Sleep(200 * time.Millisecond)
		if _, err := os.Stat("/proc/" + p); err == nil { // linux only; darwin has no /proc
			t.Fatalf("grandchild %s still alive", p)
		}
	}
}

// review #13 finding 2: `signal term` → the shell exits at once and the job moves on (uploading / killed) while a child
// that ignores SIGTERM waits out the grace. Program exit or revocation in that window must still end the child before
// stopAll returns (main then calls os.Exit, which would drop the pending SIGKILL).
func TestStopAllDuringTermGraceEndsTheSurvivor(t *testing.T) {
	fs := newFakeStudio()
	srv := httptest.NewServer(fs.handler())
	defer srv.Close()
	app := testApp(t, srv, 16)
	app.runner.enqueue(&JobSpec{ID: "j14", Shell: "sh", Script: "(trap \"\" TERM; exec sleep 30) &\necho $! > child.pid\nwait\n", TimeoutMs: 60000, Cwd: filepath.Join(t.TempDir(), "cwd")})
	done := make(chan struct{})
	go func() {
		app.runner.runJob(context.Background(), <-app.runner.queue)
		close(done)
	}()
	job := app.runner.get("j14")
	deadline := time.Now().Add(5 * time.Second)
	for {
		if s, _, _, _, _ := job.snapshot(); s == "running" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("job never ran")
		}
		time.Sleep(20 * time.Millisecond)
	}
	child := readPid(t, filepath.Join(job.workdir, "child.pid"))
	waitComm(t, child, "sleep")
	app.runner.signal("j14", "term")
	deadline = time.Now().Add(3 * time.Second)
	for {
		if s, _, _, _, _ := job.snapshot(); s != "running" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the shell did not exit on SIGTERM")
		}
		time.Sleep(20 * time.Millisecond)
	}
	if !alive(child) {
		t.Fatal("the child should still be in its grace period here")
	}
	app.runner.stopAll("test")
	if !waitGone(child, time.Now().Add(500*time.Millisecond)) {
		t.Fatalf("child %d outlived stopAll", child)
	}
	<-done
}

func TestSignalQueuedJobIsCancelled(t *testing.T) {
	fs := newFakeStudio()
	srv := httptest.NewServer(fs.handler())
	defer srv.Close()
	app := testApp(t, srv, 16)
	app.runner.enqueue(&JobSpec{ID: "j13", Shell: "sh", Script: "echo x"})
	app.runner.signal("j13", "term")
	fr := frames(app)
	if got := frameTypes(fr); got != "exit,done" || fr[0]["signal"] != "SIGTERM" {
		t.Fatalf("frames %s %+v", got, fr)
	}
	job := <-app.runner.queue
	if !job.cancel {
		t.Fatal("not marked cancelled")
	}
}

// checkNeverStarted: the script did not run, the job is killed locally, and Studio got exactly one exit and no start.
func checkNeverStarted(t *testing.T, app *App, id, marker string, signal any) {
	t.Helper()
	time.Sleep(300 * time.Millisecond)
	if _, err := os.Stat(marker); err == nil {
		t.Fatal("the script ran after the stop")
	}
	job := app.runner.get(id)
	if s, code, _, _, _ := job.snapshot(); s != "killed" || code != nil {
		t.Fatalf("local state %s %v", s, code)
	}
	fr := frames(app)
	if got := frameTypes(fr); got != "exit,done" {
		t.Fatalf("frames %s %+v", got, fr)
	}
	if fr[0]["jobId"] != id || fr[0]["code"] != nil || fr[0]["signal"] != signal || fr[0]["error"] != "cancelled before it started" {
		t.Fatalf("exit frame %+v", fr[0])
	}
	if _, err := os.Stat(job.dir); !os.IsNotExist(err) {
		t.Fatalf("job dir left behind: %v", err)
	}
}

// A stop while an input file is still downloading cuts the download short; the script never runs.
func TestStopDuringDownloadNeverStarts(t *testing.T) {
	for _, how := range []string{"signal", "stopAll"} {
		t.Run(how, func(t *testing.T) {
			fs := newFakeStudio()
			fs.files["j20/input.txt"] = []byte("data\n")
			arrived := make(chan struct{}, 1)
			release := make(chan struct{})
			var releaseOnce sync.Once
			fs.onFile = func(string) {
				select {
				case arrived <- struct{}{}:
				default:
				}
				<-release // Studio holds the download until the test lets it go
			}
			srv := httptest.NewServer(fs.handler())
			defer srv.Close()
			defer releaseOnce.Do(func() { close(release) }) // before srv.Close, which waits for the held handler
			app := testApp(t, srv, 16)
			marker := filepath.Join(t.TempDir(), "ran.marker")
			app.runner.enqueue(&JobSpec{ID: "j20", Shell: "sh", Script: "touch '" + marker + "'\n", TimeoutMs: 10000, Files: []string{"input.txt"}})
			done := make(chan struct{})
			go func() {
				app.runner.runJob(context.Background(), <-app.runner.queue)
				close(done)
			}()
			select {
			case <-arrived:
			case <-time.After(5 * time.Second):
				t.Fatal("the download never reached Studio")
			}
			if s, _, _, _, _ := app.runner.get("j20").snapshot(); s != "queued" {
				t.Fatalf("state during the download %s", s)
			}
			var wantSignal any
			if how == "signal" {
				app.runner.signal("j20", "term")
				wantSignal = "SIGTERM"
			} else {
				app.runner.stopAll("test")
			}
			select {
			case <-done: // aborted without waiting for Studio's answer
			case <-time.After(5 * time.Second):
				t.Error("the stop did not abort the download")
			}
			releaseOnce.Do(func() { close(release) })
			select {
			case <-done:
			case <-time.After(5 * time.Second):
				t.Fatal("runJob did not return")
			}
			checkNeverStarted(t, app, "j20", marker, wantSignal)
		})
	}
}

// A stop while a failed download waits for its next try ends the wait at once; the script never runs.
func TestStopDuringDownloadRetryNeverStarts(t *testing.T) {
	for _, how := range []string{"signal", "stopAll"} {
		t.Run(how, func(t *testing.T) {
			clock := useFakeClock(t)
			fs := newFakeStudio()
			fs.files["j23/input.txt"] = []byte("data\n")
			fs.failFile["j23/input.txt"] = 1 << 30 // Studio keeps answering 503
			srv := httptest.NewServer(fs.handler())
			defer srv.Close()
			app := testApp(t, srv, 16)
			// the stop arrives during the first wait (it cancels the job's context); the wait then ends cut short
			waiting := make(chan struct{}, 1)
			clock.onWait = func(n int, d time.Duration) bool {
				if n == 1 {
					if how == "signal" {
						app.runner.signal("j23", "term")
					} else {
						app.runner.stopAll("test")
					}
					select {
					case waiting <- struct{}{}:
					default:
					}
				}
				return false
			}
			marker := filepath.Join(t.TempDir(), "ran.marker")
			app.runner.enqueue(&JobSpec{ID: "j23", Shell: "sh", Script: "touch '" + marker + "'\n", TimeoutMs: 10000, Files: []string{"input.txt"}})
			done := make(chan struct{})
			go func() {
				app.runner.runJob(context.Background(), <-app.runner.queue)
				close(done)
			}()
			select {
			case <-waiting:
			case <-time.After(5 * time.Second):
				t.Fatal("the download never waited for a retry")
			}
			select {
			case <-done:
			case <-time.After(5 * time.Second):
				t.Fatal("runJob did not return")
			}
			var wantSignal any
			if how == "signal" {
				wantSignal = "SIGTERM"
			}
			checkNeverStarted(t, app, "j23", marker, wantSignal)
			if waits := clock.Waits(); len(waits) != 1 || waits[0] != time.Second {
				t.Fatalf("waits %v", waits)
			}
		})
	}
}

// A stop that is reported while the last download completes anyway (its abort came too late): the check under job.mu
// right before Start still keeps the process from existing.
func TestStopAfterDownloadNeverStarts(t *testing.T) {
	fs := newFakeStudio()
	fs.files["j21/input.txt"] = []byte("data\n")
	srv := httptest.NewServer(fs.handler())
	defer srv.Close()
	app := testApp(t, srv, 16)
	fs.onFile = func(string) {
		job := app.runner.get("j21")
		job.mu.Lock()
		job.cancel = true // what signal() does to a queued job, without the abort
		job.mu.Unlock()
		app.runner.finish(job, "killed", nil, "SIGTERM", "cancelled before it started")
	}
	marker := filepath.Join(t.TempDir(), "ran.marker")
	app.runner.enqueue(&JobSpec{ID: "j21", Shell: "sh", Script: "touch '" + marker + "'\n", TimeoutMs: 10000, Files: []string{"input.txt"}})
	done := make(chan struct{})
	go func() {
		app.runner.runJob(context.Background(), <-app.runner.queue)
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("runJob did not return")
	}
	checkNeverStarted(t, app, "j21", marker, "SIGTERM")
}

func TestBadShellFailsCleanly(t *testing.T) {
	fs := newFakeStudio()
	_, fr := runOne(t, fs, &JobSpec{ID: "j14", Shell: "fish", Script: "echo x"})
	if got := frameTypes(fr); got != "exit,done" || fr[0]["code"] != nil || !strings.Contains(fr[0]["error"].(string), "unknown shell") {
		t.Fatalf("frames %s %+v", got, fr)
	}
}
