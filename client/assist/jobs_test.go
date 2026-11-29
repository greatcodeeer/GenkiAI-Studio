package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"
)

// fakeStudio implements the data-plane semantics of client/server/src/remote-assist/manager.ts that the Go side
// depends on: out offsets (off == seen append; off < seen tail only; off > seen → reply seen) and strict part order.
type fakeStudio struct {
	mu       sync.Mutex
	out      map[string]*bytes.Buffer                   // "<job>/<fd>"
	failNext map[string]int                             // "<job>/<fd>" → how many posts to answer 500
	failFile map[string]int                             // "<job>/<name>" → how many downloads to answer 503
	parts    map[string]*partState                      // "<job>/<name>"
	files    map[string][]byte                          // "<job>/<name>"
	trick    func(key string, part, of int) (int, bool) // optional: (expected, true) to answer 409 out_of_order
	onFile   func(key string)                           // optional: runs (unlocked) before a file download is answered
	reset    bool                                       // simulate Studio restart: drop all out buffers once
	posts    []string
}

type partState struct {
	next int
	buf  bytes.Buffer
	done bool
	of   int
}

func newFakeStudio() *fakeStudio {
	return &fakeStudio{out: map[string]*bytes.Buffer{}, failNext: map[string]int{}, failFile: map[string]int{}, parts: map[string]*partState{}, files: map[string][]byte{}}
}

func (f *fakeStudio) handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/remote-assist/jobs/", func(w http.ResponseWriter, r *http.Request) {
		rest := strings.TrimPrefix(r.URL.Path, "/remote-assist/jobs/")
		seg := strings.SplitN(rest, "/", 3)
		if len(seg) < 2 {
			http.NotFound(w, r)
			return
		}
		job := seg[0]
		if r.Header.Get("Authorization") != "Bearer tok" {
			writeErr(w, 401, "bad_token", "")
			return
		}
		switch {
		case seg[1] == "out" && r.Method == http.MethodPost:
			fd := r.URL.Query().Get("fd")
			if fd == "1" {
				fd = "out"
			} else if fd == "2" {
				fd = "err"
			}
			off, _ := strconv.ParseInt(r.URL.Query().Get("off"), 10, 64)
			body, _ := io.ReadAll(r.Body)
			f.mu.Lock()
			defer f.mu.Unlock()
			key := job + "/" + fd
			f.posts = append(f.posts, fmt.Sprintf("%s@%d+%d", key, off, len(body)))
			if f.failNext[key] > 0 {
				f.failNext[key]--
				writeErr(w, 500, "boom", "")
				return
			}
			if f.reset {
				f.reset = false
				f.out = map[string]*bytes.Buffer{}
			}
			buf := f.out[key]
			if buf == nil {
				buf = &bytes.Buffer{}
				f.out[key] = buf
			}
			seen := int64(buf.Len())
			switch {
			case off == seen:
				buf.Write(body)
			case off < seen:
				if off+int64(len(body)) > seen {
					buf.Write(body[seen-off:])
				}
			}
			o, e := f.out[job+"/out"], f.out[job+"/err"]
			so, se := 0, 0
			if o != nil {
				so = o.Len()
			}
			if e != nil {
				se = e.Len()
			}
			writeJSON(w, 200, map[string]any{"seen": map[string]int{"out": so, "err": se}})
		case seg[1] == "files" && len(seg) == 3 && r.Method == http.MethodGet:
			if f.onFile != nil {
				f.onFile(job + "/" + seg[2])
			}
			f.mu.Lock()
			key := job + "/" + seg[2]
			data, ok := f.files[key]
			fail := f.failFile[key] > 0
			if fail {
				f.failFile[key]--
			}
			f.mu.Unlock()
			if fail {
				writeErr(w, 503, "busy", "")
				return
			}
			if !ok {
				writeErr(w, 404, "no_file", "")
				return
			}
			w.Write(data)
		case seg[1] == "artifacts" && len(seg) == 3 && r.Method == http.MethodPut:
			f.acceptPart(w, r, job+"/"+seg[2])
		default:
			http.NotFound(w, r)
		}
	})
	mux.HandleFunc("/remote-assist/shots/", func(w http.ResponseWriter, r *http.Request) {
		id := strings.TrimPrefix(r.URL.Path, "/remote-assist/shots/")
		name := r.URL.Query().Get("name")
		if name == "" {
			name = "screen-x.png"
		}
		f.acceptPart(w, r, id+"/"+name)
	})
	return mux
}

func (f *fakeStudio) acceptPart(w http.ResponseWriter, r *http.Request, key string) {
	part, _ := strconv.Atoi(r.URL.Query().Get("part"))
	of, _ := strconv.Atoi(r.URL.Query().Get("of"))
	body, _ := io.ReadAll(r.Body)
	f.mu.Lock()
	defer f.mu.Unlock()
	if part < 1 || of < 1 || part > of {
		writeErr(w, 400, "bad_part", "")
		return
	}
	st := f.parts[key]
	if st == nil {
		st = &partState{next: 1, of: of}
		f.parts[key] = st
	}
	if st.done {
		writeErr(w, 409, "artifact_exists", "")
		return
	}
	if f.trick != nil {
		if exp, ok := f.trick(key, part, of); ok {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(409)
			json.NewEncoder(w).Encode(map[string]any{"code": "out_of_order", "message": "x", "expected": exp})
			return
		}
	}
	if part != st.next {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(409)
		json.NewEncoder(w).Encode(map[string]any{"code": "out_of_order", "message": "x", "expected": st.next})
		return
	}
	st.buf.Write(body)
	st.next++
	done := part == of
	st.done = done
	name := key[strings.LastIndex(key, "/")+1:]
	writeJSON(w, 200, map[string]any{"ok": true, "received": part, "done": done, "name": name})
}

func writeErr(w http.ResponseWriter, status int, code, msg string) {
	writeJSON(w, status, map[string]any{"code": code, "message": msg})
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func (f *fakeStudio) outOf(key string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	if b := f.out[key]; b != nil {
		return b.String()
	}
	return ""
}

func (f *fakeStudio) partsOf(key string) ([]byte, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	st := f.parts[key]
	if st == nil {
		return nil, false
	}
	return st.buf.Bytes(), st.done
}

// gone records the pairings whose autostart / restart.bat the code under test dropped: testApp stubs onPairingGone,
// so tests never touch the machine's crontab, user units or files.
var gone struct {
	sync.Mutex
	ids []string
}

func goneIDs() []string {
	gone.Lock()
	defer gone.Unlock()
	return append([]string(nil), gone.ids...)
}

func testApp(t *testing.T, srv *httptest.Server, chunk int) *App {
	t.Helper()
	t.Setenv("GENKIAI_ASSIST_HOME", t.TempDir())
	gone.Lock()
	gone.ids = nil
	gone.Unlock()
	oldGone := onPairingGone
	onPairingGone = func(projectID string) []string {
		gone.Lock()
		gone.ids = append(gone.ids, projectID)
		gone.Unlock()
		return nil
	}
	t.Cleanup(func() { onPairingGone = oldGone })
	st := &HostState{Base: srv.URL, ProjectID: "p1", ProjectName: "Test", HostID: "h1", Token: "tok"}
	app := newApp(st, newUI(false, true)) // every line, as with --service: tests read the details too
	app.limits.OutChunkBytes = chunk
	app.limits.ArtifactPartBytes = 4
	app.runner.root = t.TempDir()
	return app
}

// frames decodes the durable frames the App queued while offline (no WS in tests).
func frames(app *App) []map[string]any {
	app.mu.Lock()
	defer app.mu.Unlock()
	var out []map[string]any
	for _, raw := range app.pending {
		var m map[string]any
		_ = json.Unmarshal(raw, &m)
		out = append(out, m)
	}
	return out
}

func frameTypes(fs []map[string]any) string {
	var ts []string
	for _, f := range fs {
		ts = append(ts, f["t"].(string))
	}
	return strings.Join(ts, ",")
}

// ─── out offsets ───────────────────────────────────────────────────────

func TestPumpAppendsInChunksAndResumesAfterAnError(t *testing.T) {
	fs := newFakeStudio()
	fs.failNext["j1/out"] = 1 // the first post is lost: the pump must retry from the same cursor
	srv := httptest.NewServer(fs.handler())
	defer srv.Close()
	app := testApp(t, srv, 8)
	path := filepath.Join(t.TempDir(), "out.log")
	want := strings.Repeat("0123456789\n", 5) // 55 bytes → 7 chunks of 8
	os.WriteFile(path, []byte(want), 0o600)
	exited := make(chan struct{})
	close(exited)
	done := make(chan struct{})
	job := &Job{ID: "j1"}
	go func() {
		app.runner.pump(context.Background(), job, "out", path, exited)
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("pump did not finish")
	}
	if got := fs.outOf("j1/out"); got != want {
		t.Fatalf("server has %q, want %q", got, want)
	}
	if job.LastLine != "0123456789" {
		t.Fatalf("lastLine %q", job.LastLine)
	}
	fs.mu.Lock()
	posts := strings.Join(fs.posts, " ")
	fs.mu.Unlock()
	if !strings.HasPrefix(posts, "j1/out@0+8 j1/out@0+8 j1/out@8+8") {
		t.Fatalf("posts %s", posts)
	}
}

func TestPumpSkipsWhatStudioAlreadyHas(t *testing.T) {
	fs := newFakeStudio()
	fs.out["j2/out"] = bytes.NewBufferString("hello ") // Studio already saw 6 bytes (previous process life)
	srv := httptest.NewServer(fs.handler())
	defer srv.Close()
	app := testApp(t, srv, 64)
	path := filepath.Join(t.TempDir(), "out.log")
	os.WriteFile(path, []byte("hello world\n"), 0o600)
	exited := make(chan struct{})
	close(exited)
	app.runner.pump(context.Background(), &Job{ID: "j2"}, "out", path, exited)
	if got := fs.outOf("j2/out"); got != "hello world\n" {
		t.Fatalf("server has %q", got)
	}
}

func TestPumpRewindsWhenStudioForgot(t *testing.T) {
	fs := newFakeStudio()
	srv := httptest.NewServer(fs.handler())
	defer srv.Close()
	app := testApp(t, srv, 4)
	path := filepath.Join(t.TempDir(), "out.log")
	os.WriteFile(path, []byte("abcd"), 0o600) // first chunk
	exited := make(chan struct{})
	done := make(chan struct{})
	go func() {
		app.runner.pump(context.Background(), &Job{ID: "j3"}, "out", path, exited)
		close(done)
	}()
	deadline := time.Now().Add(5 * time.Second)
	for fs.outOf("j3/out") != "abcd" && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	fs.mu.Lock()
	fs.reset = true // Studio restarted: its counters are back to 0 while our cursor is 4
	fs.mu.Unlock()
	f, _ := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0o600)
	f.WriteString("efgh")
	f.Close()
	time.Sleep(700 * time.Millisecond)
	close(exited)
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("pump did not finish")
	}
	if got := fs.outOf("j3/out"); got != "abcdefgh" {
		t.Fatalf("server has %q after a reset", got)
	}
}

func TestPumpStopsOn404(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { writeErr(w, 404, "no_job", "") }))
	defer srv.Close()
	app := testApp(t, srv, 8)
	path := filepath.Join(t.TempDir(), "out.log")
	os.WriteFile(path, []byte("x\n"), 0o600)
	exited := make(chan struct{}) // never closed: the pump must still return on 404
	done := make(chan struct{})
	go func() {
		app.runner.pump(context.Background(), &Job{ID: "j4"}, "out", path, exited)
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("pump kept going after 404")
	}
}

// ─── parts ─────────────────────────────────────────────────────────────

func TestUploadPartsStrictOrderAndExpected(t *testing.T) {
	fs := newFakeStudio()
	srv := httptest.NewServer(fs.handler())
	defer srv.Close()
	app := testApp(t, srv, 8)
	path := filepath.Join(t.TempDir(), "a.bin")
	data := []byte("0123456789abcdef!") // 17 bytes → 5 parts of 4
	os.WriteFile(path, data, 0o600)
	tricked := 0
	fs.trick = func(key string, part, of int) (int, bool) {
		if part == 2 && tricked == 0 { // Studio says: I have 2 already, send 3
			tricked++
			return 3, true
		}
		if part == 4 && tricked == 1 { // Studio says: I lost 3, send 3 again
			tricked++
			return 3, true
		}
		return 0, false
	}
	// make the fake accept the skipped part 2 as if it had it
	fs.parts["j5/a.bin"] = &partState{next: 1, of: 5}
	err := uploadParts(context.Background(), path, int64(len(data)), 4, func(part, of int, body []byte) (*PartResult, error) {
		if part == 3 {
			fs.mu.Lock()
			if st := fs.parts["j5/a.bin"]; st.next == 2 {
				st.buf.WriteString("4567") // part 2 "arrived" out of band
				st.next = 3
			}
			fs.mu.Unlock()
		}
		return app.api.PutArtifact(context.Background(), "j5", "a.bin", part, of, body)
	})
	if err != nil {
		t.Fatal(err)
	}
	got, done := fs.partsOf("j5/a.bin")
	if !done || string(got) != string(data) {
		t.Fatalf("assembled %q done=%v", got, done)
	}
	if tricked != 2 {
		t.Fatalf("tricks used %d", tricked)
	}
}

func TestUploadPartsEmptyFileIsOnePart(t *testing.T) {
	fs := newFakeStudio()
	srv := httptest.NewServer(fs.handler())
	defer srv.Close()
	app := testApp(t, srv, 8)
	path := filepath.Join(t.TempDir(), "empty.txt")
	os.WriteFile(path, nil, 0o600)
	if err := uploadParts(context.Background(), path, 0, 4, func(part, of int, body []byte) (*PartResult, error) {
		if of != 1 || part != 1 || len(body) != 0 {
			t.Fatalf("part %d of %d len %d", part, of, len(body))
		}
		return app.api.PutArtifact(context.Background(), "j6", "empty.txt", part, of, body)
	}); err != nil {
		t.Fatal(err)
	}
	if _, done := fs.partsOf("j6/empty.txt"); !done {
		t.Fatal("not done")
	}
}

func TestUploadPartsGivesUpOn4xx(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { writeErr(w, 400, "bad_artifact_name", "") }))
	defer srv.Close()
	app := testApp(t, srv, 8)
	path := filepath.Join(t.TempDir(), "x")
	os.WriteFile(path, []byte("abc"), 0o600)
	calls := 0
	err := uploadParts(context.Background(), path, 3, 4, func(part, of int, body []byte) (*PartResult, error) {
		calls++
		return app.api.PutArtifact(context.Background(), "j7", "x", part, of, body)
	})
	if err == nil || calls != 1 {
		t.Fatalf("err=%v calls=%d", err, calls)
	}
}

// ─── hello ─────────────────────────────────────────────────────────────

// helloOf sends helloJobs through JSON as the hello frame does and reads the list back the way Studio sees it.
func helloOf(t *testing.T, app *App) []map[string]any {
	t.Helper()
	raw, err := json.Marshal(map[string]any{"t": "hello", "jobs": app.runner.helloJobs()})
	if err != nil {
		t.Fatal(err)
	}
	var hello struct {
		Jobs []map[string]any `json:"jobs"`
	}
	if err := json.Unmarshal(raw, &hello); err != nil {
		t.Fatal(err)
	}
	return hello.Jobs
}

func entryOf(jobs []map[string]any, id string) map[string]any {
	for _, e := range jobs {
		if e["id"] == id {
			return e
		}
	}
	return nil
}

// exitFramesOf returns the exit frames queued for one job.
func exitFramesOf(app *App, id string) []map[string]any {
	var out []map[string]any
	for _, f := range frames(app) {
		if f["t"] == "exit" && f["jobId"] == id {
			out = append(out, f)
		}
	}
	return out
}

// checkHelloExit asserts that a finished job's hello entry repeats its one exit frame (error clipped to 500 bytes).
func checkHelloExit(t *testing.T, app *App, jobs []map[string]any, id, state string) map[string]any {
	t.Helper()
	e := entryOf(jobs, id)
	if e == nil {
		t.Fatalf("%s missing from hello %+v", id, jobs)
	}
	exit, ok := e["exit"].(map[string]any)
	if e["state"] != state || !ok {
		t.Fatalf("%s hello entry %+v, want state %s with exit", id, e, state)
	}
	fr := exitFramesOf(app, id)
	if len(fr) != 1 {
		t.Fatalf("%s: %d exit frames", id, len(fr))
	}
	for _, k := range []string{"code", "signal", "at"} {
		if _, has := exit[k]; !has {
			t.Fatalf("%s hello exit has no %q: %+v", id, k, exit)
		}
		if exit[k] != fr[0][k] {
			t.Fatalf("%s hello exit.%s = %v, exit frame has %v", id, k, exit[k], fr[0][k])
		}
	}
	if at, _ := exit["at"].(float64); at <= 0 {
		t.Fatalf("%s hello exit.at %v", id, exit["at"])
	}
	frameErr, _ := fr[0]["error"].(string)
	helloErr, has := exit["error"].(string)
	switch {
	case frameErr == "" && exit["error"] != nil:
		t.Fatalf("%s hello exit has an error the frame did not: %+v", id, exit)
	case frameErr != "" && (!has || len(helloErr) > helloErrBytes || !utf8.ValidString(helloErr) || !strings.HasPrefix(frameErr, helloErr) || (len(frameErr) <= helloErrBytes && helloErr != frameErr)):
		t.Fatalf("%s hello exit.error %q, frame error %q", id, helloErr, frameErr)
	}
	return exit
}

func TestHelloCarriesExitOfJobsThatEndedOffline(t *testing.T) {
	srv := httptest.NewServer(newFakeStudio().handler())
	defer srv.Close()
	app := testApp(t, srv, 16) // no WS in tests: every exit below happens while offline
	r := app.runner
	ids := []string{"h-done", "h-killed", "h-failed", "h-queued", "h-running", "h-uploading"}
	for _, id := range ids {
		r.enqueue(&JobSpec{ID: id, Shell: "sh", Script: "true"})
	}
	zero := 0
	r.finish(r.get("h-done"), "done", &zero, "", "")
	r.signal("h-killed", "kill")
	r.finish(r.get("h-failed"), "failed", nil, "", "download x: "+strings.Repeat("é", 400)) // 812 bytes
	r.get("h-running").setState("running")
	r.get("h-uploading").setState("uploading") // process over, artifacts still going up: not final yet
	jobs := helloOf(t, app)
	if len(jobs) != len(ids) {
		t.Fatalf("hello lists %d jobs: %+v", len(jobs), jobs)
	}
	for i, id := range ids {
		if jobs[i]["id"] != id {
			t.Fatalf("hello order %+v", jobs)
		}
	}
	if exit := checkHelloExit(t, app, jobs, "h-done", "done"); exit["code"] != float64(0) || exit["signal"] != nil {
		t.Fatalf("done exit %+v", exit)
	}
	if exit := checkHelloExit(t, app, jobs, "h-killed", "killed"); exit["code"] != nil || exit["signal"] != "SIGKILL" || exit["error"] != "cancelled before it started" {
		t.Fatalf("killed exit %+v", exit)
	}
	if exit := checkHelloExit(t, app, jobs, "h-failed", "failed"); exit["code"] != nil || len(exit["error"].(string)) != helloErrBytes {
		t.Fatalf("failed exit %+v", exit)
	}
	for id, state := range map[string]string{"h-queued": "queued", "h-running": "running", "h-uploading": "running"} {
		e := entryOf(jobs, id)
		if _, has := e["exit"]; e["state"] != state || has {
			t.Fatalf("%s hello entry %+v, want %s without exit", id, e, state)
		}
	}
}

func TestHelloKeepsTheNewest200(t *testing.T) {
	srv := httptest.NewServer(newFakeStudio().handler())
	defer srv.Close()
	app := testApp(t, srv, 16)
	r := app.runner
	zero := 0
	for i := 0; i < 205; i++ {
		id := fmt.Sprintf("job-%04d-%s", i, strings.Repeat("x", 30))
		r.jobs[id] = &Job{ID: id, Kind: "run", State: "failed", Exit: &zero, Err: strings.Repeat("e", 4096), EndedAt: time.Now()}
		r.order = append(r.order, id)
	}
	jobs := helloOf(t, app)
	if len(jobs) != helloJobsMax {
		t.Fatalf("hello lists %d jobs", len(jobs))
	}
	if first, last := jobs[0]["id"].(string), jobs[helloJobsMax-1]["id"].(string); !strings.HasPrefix(first, "job-0005-") || !strings.HasPrefix(last, "job-0204-") {
		t.Fatalf("hello lists %s … %s", first, last)
	}
	raw, _ := json.Marshal(map[string]any{"t": "hello", "host": app.meta, "agent": map[string]string{"version": version}, "jobs": r.helloJobs()})
	if len(raw) > app.limits.FrameBytes/2 {
		t.Fatalf("hello is %d bytes", len(raw))
	}
}

// ─── names / helpers ───────────────────────────────────────────────────

func TestArtifactName(t *testing.T) {
	cases := map[string]string{
		"report.txt":                      "report.txt",
		"a/b":                             "a_b",
		"..hidden":                        "x..hidden",
		"名字.png":                          "x_.png",
		"trailing.":                       "trailing.x",
		"":                                "x",
		"ok name-1.log":                   "ok name-1.log",
		strings.Repeat("a", 130) + ".zip": strings.Repeat("a", 118),
	}
	for in, want := range cases {
		got := artifactName(in)
		if got != want {
			t.Errorf("artifactName(%q) = %q, want %q", in, got, want)
		}
		if !remoteNameRe.MatchString(got) {
			t.Errorf("artifactName(%q) = %q does not match REMOTE_NAME_RE", in, got)
		}
	}
}

func TestLastLineAndParseJoinURL(t *testing.T) {
	if got := lastLine([]byte("a\nb\r\nlast line\r\n\n")); got != "last line" {
		t.Fatalf("lastLine %q", got)
	}
	if got := lastLine([]byte("\n\n")); got != "" {
		t.Fatalf("lastLine blank %q", got)
	}
	base, code, err := parseJoinURL("https://demo.rsi.am/remote-assist/join/AbC123xyz?x=1")
	if err != nil || base != "https://demo.rsi.am" || code != "AbC123xyz" {
		t.Fatalf("parseJoinURL: %q %q %v", base, code, err)
	}
	if _, _, err := parseJoinURL("ftp://x/remote-assist/join/c"); err == nil {
		t.Fatal("ftp accepted")
	}
	if _, _, err := parseJoinURL("https://x/remote-assist/join/"); err == nil {
		t.Fatal("empty code accepted")
	}
}

func TestStateRoundTrip(t *testing.T) {
	t.Setenv("GENKIAI_ASSIST_HOME", t.TempDir())
	st := &HostState{Base: "https://x", ProjectID: "p/1", ProjectName: "P", HostID: "h", Token: "t", EnrolledAt: time.Now()}
	if err := saveState(st); err != nil {
		t.Fatal(err)
	}
	states, err := loadStates()
	if err != nil || len(states) != 1 || states[0].ProjectID != "p/1" {
		t.Fatalf("loadStates: %v %+v", err, states)
	}
	if pickState(states, "") == nil || pickState(states, "nope") != nil {
		t.Fatal("pickState")
	}
	stubPairingGone(t)
	if _, err := forgetPairing(st); err != nil {
		t.Fatal(err)
	}
	if states, _ := loadStates(); len(states) != 0 {
		t.Fatal("state not removed")
	}
}
