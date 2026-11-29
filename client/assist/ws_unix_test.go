//go:build !windows

package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/sha1"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// Revocation while offline (review #12 finding 2): Studio refuses the token — HTTP 401 on a direct connection, close
// 4401 right after the upgrade through the relay — and genkiai-assist must forget the pairing, stop its detached jobs
// and exit 4, not reconnect forever while the jobs keep running.

// controlServer serves the fake data plane plus a control socket; `refuse` runs once the test's job is running.
func controlServer(t *testing.T, fs *fakeStudio, running <-chan struct{}, refuse http.HandlerFunc) *httptest.Server {
	t.Helper()
	mux := http.NewServeMux()
	mux.Handle("/", fs.handler())
	mux.HandleFunc("/remote-assist/ws", func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-running:
		case <-time.After(15 * time.Second):
		}
		refuse(w, r)
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv
}

// revocationRun starts the app with a saved pairing and a running `sleep 30` job (plus a background child), lets the
// control socket refuse it, and returns the app, its exit code, the job and the child's pid.
func revocationRun(t *testing.T, refuse http.HandlerFunc) (*App, int, *Job, int) {
	t.Helper()
	fs := newFakeStudio()
	running := make(chan struct{})
	srv := controlServer(t, fs, running, refuse)
	app := testApp(t, srv, 16)
	if err := saveState(app.st); err != nil {
		t.Fatal(err)
	}
	cwd := filepath.Join(t.TempDir(), "cwd")
	app.runner.enqueue(&JobSpec{ID: "rv1", Shell: "sh", Script: "sleep 30 &\necho $! > child.pid\nsleep 30\n", TimeoutMs: 60000, Cwd: cwd})
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	codeCh := make(chan int, 1)
	go func() { codeCh <- app.run(ctx) }()
	job := waitState(t, app, "rv1", "running")
	killGroupAtEnd(t, job)
	child := readPid(t, filepath.Join(cwd, "child.pid"))
	close(running)
	var code int
	select {
	case code = <-codeCh:
	case <-time.After(20 * time.Second):
		t.Fatal("run did not return")
	}
	waitJobDone(t, job)
	return app, code, job, child
}

// waitJobDone: runJob (on the runner goroutine) removes the job directory last; wait for it so TempDir cleanup is clean.
func waitJobDone(t *testing.T, job *Job) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for {
		if _, err := os.Stat(job.dir); os.IsNotExist(err) {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("runJob did not finish")
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// killGroupAtEnd SIGKILLs a running job's process group when the test ends, so a failed test leaves nothing behind.
func killGroupAtEnd(t *testing.T, job *Job) {
	job.mu.Lock()
	pid := job.tree.pid
	job.mu.Unlock()
	t.Cleanup(func() { _ = syscall.Kill(-pid, syscall.SIGKILL) })
}

func waitState(t *testing.T, app *App, id, want string) *Job {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for {
		if job := app.runner.get(id); job != nil {
			if s, _, _, _, _ := job.snapshot(); s == want {
				return job
			}
		}
		if time.Now().After(deadline) {
			t.Fatalf("job %s never reached %s", id, want)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// checkRevoked: exit 4, the saved pairing removed with its autostart / restart.bat line, the job stopped by SIGTERM
// with its whole group gone.
func checkRevoked(t *testing.T, app *App, code int, job *Job, child int) {
	t.Helper()
	if code != 4 || app.byeReason != "unauthorized" {
		t.Fatalf("exit code %d reason %q, want 4 unauthorized", code, app.byeReason)
	}
	if states, err := loadStates(); err != nil || len(states) != 0 {
		t.Fatalf("pairing still saved: %v %+v", err, states)
	}
	if ids := goneIDs(); len(ids) != 1 || ids[0] != "p1" {
		t.Fatalf("autostart / restart.bat not dropped for the revoked pairing: %v", ids)
	}
	if s, exit, _, _, _ := job.snapshot(); s != "killed" || exit != nil {
		t.Fatalf("job %s %v, want killed", s, exit)
	}
	job.mu.Lock()
	signal, pid := job.Signal, job.tree.pid
	job.mu.Unlock()
	if signal != "SIGTERM" {
		t.Fatalf("job signal %q", signal)
	}
	if !waitGone(child, time.Now().Add(2*time.Second)) || !errors.Is(syscall.Kill(-pid, 0), syscall.ESRCH) {
		t.Fatalf("job processes survived the revocation (child %d alive=%v)", child, alive(child))
	}
}

func TestRevokedByClose4401(t *testing.T) {
	app, code, job, child := revocationRun(t, func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		_ = c.Close(4401, "unauthorized")
	})
	checkRevoked(t, app, code, job, child)
}

// The relay may drop the socket right behind the close frame, without the closing handshake.
func TestRevokedByClose4401WithoutHandshake(t *testing.T) {
	app, code, job, child := revocationRun(t, func(w http.ResponseWriter, r *http.Request) {
		sum := sha1.Sum([]byte(r.Header.Get("Sec-WebSocket-Key") + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"))
		conn, buf, err := w.(http.Hijacker).Hijack()
		if err != nil {
			return
		}
		defer conn.Close()
		fmt.Fprintf(buf, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n", base64.StdEncoding.EncodeToString(sum[:]))
		payload := append([]byte{4401 >> 8, 4401 & 0xff}, "unauthorized"...)
		buf.Write(append([]byte{0x88, byte(len(payload))}, payload...))
		buf.Flush()
	})
	checkRevoked(t, app, code, job, child)
}

func TestRevokedByHTTP401(t *testing.T) {
	app, code, job, child := revocationRun(t, func(w http.ResponseWriter, r *http.Request) {
		writeErr(w, 401, "bad_token", "")
	})
	checkRevoked(t, app, code, job, child)
}

// Another copy replaced this one (review @ 146ea197): the jobs stop as on a normal exit, because detached Linux jobs
// would otherwise lose their timeout and the guard. The pairing and its autostart stay, and the exit code is 0.
func TestReplacedStopsJobsAndKeepsThePairing(t *testing.T) {
	app, code, job, child := revocationRun(t, func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		if writeFrames(r.Context(), c, `{"t":"bye","reason":"replaced"}`) {
			_, _, _ = c.Read(r.Context())
		}
	})
	if code != 0 || app.byeReason != "replaced" {
		t.Fatalf("exit code %d reason %q, want 0 replaced", code, app.byeReason)
	}
	if states, err := loadStates(); err != nil || len(states) != 1 {
		t.Fatalf("pairing not kept: %v %+v", err, states)
	}
	if ids := goneIDs(); len(ids) != 0 {
		t.Fatalf("autostart dropped for a replaced copy: %v", ids)
	}
	if s, exit, _, _, _ := job.snapshot(); s != "killed" || exit != nil {
		t.Fatalf("job %s %v, want killed", s, exit)
	}
	job.mu.Lock()
	signal, pid := job.Signal, job.tree.pid
	job.mu.Unlock()
	if signal != "SIGTERM" {
		t.Fatalf("job signal %q", signal)
	}
	if !waitGone(child, time.Now().Add(2*time.Second)) || !errors.Is(syscall.Kill(-pid, 0), syscall.ESRCH) {
		t.Fatalf("job processes survived the replacement (child %d alive=%v)", child, alive(child))
	}
}

// 1011 is what the relay sends when Studio is unreachable: a plain reconnect, the pairing and the job stay.
func TestNotRevokedByClose1011(t *testing.T) {
	clock := useFakeClock(t)
	fs := newFakeStudio()
	running := make(chan struct{})
	srv := controlServer(t, fs, running, func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		_ = c.Close(websocket.StatusInternalError, "studio unreachable")
	})
	app := testApp(t, srv, 16)
	if err := saveState(app.st); err != nil {
		t.Fatal(err)
	}
	app.runner.enqueue(&JobSpec{ID: "rv2", Shell: "sh", Script: "sleep 30\n", TimeoutMs: 60000})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	type seen struct {
		states   int
		jobState string
		quit     bool
	}
	at := make(chan seen, 1)
	clock.onWait = func(n int, d time.Duration) bool {
		// the retry is being scheduled: look around, then end the run (Ctrl+C)
		states, _ := loadStates()
		s, _, _, _, _ := app.runner.get("rv2").snapshot()
		quit := false
		select {
		case <-app.quit:
			quit = true
		default:
		}
		at <- seen{len(states), s, quit}
		cancel()
		return false
	}
	codeCh := make(chan int, 1)
	go func() { codeCh <- app.run(ctx) }()
	killGroupAtEnd(t, waitState(t, app, "rv2", "running"))
	close(running)
	select {
	case code := <-codeCh:
		if code != 0 {
			t.Fatalf("exit code %d", code)
		}
	case <-time.After(20 * time.Second):
		t.Fatal("run did not return")
	}
	got := <-at
	if got.states != 1 || got.jobState != "running" || got.quit {
		t.Fatalf("after 1011: %+v — want the pairing kept, the job running, no quit", got)
	}
	if waits := clock.Waits(); len(waits) != 1 || waits[0] != time.Second {
		t.Fatalf("retry waits %v, want [1s]", waits)
	}
	if states, _ := loadStates(); len(states) != 1 || len(goneIDs()) != 0 {
		t.Fatalf("pairing removed (%d left, autostart dropped for %v)", len(states), goneIDs())
	}
	waitJobDone(t, waitState(t, app, "rv2", "killed")) // Ctrl+C stopped it
}

// ─── reconnect approval (Ethan 2026-10-13) ─────────────────────────────

// Studio opens with a challenge the machine key signs in the hello; a boot nobody allowed yet is held until someone
// in the project answers the card: Allow ⇒ welcome, Deny ⇒ bye denied + 4403 (exit 5, pairing kept), Permanently
// deny ⇒ bye revoked permanent + 4401 (exit 3, pairing and autostart gone).

// lockedBuffer collects the log lines (UI off) while the program runs.
type lockedBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (l *lockedBuffer) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}

func (l *lockedBuffer) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.String()
}

const testNonce = "bm9uY2Utb2YtdGhlLXRlc3Qtc3R1ZGlv"

type helloSeen struct {
	Boot    string `json:"boot"`
	Machine *struct {
		Pub string `json:"pub"`
		Sig string `json:"sig"`
	} `json:"machine"`
	at time.Time
}

// approvalStudio is a control socket that sends a challenge (unless challenge is false), reads the hello and hands it
// to script.
func approvalStudio(t *testing.T, challenge bool, script func(ctx context.Context, c *websocket.Conn, hello helloSeen)) *httptest.Server {
	t.Helper()
	mux := http.NewServeMux()
	mux.HandleFunc("/remote-assist/ws", func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer c.CloseNow()
		ctx := r.Context()
		if challenge && c.Write(ctx, websocket.MessageText, []byte(`{"t":"challenge","nonce":"`+testNonce+`"}`)) != nil {
			return
		}
		_, raw, err := c.Read(ctx)
		if err != nil {
			return
		}
		h := helloSeen{at: time.Now()}
		if json.Unmarshal(raw, &h) != nil {
			return
		}
		script(ctx, c, h)
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv
}

// approvalApp: a saved pairing with a real-shaped token and this machine's identity; the log lines go to the buffer.
func approvalApp(t *testing.T, srv *httptest.Server) (*App, *lockedBuffer) {
	t.Helper()
	app := testApp(t, srv, 16)
	app.st.Token = "ra1.0123456789abcdef." + strings.Repeat("A", 43)
	if err := saveState(app.st); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GENKIAI_ASSIST_BOOT_ID", "boot-of-the-test")
	id, err := loadIdentity()
	if err != nil {
		t.Fatal(err)
	}
	app.id = id
	out := &lockedBuffer{}
	app.ui.out = out
	return app, out
}

func runApp(t *testing.T, app *App) int {
	t.Helper()
	codeCh := make(chan int, 1)
	go func() { codeCh <- app.run(context.Background()) }()
	select {
	case code := <-codeCh:
		return code
	case <-time.After(15 * time.Second):
		t.Fatal("run did not return")
	}
	return -1
}

func writeFrames(ctx context.Context, c *websocket.Conn, frames ...string) bool {
	for _, f := range frames {
		if c.Write(ctx, websocket.MessageText, []byte(f)) != nil {
			return false
		}
	}
	return true
}

func signedBy(h helloSeen, hostID string) bool {
	if h.Machine == nil {
		return false
	}
	pub, err1 := base64.RawURLEncoding.DecodeString(h.Machine.Pub)
	sig, err2 := base64.RawURLEncoding.DecodeString(h.Machine.Sig)
	if err1 != nil || err2 != nil || len(pub) != ed25519.PublicKeySize {
		return false
	}
	return ed25519.Verify(pub, []byte("genkiai-assist hello v1\n"+hostID+"\n"+h.Boot+"\n"+testNonce), sig)
}

const welcomeTest = `{"t":"welcome","project":{"id":"p1","name":"Test"},"host":{"id":"0123456789abcdef"},"heartbeatMs":20000}`

func TestChallengeGetsSignedHello(t *testing.T) {
	seen := make(chan helloSeen, 1)
	srv := approvalStudio(t, true, func(ctx context.Context, c *websocket.Conn, h helloSeen) {
		seen <- h
		if writeFrames(ctx, c, welcomeTest, `{"t":"bye","reason":"replaced"}`) {
			_, _, _ = c.Read(ctx)
		}
	})
	app, _ := approvalApp(t, srv)
	start := time.Now()
	if code := runApp(t, app); code != 0 {
		t.Fatalf("exit code %d", code)
	}
	h := <-seen
	if h.Machine == nil || h.Machine.Pub != app.id.Pub || h.Boot != wireBoot("boot-of-the-test") || h.Boot != app.id.Boot {
		t.Fatalf("hello %+v", h)
	}
	if !signedBy(h, "0123456789abcdef") {
		t.Fatal("signature does not verify over the token's host id, this boot and the nonce")
	}
	if signedBy(h, app.st.HostID) {
		t.Fatal("signed over the saved host id instead of the token's")
	}
	if d := h.at.Sub(start); d > 2*time.Second {
		t.Fatalf("hello took %s after a challenge", d)
	}
}

// An older Studio sends nothing before the hello: it comes after challengeWait, with the key and boot but no signature.
func TestNoChallengeHelloWithoutSignature(t *testing.T) {
	shortChallengeWait(t)
	seen := make(chan helloSeen, 1)
	srv := approvalStudio(t, false, func(ctx context.Context, c *websocket.Conn, h helloSeen) {
		seen <- h
		if writeFrames(ctx, c, welcomeTest, `{"t":"bye","reason":"replaced"}`) {
			_, _, _ = c.Read(ctx)
		}
	})
	app, out := approvalApp(t, srv)
	start := time.Now()
	if code := runApp(t, app); code != 0 {
		t.Fatalf("exit code %d", code)
	}
	h := <-seen
	if h.Machine == nil || h.Machine.Pub != app.id.Pub || h.Machine.Sig != "" || h.Boot != app.id.Boot {
		t.Fatalf("hello %+v", h)
	}
	if d := h.at.Sub(start); d < challengeWait {
		t.Fatalf("hello after %s, before challengeWait", d)
	}
	if !strings.Contains(out.String(), `connected to project "Test"`) {
		t.Fatalf("log %q", out.String())
	}
}

// Held: connected but not online, durable frames stay queued, the console says who must allow which key; the welcome
// that follows the Allow brings it online, flushes the queue and shows how to start it next time.
func TestHoldThenWelcome(t *testing.T) {
	held := make(chan struct{})
	allow := make(chan struct{})
	flushed := make(chan string, 1)
	srv := approvalStudio(t, true, func(ctx context.Context, c *websocket.Conn, h helloSeen) {
		hold := fmt.Sprintf(`{"t":"hold","reason":"approval","since":%d,"fingerprint":"AAAA-BBBB-CCCC-DDDD"}`, time.Now().Add(-time.Minute).UnixMilli())
		if !writeFrames(ctx, c, hold) {
			return
		}
		close(held)
		select {
		case <-allow:
		case <-ctx.Done():
			return
		}
		if !writeFrames(ctx, c, welcomeTest) {
			return
		}
		_, raw, err := c.Read(ctx) // the frame queued while held
		if err != nil {
			return
		}
		flushed <- string(raw)
		if writeFrames(ctx, c, `{"t":"bye","reason":"replaced"}`) {
			_, _, _ = c.Read(ctx)
		}
	})
	app, out := approvalApp(t, srv)
	app.startHint = "Next time: the test hint"
	codeCh := make(chan int, 1)
	go func() { codeCh <- app.run(context.Background()) }()
	select {
	case <-held:
	case <-time.After(10 * time.Second):
		t.Fatal("no hold")
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		app.mu.Lock()
		isHeld, online := app.held, app.online
		app.mu.Unlock()
		if isHeld {
			if online {
				t.Fatal("online while held")
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the hold was not taken")
		}
		time.Sleep(20 * time.Millisecond)
	}
	if want := `Waiting for someone in project "Test" to allow this machine (key ` + app.id.FP + `) …`; !strings.Contains(out.String(), want) {
		t.Fatalf("log %q, want %q", out.String(), want)
	}
	if line := app.ui.render(0)[1]; !strings.Contains(line, "key "+app.id.FP) || !strings.Contains(line, "to allow this machine") {
		t.Fatalf("status line %q", line)
	}
	app.send(map[string]any{"t": "exit", "jobId": "queued-while-held"}, true)
	if got := frameTypes(frames(app)); got != "exit" {
		t.Fatalf("frame sent while held (pending %q)", got)
	}
	close(allow)
	var code int
	select {
	case code = <-codeCh:
	case <-time.After(15 * time.Second):
		t.Fatal("run did not return")
	}
	if code != 0 || app.held {
		t.Fatalf("exit code %d held %v", code, app.held)
	}
	if got := <-flushed; !strings.Contains(got, "queued-while-held") {
		t.Fatalf("first frame after the welcome %q", got)
	}
	log := out.String()
	if !strings.Contains(log, `allowed — connected to project "Test"`) || strings.Count(log, "Next time: the test hint") != 1 {
		t.Fatalf("log %q", log)
	}
}

func checkDenied(t *testing.T, app *App, code int, out *lockedBuffer, when string) {
	t.Helper()
	if code != 5 || app.byeReason != "denied" {
		t.Fatalf("exit code %d reason %q, want 5 denied", code, app.byeReason)
	}
	if states, err := loadStates(); err != nil || len(states) != 1 {
		t.Fatalf("pairing not kept: %v %+v", err, states)
	}
	if ids := goneIDs(); len(ids) != 0 {
		t.Fatalf("autostart dropped on a denial: %v", ids)
	}
	if want := `project "Test" denied this machine. It can ask again ` + when; !strings.Contains(out.String(), want) {
		t.Fatalf("log %q, want %q", out.String(), want)
	}
}

// Deny on the card: the held connection gets bye denied + 4403.
func TestByeDeniedExits5(t *testing.T) {
	srv := approvalStudio(t, true, func(ctx context.Context, c *websocket.Conn, h helloSeen) {
		if writeFrames(ctx, c, `{"t":"hold","reason":"approval","since":1,"fingerprint":"X"}`, `{"t":"bye","reason":"denied","retryAfterMs":600000}`) {
			_ = c.Close(4403, "denied")
		}
	})
	app, out := approvalApp(t, srv)
	code := runApp(t, app)
	checkDenied(t, app, code, out, "after "+localClock(time.Now().Add(10*time.Minute)))
}

// The close alone (here right after the upgrade, before any challenge) means the same.
func TestClose4403Exits5(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("/remote-assist/ws", func(w http.ResponseWriter, r *http.Request) {
		if c, err := websocket.Accept(w, r, nil); err == nil {
			_ = c.Close(4403, "denied")
		}
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	app, out := approvalApp(t, srv)
	code := runApp(t, app)
	checkDenied(t, app, code, out, "later.")
}

// Permanently deny on the card: the pairing, its autostart and its restart.bat line are gone, exit 3.
func TestByeRevokedPermanentForgetsPairing(t *testing.T) {
	srv := approvalStudio(t, true, func(ctx context.Context, c *websocket.Conn, h helloSeen) {
		if writeFrames(ctx, c, `{"t":"hold","reason":"approval","since":1,"fingerprint":"X"}`, `{"t":"bye","reason":"revoked","permanent":true}`) {
			_ = c.Close(4401, "revoked")
		}
	})
	app, out := approvalApp(t, srv)
	code := runApp(t, app)
	if code != 3 || app.byeReason != "denied_permanently" {
		t.Fatalf("exit code %d reason %q, want 3 denied_permanently", code, app.byeReason)
	}
	if states, err := loadStates(); err != nil || len(states) != 0 {
		t.Fatalf("pairing still saved: %v %+v", err, states)
	}
	if ids := goneIDs(); len(ids) != 1 || ids[0] != "p1" {
		t.Fatalf("autostart / restart.bat not dropped: %v", ids)
	}
	if !strings.Contains(out.String(), `project "Test" permanently denied this machine — removing the saved pairing`) {
		t.Fatalf("log %q", out.String())
	}
}

// A plain revoke (the owner's Delete) also drops the autostart, exit 3 as before.
func TestByeRevokedDropsAutostart(t *testing.T) {
	srv := approvalStudio(t, true, func(ctx context.Context, c *websocket.Conn, h helloSeen) {
		if writeFrames(ctx, c, welcomeTest, `{"t":"bye","reason":"revoked"}`) {
			_ = c.Close(4401, "revoked")
		}
	})
	app, _ := approvalApp(t, srv)
	code := runApp(t, app)
	if code != 3 || app.byeReason != "revoked" {
		t.Fatalf("exit code %d reason %q", code, app.byeReason)
	}
	if states, _ := loadStates(); len(states) != 0 {
		t.Fatalf("pairing still saved: %+v", states)
	}
	if ids := goneIDs(); len(ids) != 1 || ids[0] != "p1" {
		t.Fatalf("autostart / restart.bat not dropped: %v", ids)
	}
}
