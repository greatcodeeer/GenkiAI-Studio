package main

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// fakeClock replaces the retry hooks: time moves only when a wait is asked for, so hours of outage take milliseconds.
// The jitter is off, so the waits are the steps of the schedule.
type fakeClock struct {
	mu     sync.Mutex
	now    time.Time
	waits  []time.Duration
	onWait func(n int, d time.Duration) bool // optional, runs unlocked: false ends the wait as a cancelled ctx would
}

func useFakeClock(t *testing.T) *fakeClock {
	t.Helper()
	c := &fakeClock{now: time.Date(2026, 10, 12, 0, 0, 0, 0, time.UTC)}
	oldNow, oldWait, oldJitter := retryNow, retryWait, retryJitter
	retryNow = c.Now
	retryWait = func(ctx context.Context, d time.Duration) (bool, string) { return c.Sleep(ctx, d), "" }
	retryJitter = func(d time.Duration) time.Duration { return d }
	t.Cleanup(func() { retryNow, retryWait, retryJitter = oldNow, oldWait, oldJitter })
	return c
}

func (c *fakeClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *fakeClock) Sleep(ctx context.Context, d time.Duration) bool {
	if ctx.Err() != nil {
		return false
	}
	c.mu.Lock()
	c.waits = append(c.waits, d)
	c.now = c.now.Add(d)
	n := len(c.waits)
	c.mu.Unlock()
	if c.onWait != nil {
		return c.onWait(n, d)
	}
	return true
}

func (c *fakeClock) Waits() []time.Duration {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]time.Duration(nil), c.waits...)
}

// schedule spells the owner's rule out for one outage of failures that take no time: tries at 0..9 s wait 1 s, tries
// at 10..175 s wait 5 s, from 180 s on every wait is 30 s.
func schedule(n int) []time.Duration {
	var out []time.Duration
	for i := 0; i < n; i++ {
		switch {
		case i < 10:
			out = append(out, time.Second)
		case i < 44:
			out = append(out, 5*time.Second)
		default:
			out = append(out, 30*time.Second)
		}
	}
	return out
}

func sum(ds []time.Duration) time.Duration {
	var s time.Duration
	for _, d := range ds {
		s += d
	}
	return s
}

func TestRetryDelayBoundaries(t *testing.T) {
	cases := []struct{ down, want time.Duration }{
		{0, time.Second},
		{9999 * time.Millisecond, time.Second},
		{10 * time.Second, 5 * time.Second},
		{2*time.Minute + 59999*time.Millisecond, 5 * time.Second},
		{3 * time.Minute, 30 * time.Second},
		{time.Hour, 30 * time.Second},
	}
	for _, c := range cases {
		if got := retryDelay(c.down); got != c.want {
			t.Errorf("retryDelay(%s) = %s, want %s", c.down, got, c.want)
		}
	}
}

func TestRetryable(t *testing.T) {
	for _, c := range []struct {
		err  error
		want bool
	}{
		{&HTTPError{Status: 500}, true},
		{&HTTPError{Status: 502}, true},
		{&HTTPError{Status: 503}, true},
		{&HTTPError{Status: 408}, true},
		{&HTTPError{Status: 429}, true},
		{&HTTPError{Status: 400}, false},
		{&HTTPError{Status: 401}, false},
		{&HTTPError{Status: 403}, false},
		{&HTTPError{Status: 404}, false},
		{&HTTPError{Status: 409, Code: "artifact_exists"}, false},
		{&HTTPError{Status: 409, Code: "host_not_admitted"}, true}, // no admitted control connection yet: it comes back
		{&HTTPError{Status: 409, Code: "out_of_order", Expected: 2}, false},
		{&HTTPError{Status: 409, Code: "file_complete"}, false},
		{&HTTPError{Status: 409, Code: "request_done"}, false},
		{&HTTPError{Status: 409}, false},
		{&HTTPError{Status: 400, Code: "host_not_admitted"}, false},
		{&HTTPError{Status: 413}, false},
		{io.ErrUnexpectedEOF, true},
		{&net.OpError{Op: "dial", Net: "tcp", Err: errors.New("connection refused")}, true},
		{&os.PathError{Op: "open", Path: "/x", Err: os.ErrPermission}, false},
		{nil, false},
	} {
		if got := retryable(c.err); got != c.want {
			t.Errorf("retryable(%v) = %v, want %v", c.err, got, c.want)
		}
	}
}

// ─── uploads / downloads ───────────────────────────────────────────────

func TestRetryUploadPartsThroughTransientFailures(t *testing.T) {
	clock := useFakeClock(t)
	fs := newFakeStudio()
	srv := httptest.NewServer(fs.handler())
	defer srv.Close()
	app := testApp(t, srv, 8)
	path := filepath.Join(t.TempDir(), "a.bin")
	data := []byte("0123456789") // 3 parts of 4
	os.WriteFile(path, data, 0o600)
	transient := []error{&HTTPError{Status: 503}, &HTTPError{Status: 502}, &HTTPError{Status: 429}, &HTTPError{Status: 408}, io.ErrUnexpectedEOF, &net.OpError{Op: "read", Net: "tcp", Err: errors.New("connection reset by peer")}}
	fails := map[int]int{}
	plan := map[int]int{2: 50, 3: 2} // part 2: one outage of 50 failures (> 3 simulated min); part 3: a fresh short one
	err := uploadParts(context.Background(), path, int64(len(data)), 4, func(part, of int, body []byte) (*PartResult, error) {
		if fails[part] < plan[part] {
			fails[part]++
			return nil, transient[fails[part]%len(transient)]
		}
		return app.api.PutArtifact(context.Background(), "j40", "a.bin", part, of, body)
	})
	if err != nil {
		t.Fatal(err)
	}
	if got, done := fs.partsOf("j40/a.bin"); !done || string(got) != string(data) {
		t.Fatalf("assembled %q done=%v", got, done)
	}
	waits := clock.Waits()
	want := append(schedule(50), time.Second, time.Second) // a success ends the outage: part 3 starts over at 1 s
	if !reflect.DeepEqual(waits, want) {
		t.Fatalf("waits %v\nwant  %v", waits, want)
	}
	if s := sum(waits[:50]); s <= 3*time.Minute {
		t.Fatalf("the outage spans only %s", s)
	}
}

func TestUploadPartsStopsOnCancelWhileWaiting(t *testing.T) {
	path := filepath.Join(t.TempDir(), "x")
	os.WriteFile(path, []byte("abc"), 0o600)
	ctx, cancel := context.WithCancel(context.Background())
	time.AfterFunc(200*time.Millisecond, cancel)
	t0 := time.Now()
	err := uploadParts(ctx, path, 3, 4, func(part, of int, body []byte) (*PartResult, error) {
		return nil, &HTTPError{Status: 503} // Studio away for good: only the cancel ends this
	})
	if !errors.Is(err, context.Canceled) || time.Since(t0) > 2*time.Second {
		t.Fatalf("err=%v after %s", err, time.Since(t0))
	}
}

func TestRetryDownloadOnTheSchedule(t *testing.T) {
	clock := useFakeClock(t)
	fs := newFakeStudio()
	fs.files["j41/in.txt"] = []byte("payload\n")
	fs.failFile["j41/in.txt"] = 30
	srv := httptest.NewServer(fs.handler())
	defer srv.Close()
	app := testApp(t, srv, 8)
	dst := filepath.Join(t.TempDir(), "in.txt")
	if err := app.runner.download(context.Background(), "j41", "in.txt", dst); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(dst); string(got) != "payload\n" {
		t.Fatalf("downloaded %q", got)
	}
	if waits := clock.Waits(); !reflect.DeepEqual(waits, schedule(30)) {
		t.Fatalf("waits %v", waits)
	}
}

func TestNoRetryOfDownloadOnClientErrors(t *testing.T) {
	clock := useFakeClock(t)
	for _, status := range []int{403, 404, 401} {
		var calls atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			calls.Add(1)
			writeErr(w, status, "nope", "")
		}))
		app := testApp(t, srv, 8)
		err := app.runner.download(context.Background(), "j42", "in.txt", filepath.Join(t.TempDir(), "in.txt"))
		srv.Close()
		var he *HTTPError
		if !errors.As(err, &he) || he.Status != status || calls.Load() != 1 || len(clock.Waits()) != 0 {
			t.Fatalf("HTTP %d: err=%v calls=%d waits=%v", status, err, calls.Load(), clock.Waits())
		}
	}
}

// Between a network drop and the next admitted control connection (or while this start is held for approval) Studio
// answers the data plane 409 host_not_admitted. Output, input files, artifacts and screenshots wait on the outage
// schedule and arrive once the host is admitted again, instead of being dropped.
func TestRetryWhileHostNotAdmitted(t *testing.T) {
	clock := useFakeClock(t)
	fs := newFakeStudio()
	fs.files["j45/in.txt"] = []byte("payload\n")
	inner := fs.handler()
	const refusals = 3 // per path, on first contact
	var mu sync.Mutex
	refused := map[string]int{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		n := refused[r.URL.Path]
		if n < refusals {
			refused[r.URL.Path] = n + 1
		}
		mu.Unlock()
		if n < refusals {
			writeErr(w, 409, "host_not_admitted", "this host has no admitted connection")
			return
		}
		if id, ok := strings.CutPrefix(r.URL.Path, "/remote-assist/shots/"); ok {
			fs.acceptPart(w, r, "shots/"+id)
			return
		}
		inner.ServeHTTP(w, r)
	}))
	defer srv.Close()
	app := testApp(t, srv, 64)
	ctx := context.Background()
	dir := t.TempDir()

	out := filepath.Join(dir, "out.log")
	os.WriteFile(out, []byte("hello\n"), 0o600)
	exited := make(chan struct{})
	close(exited)
	app.runner.pump(ctx, &Job{ID: "j45"}, "out", out, exited)
	if got := fs.outOf("j45/out"); got != "hello\n" {
		t.Fatalf("output %q", got)
	}

	in := filepath.Join(dir, "in.txt")
	if err := app.runner.download(ctx, "j45", "in.txt", in); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(in); string(got) != "payload\n" {
		t.Fatalf("input %q", got)
	}

	art := filepath.Join(dir, "a.bin")
	data := []byte("0123456789") // 3 parts of 4
	os.WriteFile(art, data, 0o600)
	if err := uploadParts(ctx, art, int64(len(data)), 4, func(part, of int, body []byte) (*PartResult, error) {
		return app.api.PutArtifact(ctx, "j45", "a.bin", part, of, body)
	}); err != nil {
		t.Fatal(err)
	}
	if got, done := fs.partsOf("j45/a.bin"); !done || string(got) != string(data) {
		t.Fatalf("artifact %q done=%v", got, done)
	}

	if err := uploadParts(ctx, art, int64(len(data)), 4, func(part, of int, body []byte) (*PartResult, error) {
		return app.api.PutShot(ctx, "s45", "", part, of, body)
	}); err != nil {
		t.Fatal(err)
	}
	if got, done := fs.partsOf("shots/s45"); !done || string(got) != string(data) {
		t.Fatalf("screenshot %q done=%v", got, done)
	}

	// each transfer is its own outage: 3 refusals ⇒ 3 waits of 1 s, four times
	want := make([]time.Duration, 4*refusals)
	for i := range want {
		want[i] = time.Second
	}
	if waits := clock.Waits(); !reflect.DeepEqual(waits, want) {
		t.Fatalf("waits %v, want %v", waits, want)
	}
}

// ─── output pump ───────────────────────────────────────────────────────

func TestRetryPumpOnTheSchedule(t *testing.T) {
	clock := useFakeClock(t)
	fs := newFakeStudio()
	fs.failNext["j43/out"] = 40
	srv := httptest.NewServer(fs.handler())
	defer srv.Close()
	app := testApp(t, srv, 64)
	path := filepath.Join(t.TempDir(), "out.log")
	os.WriteFile(path, []byte("hello\nworld\n"), 0o600)
	exited := make(chan struct{})
	close(exited)
	app.runner.pump(context.Background(), &Job{ID: "j43"}, "out", path, exited)
	if got := fs.outOf("j43/out"); got != "hello\nworld\n" {
		t.Fatalf("server has %q", got)
	}
	if waits := clock.Waits(); !reflect.DeepEqual(waits, schedule(40)) {
		t.Fatalf("waits %v", waits)
	}
}

func TestPumpStopsOnAnAnswerThatWillNotChange(t *testing.T) {
	clock := useFakeClock(t)
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		writeErr(w, 400, "bad_offset", "")
	}))
	defer srv.Close()
	app := testApp(t, srv, 8)
	path := filepath.Join(t.TempDir(), "out.log")
	os.WriteFile(path, []byte("x\n"), 0o600)
	done := make(chan struct{})
	go func() {
		app.runner.pump(context.Background(), &Job{ID: "j44"}, "out", path, make(chan struct{}))
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("pump kept going after a 400")
	}
	if calls.Load() != 1 || len(clock.Waits()) != 0 {
		t.Fatalf("calls=%d waits=%v", calls.Load(), clock.Waits())
	}
}

// ─── control connection ────────────────────────────────────────────────

// The reconnect loop follows the schedule across failed connections, and Studio's welcome ends the outage. Every
// socket here is upgraded and then closed with 1011 — what the relay does while Studio is unreachable — which is a
// plain reconnect: the pairing stays.
func TestRetryScheduleOfTheReconnectLoop(t *testing.T) {
	clock := useFakeClock(t)
	var conns atomic.Int32
	mux := http.NewServeMux()
	mux.HandleFunc("/remote-assist/ws", func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		if conns.Add(1) == 41 {
			_ = c.Write(r.Context(), websocket.MessageText, []byte(`{"t":"welcome","heartbeatMs":20000}`))
		}
		_ = c.Close(websocket.StatusInternalError, "studio unreachable")
	})
	srv := httptest.NewServer(mux)
	defer srv.Close()
	app := testApp(t, srv, 16)
	if err := saveState(app.st); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	clock.onWait = func(n int, d time.Duration) bool {
		if n == 42 {
			cancel()
			return false
		}
		return true
	}
	codeCh := make(chan int, 1)
	go func() { codeCh <- app.run(ctx) }()
	select {
	case code := <-codeCh:
		if code != 0 {
			t.Fatalf("exit code %d", code)
		}
	case <-time.After(30 * time.Second):
		t.Fatal("run did not return")
	}
	waits := clock.Waits()
	want := append(schedule(40), time.Second, time.Second) // conn 41 got a welcome: its drop starts a new outage
	if !reflect.DeepEqual(waits, want) {
		t.Fatalf("waits %v\nwant  %v", waits, want)
	}
	if n := conns.Load(); n != 42 {
		t.Fatalf("%d connections", n)
	}
	if states, _ := loadStates(); len(states) != 1 {
		t.Fatalf("pairing gone after 1011 closes: %+v", states)
	}
	if app.byeReason != "" {
		t.Fatalf("bye reason %q", app.byeReason)
	}
}

// A link that goes silent without closing (half-open TCP) is noticed by the ping: the connection ends within
// pingEvery + pingTimeout and the next one is dialled about 1 s later. The proxy in front of Studio swallows every byte
// once frozen, so writes keep succeeding and only the missing pong shows the link is dead.
func TestRetryAfterASilentLink(t *testing.T) {
	oldEvery, oldTimeout := pingEvery, pingTimeout
	pingEvery, pingTimeout = 200*time.Millisecond, 300*time.Millisecond
	t.Cleanup(func() { pingEvery, pingTimeout = oldEvery, oldTimeout })

	srv, accepted := welcomeStudio(t)
	addr, frozen := freezableProxy(t, srv)
	app := testApp(t, srv, 16)
	app.st.Base = "http://" + addr
	if err := saveState(app.st); err != nil {
		t.Fatal(err)
	}
	stop := startApp(t, app)
	defer stop()

	select {
	case <-accepted:
	case <-time.After(5 * time.Second):
		t.Fatal("first connection never arrived")
	}
	time.Sleep(3 * pingEvery) // pings answered: the link stays up
	select {
	case <-accepted:
		t.Fatal("reconnected while the link was healthy")
	default:
	}
	frozen.Store(true)
	cut := time.Now()
	time.Sleep(pingEvery + pingTimeout + 200*time.Millisecond)
	frozen.Store(false)
	select {
	case at := <-accepted:
		gap := at.Sub(cut)
		if gap < time.Second || gap > pingEvery+pingTimeout+time.Second+time.Second {
			t.Fatalf("reconnected %s after the link went silent", gap)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no reconnect after the link went silent")
	}
}
