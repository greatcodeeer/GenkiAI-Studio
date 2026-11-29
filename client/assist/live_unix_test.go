//go:build !windows

package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"image"
	"image/jpeg"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// Live phone view (contract B): the helper is this test binary (TestMain runs fakeLiveHelper when fakeHelperEnv is
// set), started by the code under test as `<interpreter> <script> live --fps …`; the script it gets is a JSON config
// that picks its behaviour and names a record file where it notes what it saw. Studio is a real socket.

const (
	fakeHelperEnv = "GENKIAI_TEST_LIVE_HELPER"
	fakeMainEnv   = "GENKIAI_TEST_RUN_MAIN"
)

func TestMain(m *testing.M) {
	switch {
	case os.Getenv(fakeHelperEnv) != "":
		os.Exit(fakeLiveHelper(os.Args[1:]))
	case os.Getenv(fakeMainEnv) != "":
		main()
		os.Exit(0)
	}
	os.Exit(m.Run())
}

// ─── the fake helper ───────────────────────────────────────────────────

type fakeHelperConfig struct {
	Mode   string `json:"mode"`
	Record string `json:"record"`
	Pad    string `json:"pad,omitempty"` // makes the `live` frame as big as the real iphone.py
}

func helperRecord(typ byte, payload []byte) {
	buf := make([]byte, 5, 5+len(payload))
	buf[0] = typ
	binary.BigEndian.PutUint32(buf[1:], uint32(len(payload)))
	_, _ = os.Stdout.Write(append(buf, payload...))
}

func helperStatus(v any) {
	raw, _ := json.Marshal(v)
	helperRecord('S', raw)
}

func jpegOf(w, h int) []byte {
	var b bytes.Buffer
	_ = jpeg.Encode(&b, image.NewGray(image.Rect(0, 0, w, h)), nil)
	return b.Bytes()
}

func fakeLiveHelper(args []string) int {
	raw, err := os.ReadFile(args[0])
	var cfg fakeHelperConfig
	if err != nil || json.Unmarshal(raw, &cfg) != nil {
		return 9
	}
	rec, err := os.OpenFile(cfg.Record, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return 9
	}
	note := func(format string, a ...any) { fmt.Fprintf(rec, format+"\n", a...) }
	cwd, _ := os.Getwd()
	note("pid %d", os.Getpid())
	note("args %s", strings.Join(args[1:], " "))
	jobID, hasJobID := os.LookupEnv("GENKIAI_JOB_ID")
	note("env %s|%s|%s|%s|%v", os.Getenv("GENKIAI_PROJECT_ID"), os.Getenv("GENKIAI_ASSIST_BASE"), os.Getenv("GENKIAI_ASSIST_VERSION"), jobID, hasJobID)
	note("cwd %s", cwd)
	switch cfg.Mode {
	case "echo": // one frame per input line, 100+n px wide
		helperStatus(map[string]any{"state": "live", "w": 375, "h": 667, "udid": "fake"})
		sc := bufio.NewScanner(os.Stdin)
		for n := 1; sc.Scan(); n++ {
			note("in %s", sc.Text())
			helperRecord('J', jpegOf(100+n, 50))
			note("emitted %d", n)
		}
		note("eof")
	case "big": // too big, unknown type, not a JPEG, then a good one
		helperStatus(map[string]any{"state": "live", "w": 375, "h": 667})
		helperRecord('J', make([]byte, liveFrameMax+1))
		helperRecord('X', []byte("ignored"))
		helperRecord('J', []byte("not a jpeg"))
		helperRecord('J', jpegOf(7, 9))
		note("emitted")
		_, _ = io.Copy(io.Discard, os.Stdin)
	case "error":
		helperStatus(map[string]any{"state": "error", "reason": "the phone is not set up\n  — run Set up"})
		fmt.Fprintln(os.Stderr, "live: giving up")
		return 1
	case "stderr":
		fmt.Fprintln(os.Stderr, "live: starting")
		fmt.Fprintln(os.Stderr, "WDA did not answer on the phone")
		return 3
	case "exit":
		return 2
	case "stubborn": // ignores SIGTERM and the end of stdin
		signal.Ignore(syscall.SIGTERM)
		helperStatus(map[string]any{"state": "live", "w": 375, "h": 667})
		_, _ = io.Copy(io.Discard, os.Stdin)
		note("eof")
		time.Sleep(time.Hour)
	}
	return 0
}

// ─── the fake Studio ───────────────────────────────────────────────────

type studioMsg struct {
	typ  websocket.MessageType
	data []byte
}

// studioConn is one accepted host connection: its hello, and every message it sent after that.
type studioConn struct {
	c     *websocket.Conn
	hello map[string]any
	msgs  chan studioMsg
}

// liveStudio challenges, reads the hello, welcomes, then queues what the host sends.
func liveStudio(t *testing.T) (*httptest.Server, <-chan *studioConn) {
	t.Helper()
	conns := make(chan *studioConn, 4)
	mux := http.NewServeMux()
	mux.HandleFunc("/remote-assist/ws", func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer c.CloseNow()
		c.SetReadLimit(1 << 20)
		ctx := r.Context()
		if !writeFrames(ctx, c, `{"t":"challenge","nonce":"`+testNonce+`"}`) {
			return
		}
		_, raw, err := c.Read(ctx)
		if err != nil {
			return
		}
		sc := &studioConn{c: c, msgs: make(chan studioMsg, 1024)}
		if json.Unmarshal(raw, &sc.hello) != nil || !writeFrames(ctx, c, welcomeTest) {
			return
		}
		conns <- sc
		defer close(sc.msgs)
		for {
			typ, data, err := c.Read(ctx)
			if err != nil {
				return
			}
			sc.msgs <- studioMsg{typ, data}
		}
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv, conns
}

func (sc *studioConn) send(t *testing.T, v any) {
	t.Helper()
	raw, _ := json.Marshal(v)
	if err := sc.c.Write(context.Background(), websocket.MessageText, raw); err != nil {
		t.Fatalf("send: %v", err)
	}
}

// nextLive is the next liveState or frame (heartbeats skipped); ok false when none came within d.
func (sc *studioConn) nextLive(d time.Duration) (studioMsg, bool) {
	deadline := time.After(d)
	for {
		select {
		case m, open := <-sc.msgs:
			if !open {
				return studioMsg{}, false
			}
			if m.typ == websocket.MessageBinary || strings.Contains(string(m.data), `"t":"liveState"`) {
				return m, true
			}
		case <-deadline:
			return studioMsg{}, false
		}
	}
}

// expectState wants the next live message to be this state of this session.
func (sc *studioConn) expectState(t *testing.T, id, state string) map[string]any {
	t.Helper()
	m, ok := sc.nextLive(10 * time.Second)
	if !ok {
		t.Fatalf("no liveState %s for %s", state, id)
	}
	var f map[string]any
	if m.typ != websocket.MessageText || json.Unmarshal(m.data, &f) != nil || f["id"] != id || f["state"] != state {
		t.Fatalf("want liveState %s for %s, got %s", state, id, describe(m))
	}
	return f
}

// expectFrame wants the next live message to be a frame; the header's w / h must be the JPEG's.
func (sc *studioConn) expectFrame(t *testing.T) liveFrameHeader {
	t.Helper()
	m, ok := sc.nextLive(10 * time.Second)
	if !ok || m.typ != websocket.MessageBinary || len(m.data) < 4 {
		t.Fatalf("want a frame, got %s", describe(m))
	}
	n := int(binary.BigEndian.Uint32(m.data))
	var h liveFrameHeader
	if 4+n > len(m.data) || json.Unmarshal(m.data[4:4+n], &h) != nil || h.T != "liveFrame" {
		t.Fatalf("bad frame header %q", m.data[:min(len(m.data), 120)])
	}
	cfg, err := jpeg.DecodeConfig(bytes.NewReader(m.data[4+n:]))
	if err != nil || cfg.Width != h.W || cfg.Height != h.H {
		t.Fatalf("header %+v, JPEG %dx%d (%v)", h, cfg.Width, cfg.Height, err)
	}
	return h
}

// quiet wants no live message for d.
func (sc *studioConn) quiet(t *testing.T, d time.Duration) {
	t.Helper()
	if m, ok := sc.nextLive(d); ok {
		t.Fatalf("unexpected %s", describe(m))
	}
}

func describe(m studioMsg) string {
	if m.typ == websocket.MessageBinary {
		return fmt.Sprintf("binary message of %d bytes", len(m.data))
	}
	if m.data == nil {
		return "nothing"
	}
	return string(m.data)
}

// ─── the rig ───────────────────────────────────────────────────────────

type liveRig struct {
	app   *App
	sc    *studioConn
	conns <-chan *studioConn
	log   *lockedBuffer
	stop  func()
}

// newLiveRig runs the program against the fake Studio with the fake helper as its python3.
func newLiveRig(t *testing.T) *liveRig {
	t.Helper()
	srv, conns := liveStudio(t)
	app := testApp(t, srv, 16)
	if err := saveState(app.st); err != nil {
		t.Fatal(err)
	}
	log := &lockedBuffer{}
	app.ui.out = log
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	old := livePython
	livePython = exe
	t.Cleanup(func() { livePython = old })
	t.Setenv(fakeHelperEnv, "1")
	ctx, cancel := context.WithCancel(context.Background())
	codeCh := make(chan int, 1)
	go func() { codeCh <- app.run(ctx) }()
	var once sync.Once
	stop := func() {
		once.Do(func() {
			cancel()
			select {
			case <-codeCh:
			case <-time.After(15 * time.Second):
				t.Error("run did not return")
			}
		})
	}
	t.Cleanup(stop)
	select {
	case sc := <-conns:
		return &liveRig{app: app, sc: sc, conns: conns, log: log, stop: stop}
	case <-time.After(10 * time.Second):
		t.Fatal("the program did not connect")
	}
	return nil
}

// liveOn asks for a session with the fake helper in this mode; it returns the helper's record file.
func (r *liveRig) liveOn(t *testing.T, id, mode string, extra map[string]any) (record, script string) {
	t.Helper()
	record = filepath.Join(t.TempDir(), id+".rec")
	cfg := fakeHelperConfig{Mode: mode, Record: record}
	if extra["pad"] != nil {
		cfg.Pad = extra["pad"].(string)
	}
	raw, _ := json.Marshal(cfg)
	script = string(raw)
	sum := sha256.Sum256(raw)
	frame := map[string]any{"t": "live", "id": id, "on": true, "script": script, "sha256": hex.EncodeToString(sum[:])}
	for k, v := range extra {
		if k != "pad" {
			frame[k] = v
		}
	}
	r.sc.send(t, frame)
	return record, script
}

func (r *liveRig) input(t *testing.T, id string, input string) {
	t.Helper()
	r.sc.send(t, map[string]any{"t": "liveIn", "id": id, "input": json.RawMessage(input)})
}

func (r *liveRig) ack(t *testing.T, id string, seq int) {
	t.Helper()
	r.sc.send(t, map[string]any{"t": "liveAck", "id": id, "seq": seq})
}

func (r *liveRig) off(t *testing.T, id string) {
	t.Helper()
	r.sc.send(t, map[string]any{"t": "live", "id": id, "on": false})
}

// noSession waits until the program holds no live session.
func (r *liveRig) noSession(t *testing.T) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		r.app.liveMu.Lock()
		s := r.app.live
		r.app.liveMu.Unlock()
		if s == nil {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("the live session is still held")
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// recordLines waits until the record has a line starting with want, then returns the lines with that prefix.
func recordLines(t *testing.T, path, prefix, want string) []string {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for {
		raw, _ := os.ReadFile(path)
		var out []string
		found := false
		for _, l := range strings.Split(string(raw), "\n") {
			if strings.HasPrefix(l, prefix) {
				out = append(out, strings.TrimPrefix(l, prefix))
			}
			if strings.HasPrefix(l, want) {
				found = true
			}
		}
		if found {
			return out
		}
		if time.Now().After(deadline) {
			t.Fatalf("record %s never had %q: %q", path, want, raw)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func helperPid(t *testing.T, record string) int {
	t.Helper()
	lines := recordLines(t, record, "pid ", "pid ")
	pid, err := strconv.Atoi(lines[0])
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if alive(pid) {
			_ = syscall.Kill(pid, syscall.SIGKILL)
		}
	})
	return pid
}

func wantGone(t *testing.T, pid int) {
	t.Helper()
	if !waitGone(pid, time.Now().Add(5*time.Second)) {
		t.Fatalf("helper %d still runs", pid)
	}
}

// ─── tests ─────────────────────────────────────────────────────────────

func TestLiveHelloAdvertisesTheCap(t *testing.T) {
	r := newLiveRig(t)
	agent, _ := r.sc.hello["agent"].(map[string]any)
	caps, _ := agent["caps"].([]any)
	if agent["version"] != version || len(caps) != 1 || caps[0] != "live" {
		t.Fatalf("hello agent %v", r.sc.hello["agent"])
	}
}

// Frames carry the header with the JPEG's size, at most two go unacked and a blocked window keeps only the newest;
// inputs reach stdin re-marshalled; the helper gets the arguments, the script and the job environment without a job
// id; `live off` ends it with one `ended`.
func TestLiveFramesWindowAndInputs(t *testing.T) {
	t.Setenv("GENKIAI_JOB_ID", "leaked-from-a-job")
	r := newLiveRig(t)
	pad := strings.Repeat("x", 100<<10) // a `live` frame as large as one carrying iphone.py (~70 KB), over coder's 32 KB default
	rec, script := r.liveOn(t, "L1", "echo", map[string]any{"fps": 12, "scale": 60, "quality": 30.4, "pad": pad})
	r.sc.expectState(t, "L1", "starting")
	if st := r.sc.expectState(t, "L1", "live"); st["w"] != 375.0 || st["h"] != 667.0 {
		t.Fatalf("live state %v", st)
	}
	pid := helperPid(t, rec)
	if args := recordLines(t, rec, "args ", "args "); args[0] != "live --fps 12 --scale 60 --quality 30" {
		t.Fatalf("args %q", args[0])
	}
	if env := recordLines(t, rec, "env ", "env "); env[0] != "p1|"+r.app.st.Base+"|"+version+"||false" {
		t.Fatalf("env %q", env[0])
	}
	sum := sha256.Sum256([]byte(script))
	path := filepath.Join(stateDir("p1"), "live", "iphone-"+hex.EncodeToString(sum[:])[:12]+".py")
	if st, err := os.Stat(path); err != nil || st.Mode().Perm() != 0o600 {
		t.Fatalf("script file %s: %v %v", path, st, err)
	}
	if raw, _ := os.ReadFile(path); string(raw) != script {
		t.Fatal("script file differs from the frame")
	}
	if cwd := recordLines(t, rec, "cwd ", "cwd "); !strings.HasSuffix(cwd[0], filepath.Join("p1", "live")) {
		t.Fatalf("cwd %q", cwd[0])
	}

	r.input(t, "L1", `{"t":"tap","x":0.5,"y":0.25,"evil":"$(touch /tmp/x)"}`)
	if h := r.sc.expectFrame(t); h.ID != "L1" || h.Seq != 1 || h.W != 101 || h.H != 50 {
		t.Fatalf("frame %+v", h)
	}
	r.input(t, "L1", `{"t":"text","text":"a\nb"}`)
	if h := r.sc.expectFrame(t); h.Seq != 2 || h.W != 102 {
		t.Fatalf("frame %+v", h)
	}
	// window full: three more frames come from the helper, none goes out
	r.input(t, "L1", `{"t":"rm","x":1}`)           // not an input
	r.input(t, "other", `{"t":"tap","x":0,"y":0}`) // not this session
	r.input(t, "L1", `{"t":"key","key":"home"}`)
	r.input(t, "L1", `{"t":"swipe","x1":0,"y1":0.9,"x2":0,"y2":0.1,"ms":250}`)
	r.input(t, "L1", `{"t":"long","x":0,"y":0,"ms":800}`)
	recordLines(t, rec, "in ", "emitted 5")
	r.sc.quiet(t, 400*time.Millisecond)
	r.ack(t, "L1", 1)
	if h := r.sc.expectFrame(t); h.Seq != 3 || h.W != 105 {
		t.Fatalf("after the ack want the newest frame (w 105) as seq 3, got %+v", h)
	}
	r.sc.quiet(t, 300*time.Millisecond)
	r.ack(t, "L1", 3) // acks 2 and 3: nothing is waiting
	r.sc.quiet(t, 300*time.Millisecond)
	r.input(t, "L1", `{"t":"tap","x":1,"y":1}`)
	if h := r.sc.expectFrame(t); h.Seq != 4 || h.W != 106 {
		t.Fatalf("frame %+v", h)
	}
	ins := recordLines(t, rec, "in ", "emitted 6")
	want := []string{`{"t":"tap","x":0.5,"y":0.25}`, `{"t":"text","text":"a\nb"}`, `{"t":"key","key":"home"}`,
		`{"t":"swipe","x1":0,"y1":0.9,"x2":0,"y2":0.1,"ms":250}`, `{"t":"long","x":0,"y":0,"ms":800}`, `{"t":"tap","x":1,"y":1}`}
	if strings.Join(ins, "\n") != strings.Join(want, "\n") {
		t.Fatalf("stdin lines\n%s\nwant\n%s", strings.Join(ins, "\n"), strings.Join(want, "\n"))
	}

	r.off(t, "L1")
	if st := r.sc.expectState(t, "L1", "ended"); st["reason"] != "stopped" {
		t.Fatalf("ended %v", st)
	}
	r.sc.quiet(t, 500*time.Millisecond)
	wantGone(t, pid)
	r.noSession(t)
	if !strings.Contains(r.log.String(), "live phone view ended: stopped (4 frames, 2 skipped, 0 too big, 6 inputs)") {
		t.Fatalf("log %q", r.log.String())
	}
}

func TestLiveDropsOversizedAndBadFrames(t *testing.T) {
	r := newLiveRig(t)
	rec, _ := r.liveOn(t, "B1", "big", nil)
	r.sc.expectState(t, "B1", "starting")
	r.sc.expectState(t, "B1", "live")
	if h := r.sc.expectFrame(t); h.Seq != 1 || h.W != 7 || h.H != 9 {
		t.Fatalf("frame %+v", h)
	}
	recordLines(t, rec, "", "emitted")
	r.sc.quiet(t, 300*time.Millisecond)
	r.app.liveMu.Lock()
	s := r.app.live
	r.app.liveMu.Unlock()
	s.mu.Lock()
	n := s.n
	s.mu.Unlock()
	if n.tooBig != 1 || n.bad != 1 || n.sent != 1 {
		t.Fatalf("counts %+v", n)
	}
	r.off(t, "B1")
	r.sc.expectState(t, "B1", "ended")
}

// A helper that ends by itself: its error status, else its last stderr line, else its exit code.
func TestLiveHelperExitEndsTheSession(t *testing.T) {
	r := newLiveRig(t)
	for _, c := range []struct{ id, mode, reason string }{
		{"E1", "error", "the phone is not set up — run Set up"},
		{"E2", "stderr", "WDA did not answer on the phone"},
		{"E3", "exit", "the helper exited with code 2"},
	} {
		rec, _ := r.liveOn(t, c.id, c.mode, nil)
		r.sc.expectState(t, c.id, "starting")
		if st := r.sc.expectState(t, c.id, "ended"); st["reason"] != c.reason {
			t.Fatalf("%s: ended %v", c.mode, st)
		}
		r.sc.quiet(t, 300*time.Millisecond)
		wantGone(t, helperPid(t, rec))
		r.noSession(t)
	}
}

// SIGTERM ignored and stdin's end too: SIGKILL after the grace.
func TestLiveStopKillsAStubbornHelper(t *testing.T) {
	r := newLiveRig(t)
	rec, _ := r.liveOn(t, "S1", "stubborn", nil)
	r.sc.expectState(t, "S1", "starting")
	r.sc.expectState(t, "S1", "live")
	pid := helperPid(t, rec)
	start := time.Now()
	r.off(t, "S1")
	r.sc.expectState(t, "S1", "ended")
	if d := time.Since(start); d < liveTermGrace-200*time.Millisecond {
		t.Fatalf("ended after %s, before the grace", d)
	}
	recordLines(t, rec, "", "eof") // stdin was closed first
	wantGone(t, pid)
}

// A new `live on` stops the old session (one `ended`) before the new helper starts; frames and inputs of the old id
// go nowhere; the id of the running session again is a no-op.
func TestLiveNewSessionReplacesTheOld(t *testing.T) {
	r := newLiveRig(t)
	recA, _ := r.liveOn(t, "A", "echo", nil)
	r.sc.expectState(t, "A", "starting")
	r.sc.expectState(t, "A", "live")
	pidA := helperPid(t, recA)
	recB, _ := r.liveOn(t, "B", "echo", nil)
	if st := r.sc.expectState(t, "A", "ended"); st["reason"] != "stopped" {
		t.Fatalf("ended %v", st)
	}
	r.sc.expectState(t, "B", "starting")
	r.sc.expectState(t, "B", "live")
	wantGone(t, pidA)
	r.input(t, "A", `{"t":"tap","x":0.1,"y":0.1}`)
	r.input(t, "B", `{"t":"tap","x":0.2,"y":0.2}`)
	if h := r.sc.expectFrame(t); h.ID != "B" || h.Seq != 1 {
		t.Fatalf("frame %+v", h)
	}
	if ins := recordLines(t, recB, "in ", "emitted 1"); len(ins) != 1 || ins[0] != `{"t":"tap","x":0.2,"y":0.2}` {
		t.Fatalf("B got %q", ins)
	}
	if raw, _ := os.ReadFile(recA); strings.Contains(string(raw), "in ") {
		t.Fatalf("A got an input: %q", raw)
	}
	r.liveOn(t, "B", "echo", nil)
	r.sc.quiet(t, 400*time.Millisecond)
	r.off(t, "B")
	r.sc.expectState(t, "B", "ended")
	r.sc.quiet(t, 300*time.Millisecond)
}

func TestLiveRefusesAScriptThatDoesNotMatch(t *testing.T) {
	r := newLiveRig(t)
	rec := filepath.Join(t.TempDir(), "x.rec")
	script := `{"mode":"echo","record":"` + rec + `"}`
	r.sc.send(t, map[string]any{"t": "live", "id": "M1", "on": true, "script": script, "sha256": strings.Repeat("ab", 32)})
	if st := r.sc.expectState(t, "M1", "ended"); !strings.Contains(st["reason"].(string), "sha256") {
		t.Fatalf("ended %v", st)
	}
	if _, err := os.Stat(filepath.Join(stateDir("p1"), "live")); !os.IsNotExist(err) {
		t.Fatalf("script directory written: %v", err)
	}
	if _, err := os.Stat(rec); !os.IsNotExist(err) {
		t.Fatal("the helper ran")
	}
	r.noSession(t)
}

func TestLiveConnectionCloseStopsTheHelper(t *testing.T) {
	r := newLiveRig(t)
	rec, _ := r.liveOn(t, "C1", "echo", nil)
	r.sc.expectState(t, "C1", "starting")
	r.sc.expectState(t, "C1", "live")
	pid := helperPid(t, rec)
	_ = r.sc.c.CloseNow()
	wantGone(t, pid)
	r.noSession(t)
}

// Program exit: the helper is stopped and `ended` goes out before the socket closes.
func TestLiveProgramExitStopsTheHelper(t *testing.T) {
	r := newLiveRig(t)
	rec, _ := r.liveOn(t, "X1", "echo", nil)
	r.sc.expectState(t, "X1", "starting")
	r.sc.expectState(t, "X1", "live")
	pid := helperPid(t, rec)
	r.stop()
	if st := r.sc.expectState(t, "X1", "ended"); st["reason"] != "genkiai-assist is stopping" {
		t.Fatalf("ended %v", st)
	}
	wantGone(t, pid)
}

func TestLiveWithoutPython(t *testing.T) {
	r := newLiveRig(t)
	livePython = "genkiai-test-no-such-python3"
	r.liveOn(t, "P1", "echo", nil)
	if st := r.sc.expectState(t, "P1", "ended"); st["reason"] != "python3 not found" {
		t.Fatalf("ended %v", st)
	}
}

// What a Windows build does: no `live` cap in the hello, and `live on` ends at once.
func TestLiveNotSupported(t *testing.T) {
	liveSupported = false
	t.Cleanup(func() { liveSupported = true })
	r := newLiveRig(t)
	agent, _ := r.sc.hello["agent"].(map[string]any)
	if caps, ok := agent["caps"].([]any); !ok || len(caps) != 0 {
		t.Fatalf("hello agent %v", agent)
	}
	rec, _ := r.liveOn(t, "W1", "echo", nil)
	if st := r.sc.expectState(t, "W1", "ended"); st["reason"] != "not supported on Windows" {
		t.Fatalf("ended %v", st)
	}
	if _, err := os.Stat(rec); !os.IsNotExist(err) {
		t.Fatal("the helper ran")
	}
}

// ─── --join over another pairing ───────────────────────────────────────

// joinStudio enrolls every code as host hNew of project `project` and records the token of each /leave.
func joinStudio(t *testing.T, project string) (*httptest.Server, *[]string) {
	t.Helper()
	var mu sync.Mutex
	left := &[]string{}
	mux := http.NewServeMux()
	mux.HandleFunc("/remote-assist/enroll", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, map[string]any{"hostId": "hNew", "token": "tNew", "label": "", "project": map[string]string{"id": project, "name": "iPhone"}})
	})
	mux.HandleFunc("/remote-assist/leave", func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		*left = append(*left, r.Header.Get("Authorization"))
		mu.Unlock()
		writeJSON(w, 200, map[string]any{"ok": true})
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv, left
}

// sandboxedMain runs main in this test binary with a home, config root and PATH of its own: should it get past the
// point under test, it finds no LaunchAgents folder, systemctl or crontab of the real account, and it is killed after
// 20 s instead of connecting forever.
func sandboxedMain(t *testing.T, args ...string) ([]byte, error) {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, exe, args...)
	cmd.Env = append(os.Environ(), fakeMainEnv+"=1", "GENKIAI_ASSIST_BOOT_ID=boot-of-the-test", "HOME="+filepath.Join(root, "home"),
		"XDG_CONFIG_HOME="+filepath.Join(root, "config"), "PATH="+filepath.Join(root, "bin"))
	return cmd.CombinedOutput()
}

// The program itself (this test binary running main): the new pairing is refused with exit 3, the saved one stays
// as it was, and the slot the enrollment took is released with the new token.
func TestJoinRefusesToOverwriteAnotherPairing(t *testing.T) {
	srv, left := joinStudio(t, "staff:abc")
	home := t.TempDir()
	t.Setenv("GENKIAI_ASSIST_HOME", home)
	old := &HostState{Base: "https://old.example", ProjectID: "staff_abc", ProjectName: "Old project", HostID: "h0", Token: "t0"}
	if err := saveState(old); err != nil {
		t.Fatal(err)
	}
	before, _ := os.ReadFile(filepath.Join(home, "staff_abc", "host.json"))
	out, err := sandboxedMain(t, "--join", srv.URL+"/remote-assist/join/CODE", "--no-ui", "--autostart", "off")
	ee, _ := err.(*exec.ExitError)
	if ee == nil || ee.ExitCode() != 3 {
		t.Fatalf("exit %v, output %s", err, out)
	}
	for _, want := range []string{`project "Old project" (staff_abc) on https://old.example`, `"iPhone" (staff:abc)`, "was not saved", "slot in the project was released", "genkiai-assist --project staff_abc --leave", "a new link"} {
		if !strings.Contains(string(out), want) {
			t.Fatalf("output lacks %q:\n%s", want, out)
		}
	}
	if after, _ := os.ReadFile(filepath.Join(home, "staff_abc", "host.json")); !bytes.Equal(before, after) {
		t.Fatalf("the saved pairing changed:\n%s", after)
	}
	if len(*left) != 1 || (*left)[0] != "Bearer tNew" {
		t.Fatalf("leave calls %v", *left)
	}
}

// The real interpreter: python3 runs the script written from the frame, its records come through, and an input
// reaches its stdin. Skipped where python3 is missing.
func TestLiveWithRealPython(t *testing.T) {
	if _, err := exec.LookPath("python3"); err != nil {
		t.Skip("no python3")
	}
	r := newLiveRig(t)
	livePython = "python3"
	rec := filepath.Join(t.TempDir(), "py.rec")
	script := `import base64, json, os, struct, sys
rec = open(` + strconv.Quote(rec) + `, "a")
def out(t, b):
    sys.stdout.buffer.write(t + struct.pack(">I", len(b)) + b)
    sys.stdout.buffer.flush()
rec.write("args " + " ".join(sys.argv[1:]) + "\n")
rec.write("env " + os.environ.get("GENKIAI_PROJECT_ID", "") + "\n")
rec.flush()
out(b"S", json.dumps({"state": "live", "w": 375, "h": 667}).encode())
out(b"J", base64.b64decode("` + base64Of(jpegOf(3, 2)) + `"))
for line in sys.stdin:
    rec.write("in " + line)
    rec.flush()
`
	sum := sha256.Sum256([]byte(script))
	r.sc.send(t, map[string]any{"t": "live", "id": "PY", "on": true, "script": script, "sha256": hex.EncodeToString(sum[:]), "fps": 5})
	r.sc.expectState(t, "PY", "starting")
	r.sc.expectState(t, "PY", "live")
	if h := r.sc.expectFrame(t); h.ID != "PY" || h.Seq != 1 || h.W != 3 || h.H != 2 {
		t.Fatalf("frame %+v", h)
	}
	r.input(t, "PY", `{"t":"key","key":"home"}`)
	if in := recordLines(t, rec, "in ", "in "); in[0] != `{"t":"key","key":"home"}` {
		t.Fatalf("stdin %q", in)
	}
	if args := recordLines(t, rec, "args ", "env "); args[0] != "live --fps 5 --scale 50 --quality 45" {
		t.Fatalf("args %q", args)
	}
	if env := recordLines(t, rec, "env ", "env "); env[0] != "p1" {
		t.Fatalf("env %q", env)
	}
	r.off(t, "PY")
	if st := r.sc.expectState(t, "PY", "ended"); st["reason"] != "stopped" {
		t.Fatalf("ended %v", st)
	}
}

func base64Of(b []byte) string { return base64.StdEncoding.EncodeToString(b) }

// raceJoinStudio answers two enrollments together (each waits for the other), as hosts h1 / h2 with tokens t1 / t2 of
// project staff:abc; it records each /leave and sends `bye replaced` to a host that connects, so a winner exits 0.
func raceJoinStudio(t *testing.T) (*httptest.Server, func() []string) {
	t.Helper()
	var mu sync.Mutex
	var left []string
	n := 0
	both := make(chan struct{})
	mux := http.NewServeMux()
	mux.HandleFunc("/remote-assist/enroll", func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		n++
		i := n
		if n == 2 {
			close(both)
		}
		mu.Unlock()
		select {
		case <-both:
		case <-time.After(15 * time.Second):
		}
		writeJSON(w, 200, map[string]any{"hostId": fmt.Sprintf("h%d", i), "token": fmt.Sprintf("t%d", i), "label": "", "project": map[string]string{"id": "staff:abc", "name": "iPhone"}})
	})
	mux.HandleFunc("/remote-assist/leave", func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		left = append(left, r.Header.Get("Authorization"))
		mu.Unlock()
		writeJSON(w, 200, map[string]any{"ok": true})
	})
	mux.HandleFunc("/remote-assist/ws", func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer c.CloseNow()
		ctx := r.Context()
		if !writeFrames(ctx, c, `{"t":"challenge","nonce":"`+testNonce+`"}`) {
			return
		}
		if _, _, err := c.Read(ctx); err != nil {
			return
		}
		if writeFrames(ctx, c, welcomeTest, `{"t":"bye","reason":"replaced"}`) {
			_, _, _ = c.Read(ctx)
		}
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv, func() []string {
		mu.Lock()
		defer mu.Unlock()
		return append([]string(nil), left...)
	}
}

// Review @ 「连接你的 iPhone」 2–4: two --join runs for the same room at once, both enrolled before either saves. One
// saves and runs; the other is refused (exit 3), leaves the winner's host.json alone and releases its own slot.
func TestConcurrentJoinsOneWins(t *testing.T) {
	srv, left := raceJoinStudio(t)
	home := t.TempDir()
	t.Setenv("GENKIAI_ASSIST_HOME", home)
	type run struct {
		out  []byte
		code int
	}
	runs := make(chan run, 2)
	for i := 0; i < 2; i++ {
		go func() {
			out, err := sandboxedMain(t, "--join", srv.URL+"/remote-assist/join/CODE", "--no-ui", "--autostart", "off")
			code := 0
			if ee, ok := err.(*exec.ExitError); ok {
				code = ee.ExitCode()
			} else if err != nil {
				code = -1
			}
			runs <- run{out, code}
		}()
	}
	var won, lost *run
	for i := 0; i < 2; i++ {
		r := <-runs
		switch r.code {
		case 0:
			won = &r
		case 3:
			lost = &r
		default:
			t.Fatalf("exit %d:\n%s", r.code, r.out)
		}
	}
	if won == nil || lost == nil {
		t.Fatalf("want one winner and one refused run, got winner %v refused %v", won != nil, lost != nil)
	}
	for _, want := range []string{"another genkiai-assist --join paired this machine", "slot in the project was released", "genkiai-assist --project staff:abc"} {
		if !strings.Contains(string(lost.out), want) {
			t.Fatalf("refused run lacks %q:\n%s", want, lost.out)
		}
	}
	saved := savedPairing(filepath.Join(home, "staff_abc"))
	if saved == nil || (saved.Token != "t1" && saved.Token != "t2") {
		t.Fatalf("saved %+v", saved)
	}
	loser := map[string]string{"t1": "t2", "t2": "t1"}[saved.Token]
	if got := left(); len(got) != 1 || got[0] != "Bearer "+loser {
		t.Fatalf("leave calls %v, want the refused run's token %s (winner %s)\nwinner:\n%s", got, loser, saved.Token, won.out)
	}
}
