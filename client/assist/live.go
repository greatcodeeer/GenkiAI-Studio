package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"image/jpeg"
	"io"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
)

// Live phone view (contract B of 「连接你的 iPhone」, 2026-11-21): Studio sends `live` with the text of
// skills/remote-iphone/iphone.py; this host runs `python3 iphone.py live` (the helper), forwards its JPEG frames as
// binary messages and its status as `liveState`, and feeds the person's taps and keys (`liveIn`) to its stdin. One
// session per connection; a new `live on` replaces the old one. Not a job: no job id, not in hello / status.

const (
	liveFrameMax   = 240 << 10 // a bigger JPEG is dropped: with its header it must stay under Studio's 256 KiB frame limit
	liveStatusMax  = 64 << 10  // an `S` record over this is skipped unread
	liveWindow     = 2         // frames sent and not yet acked
	liveTextsMax   = 32        // state frames waiting to go out; more is a helper gone wild
	liveInputsMax  = 64        // inputs waiting for the helper's stdin; more are dropped
	liveReasonMax  = 300       // bytes of a reason in `liveState`
	liveTermGrace  = 2 * time.Second
	liveDrainWait  = 500 * time.Millisecond // after the helper exits, how long its pipes may still deliver
	liveOldWait    = 15 * time.Second       // how long a new session waits for the one it replaces
	liveFinishWait = 5 * time.Second        // how long a dropped connection or program exit waits for the session
)

var (
	// liveSupported: Windows builds neither advertise `live` nor run the helper (iphone.py needs usbmuxd).
	liveSupported = runtime.GOOS != "windows"
	// livePython is the helper's interpreter; tests point it at a fake helper.
	livePython = "python3"
	// liveWriteTimeout bounds each write of the session: a frame must not hold the socket's single writer (and with it
	// the job frames and pings) for long. A write cut off in the middle closes the connection (coder/websocket).
	liveWriteTimeout = 5 * time.Second
)

// hostCaps is what the hello advertises next to the version.
func hostCaps() []string {
	if liveSupported {
		return []string{"live"}
	}
	return []string{}
}

// liveMsg is one of Studio's `live` / `liveIn` / `liveAck` frames.
type liveMsg struct {
	ID      string          `json:"id"`
	On      bool            `json:"on"`
	Script  string          `json:"script"`
	Sha256  string          `json:"sha256"`
	Fps     *float64        `json:"fps"`
	Scale   *float64        `json:"scale"`
	Quality *float64        `json:"quality"`
	Input   json.RawMessage `json:"input"`
	Seq     int64           `json:"seq"`
}

// onLive serves Studio's live frames; it never blocks the read loop.
func (app *App) onLive(conn *websocket.Conn, t string, data []byte) {
	var m liveMsg
	if json.Unmarshal(data, &m) != nil || m.ID == "" {
		return
	}
	switch {
	case t == "live" && m.On:
		app.liveOn(conn, &m)
	case t == "live":
		if s := app.liveOf(conn, m.ID); s != nil {
			s.stop("stopped")
		}
	case t == "liveIn":
		if s := app.liveOf(conn, m.ID); s != nil {
			s.input(m.Input)
		}
	case t == "liveAck":
		if s := app.liveOf(conn, m.ID); s != nil {
			s.ack(m.Seq)
		}
	}
}

// liveOn starts a session; the one it replaces is stopped and the new helper starts once the old one is gone. The id
// of the running session again is a no-op: its `ended` would otherwise follow the new `starting` under the same id.
func (app *App) liveOn(conn *websocket.Conn, m *liveMsg) {
	app.liveMu.Lock()
	old := app.live
	if old != nil && old.id == m.ID && old.conn == conn {
		app.liveMu.Unlock()
		return
	}
	s := newLiveSession(app, conn, m)
	app.live = s
	app.liveMu.Unlock()
	if old != nil {
		old.stop("stopped")
	}
	go s.run(old)
}

// liveOf is the session with this id on this connection, or nil.
func (app *App) liveOf(conn *websocket.Conn, id string) *liveSession {
	app.liveMu.Lock()
	defer app.liveMu.Unlock()
	if s := app.live; s != nil && s.id == id && s.conn == conn {
		return s
	}
	return nil
}

// endLive stops the session (of this connection; any when conn is nil) and waits a bounded time for its end.
func (app *App) endLive(conn *websocket.Conn, why string) {
	app.liveMu.Lock()
	s := app.live
	app.liveMu.Unlock()
	if s == nil || (conn != nil && s.conn != conn) {
		return
	}
	s.stop(why)
	select {
	case <-s.done:
	case <-time.After(liveFinishWait):
	}
}

func (app *App) clearLive(s *liveSession) {
	app.liveMu.Lock()
	if app.live == s {
		app.live = nil
	}
	app.liveMu.Unlock()
}

// liveCounts are the session's counters for the end line.
type liveCounts struct {
	sent, skipped, tooBig, bad, inputs, inputsDropped int
}

// liveJPEG is a frame waiting for the ack window.
type liveJPEG struct {
	data []byte
	w, h int
}

type liveSession struct {
	app  *App
	conn *websocket.Conn
	id   string
	spec liveMsg
	max  int // largest binary message Studio takes

	quit   chan struct{} // closed by the first stop
	exited chan struct{} // closed once the helper has been waited for
	sendOK chan struct{} // closed when the send loop has left
	done   chan struct{} // closed when the session is over (`ended` went out or could not)
	wake   chan struct{} // the send loop has something to look at
	inputs chan []byte

	cmd *exec.Cmd // the run goroutine's own

	mu       sync.Mutex
	stopping bool
	stopWhy  string
	proc     *os.Process
	stdin    *os.File
	texts    [][]byte
	frame    *liveJPEG // the newest frame not sent yet
	closing  bool      // `ended` is queued: nothing more goes out after it
	seq      int64
	unacked  []int64
	status   string // the helper's error status
	lastErr  string // the helper's last stderr line
	n        liveCounts
}

func newLiveSession(app *App, conn *websocket.Conn, m *liveMsg) *liveSession {
	app.mu.Lock()
	max := app.limits.FrameBytes
	app.mu.Unlock()
	if max <= 0 {
		max = defaultLimits().FrameBytes
	}
	return &liveSession{
		app: app, conn: conn, id: m.ID, spec: *m, max: max,
		quit: make(chan struct{}), exited: make(chan struct{}), sendOK: make(chan struct{}), done: make(chan struct{}),
		wake: make(chan struct{}, 1), inputs: make(chan []byte, liveInputsMax),
	}
}

// run is the session's life: wait for the session it replaces, start the helper, watch it, send `ended` once.
func (s *liveSession) run(old *liveSession) {
	go s.sendLoop()
	if old != nil {
		select {
		case <-old.done:
		case <-time.After(liveOldWait):
		}
	}
	pipes, why := s.start()
	if why == "" {
		why = s.watch(pipes)
	}
	s.finish(why)
}

// stop ends the session: stdin closed, SIGTERM, SIGKILL after liveTermGrace. The first reason is the one `ended` says.
func (s *liveSession) stop(why string) {
	s.mu.Lock()
	first := !s.stopping
	s.stopping = true
	if s.stopWhy == "" {
		s.stopWhy = why
	}
	proc := s.proc
	s.mu.Unlock()
	if !first {
		return
	}
	close(s.quit)
	if proc != nil {
		go s.terminate(proc)
	}
}

func (s *liveSession) terminate(proc *os.Process) {
	s.mu.Lock()
	stdin := s.stdin
	s.mu.Unlock()
	_ = stdin.Close()
	select {
	case <-s.exited:
		return
	default:
	}
	liveSignal(proc, false)
	select {
	case <-s.exited:
	case <-time.After(liveTermGrace):
		select {
		case <-s.exited: // reaped as the grace ran out: its pid may be someone else's by now
		default:
			liveSignal(proc, true)
		}
	}
}

// ─── starting the helper ───────────────────────────────────────────────

// livePipes are this side's ends of the helper's stdout / stderr.
type livePipes struct {
	out, err *os.File
}

// start writes the script and spawns the helper; a non-empty reason means nothing runs.
func (s *liveSession) start() (livePipes, string) {
	if !liveSupported {
		return livePipes{}, "not supported on Windows"
	}
	if why := s.stoppedWhy(); why != "" {
		return livePipes{}, why
	}
	sum, why := liveScriptSum(s.spec.Script, s.spec.Sha256)
	if why != "" {
		return livePipes{}, why
	}
	path, err := writeLiveScript(filepath.Join(stateDir(s.app.st.ProjectID), "live"), sum, s.spec.Script)
	if err != nil {
		return livePipes{}, "cannot write the helper script: " + err.Error()
	}
	python, err := exec.LookPath(livePython)
	if err != nil {
		return livePipes{}, "python3 not found"
	}
	cmd := exec.Command(python, path, "live", "--fps", liveArg(s.spec.Fps, 1, 15, 8), "--scale", liveArg(s.spec.Scale, 25, 100, 50), "--quality", liveArg(s.spec.Quality, 10, 90, 45))
	cmd.Dir = filepath.Dir(path)
	cmd.Env = liveEnv(s.app.st)
	liveDetach(cmd)
	return s.spawn(cmd)
}

func (s *liveSession) stoppedWhy() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.stopping {
		return s.stopWhy
	}
	return ""
}

// spawn starts the helper on pipes of our own: Wait never closes our ends, so a reader can drain what is left after
// the exit, and a grandchild holding stdout cannot make Wait hang. The stop check and Start share one hold of s.mu, so
// a stop either lands before (nothing runs) or finds the process.
func (s *liveSession) spawn(cmd *exec.Cmd) (livePipes, string) {
	inR, inW, err1 := os.Pipe()
	outR, outW, err2 := os.Pipe()
	errR, errW, err3 := os.Pipe()
	if err := errors.Join(err1, err2, err3); err != nil {
		closeFiles(inR, inW, outR, outW, errR, errW)
		return livePipes{}, "cannot start the helper: " + err.Error()
	}
	cmd.Stdin, cmd.Stdout, cmd.Stderr = inR, outW, errW
	s.mu.Lock()
	if s.stopping {
		why := s.stopWhy
		s.mu.Unlock()
		closeFiles(inR, inW, outR, outW, errR, errW)
		return livePipes{}, why
	}
	if err := cmd.Start(); err != nil {
		s.mu.Unlock()
		closeFiles(inR, inW, outR, outW, errR, errW)
		return livePipes{}, "cannot start python3: " + err.Error()
	}
	s.proc, s.stdin = cmd.Process, inW
	s.mu.Unlock()
	closeFiles(inR, outW, errW) // the helper's ends: EOF on ours once it (and anything it started) closes them
	s.cmd = cmd
	s.push(map[string]any{"t": "liveState", "id": s.id, "state": "starting"})
	s.app.ui.log("live phone view on (helper pid %d)", cmd.Process.Pid)
	go s.writeInputs(inW)
	return livePipes{out: outR, err: errR}, ""
}

func closeFiles(fs ...*os.File) {
	for _, f := range fs {
		if f != nil {
			_ = f.Close()
		}
	}
}

// liveScriptSum checks the script against the sha256 Studio sent (hex); a mismatch is refused.
func liveScriptSum(script, want string) (string, string) {
	if script == "" {
		return "", "no helper script in the request"
	}
	sum := sha256.Sum256([]byte(script))
	got := hex.EncodeToString(sum[:])
	if !strings.EqualFold(got, strings.TrimSpace(want)) {
		return "", "the helper script does not match its sha256 — refused"
	}
	return got, ""
}

// writeLiveScript writes iphone-<sha256[:12]>.py (0600) and removes the copies of other versions.
func writeLiveScript(dir, sum, script string) (string, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	path := filepath.Join(dir, "iphone-"+sum[:12]+".py")
	tmp := path + ".tmp"
	_ = os.Remove(tmp) // a leftover keeps its mode; a new file gets 0600
	if err := os.WriteFile(tmp, []byte(script), 0o600); err != nil {
		return "", err
	}
	if err := os.Rename(tmp, path); err != nil {
		return "", err
	}
	if old, _ := filepath.Glob(filepath.Join(dir, "iphone-*.py")); len(old) > 0 {
		for _, p := range old {
			if p != path {
				_ = os.Remove(p)
			}
		}
	}
	return path, nil
}

// liveArg is one of fps / scale / quality as an argument: rounded, within lo..hi, def when Studio sent none.
func liveArg(v *float64, lo, hi, def int) string {
	n := def
	if v != nil && !math.IsNaN(*v) {
		n = int(math.Round(math.Max(float64(lo), math.Min(float64(hi), *v))))
	}
	return fmt.Sprint(n)
}

// liveEnv is a job's environment without a job id: the helper finds the caller's phone binding by project and Studio.
func liveEnv(st *HostState) []string {
	env := make([]string, 0, len(os.Environ())+3)
	for _, kv := range os.Environ() {
		if !strings.HasPrefix(kv, "GENKIAI_JOB_ID=") {
			env = append(env, kv)
		}
	}
	return append(env, pairingEnv(st)...)
}

// ─── while the helper runs ─────────────────────────────────────────────

// watch reads the helper until it exits and returns why the session ended.
func (s *liveSession) watch(p livePipes) string {
	var readers sync.WaitGroup
	readers.Add(2)
	go func() { defer readers.Done(); s.readRecords(p.out) }()
	go func() { defer readers.Done(); s.readStderr(p.err) }()
	err := s.cmd.Wait()
	close(s.exited)
	s.mu.Lock()
	stdin := s.stdin
	s.mu.Unlock()
	_ = stdin.Close()
	drained := make(chan struct{})
	go func() { readers.Wait(); close(drained) }()
	select {
	case <-drained:
	case <-time.After(liveDrainWait): // something the helper started still holds a pipe
	}
	closeFiles(p.out, p.err)
	<-drained
	return s.endReason(err)
}

// endReason: our stop, else the helper's error status, else its last stderr line, else how it exited.
func (s *liveSession) endReason(err error) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	switch {
	case s.stopWhy != "":
		return s.stopWhy
	case s.status != "":
		return s.status
	case s.lastErr != "":
		return s.lastErr
	}
	var ee *exec.ExitError
	switch {
	case err == nil:
		return "the helper exited"
	case errors.As(err, &ee) && ee.ExitCode() >= 0:
		return fmt.Sprintf("the helper exited with code %d", ee.ExitCode())
	case errors.As(err, &ee):
		return "the helper was ended by a signal: " + ee.String()
	}
	return "the helper failed: " + err.Error()
}

// readRecords reads the helper's stdout records ([type][u32 BE length][payload]) as fast as they come: a frame only
// replaces the one waiting, so the pipe never fills while the network is slow.
func (s *liveSession) readRecords(r io.Reader) {
	br := bufio.NewReaderSize(r, 64<<10)
	var head [5]byte
	for {
		if _, err := io.ReadFull(br, head[:]); err != nil {
			return
		}
		typ, n := head[0], int64(binary.BigEndian.Uint32(head[1:]))
		limit := int64(0)
		switch typ {
		case 'J':
			limit = liveFrameMax
		case 'S':
			limit = liveStatusMax
		}
		if n > limit {
			if typ == 'J' {
				s.count(func(c *liveCounts) { c.tooBig++ })
			}
			if _, err := io.CopyN(io.Discard, br, n); err != nil {
				return
			}
			continue
		}
		payload := make([]byte, n)
		if _, err := io.ReadFull(br, payload); err != nil {
			return
		}
		switch typ {
		case 'J':
			s.onJPEG(payload)
		case 'S':
			s.onStatus(payload)
		}
	}
}

func (s *liveSession) count(f func(*liveCounts)) {
	s.mu.Lock()
	f(&s.n)
	s.mu.Unlock()
}

// onJPEG keeps the newest frame for the send loop; w / h come from the JPEG header.
func (s *liveSession) onJPEG(data []byte) {
	cfg, err := jpeg.DecodeConfig(bytes.NewReader(data))
	s.mu.Lock()
	switch {
	case err != nil || cfg.Width <= 0 || cfg.Height <= 0:
		s.n.bad++
	default:
		if s.frame != nil {
			s.n.skipped++
		}
		s.frame = &liveJPEG{data: data, w: cfg.Width, h: cfg.Height}
	}
	s.mu.Unlock()
	s.poke()
}

// onStatus: `live` goes to Studio with the screen size in points; `error` is kept as the reason for `ended`.
func (s *liveSession) onStatus(payload []byte) {
	var st struct {
		State  string  `json:"state"`
		W      float64 `json:"w"`
		H      float64 `json:"h"`
		Reason string  `json:"reason"`
	}
	if json.Unmarshal(payload, &st) != nil {
		return
	}
	switch st.State {
	case "live":
		s.push(map[string]any{"t": "liveState", "id": s.id, "state": "live", "w": st.W, "h": st.H})
	case "error":
		if why := oneLine(st.Reason); why != "" {
			s.mu.Lock()
			s.status = why
			s.mu.Unlock()
		}
	}
}

// readStderr keeps the last non-empty line (the helper's log); a line longer than the buffer is read to its end.
func (s *liveSession) readStderr(r io.Reader) {
	br := bufio.NewReaderSize(r, 4096)
	var line []byte
	for {
		chunk, err := br.ReadSlice('\n')
		if len(line) < 1024 {
			line = append(line, chunk...)
		}
		if errors.Is(err, bufio.ErrBufferFull) {
			continue
		}
		if t := oneLine(string(line)); t != "" {
			s.mu.Lock()
			s.lastErr = t
			s.mu.Unlock()
			s.app.ui.detail("live %s: %s", shortID(s.id), t)
		}
		line = line[:0]
		if err != nil {
			return
		}
	}
}

// oneLine makes a reason fit liveState: one line, at most liveReasonMax bytes.
func oneLine(s string) string {
	s = strings.Join(strings.Fields(s), " ")
	return clipBytes(s, liveReasonMax)
}

// ─── inputs ────────────────────────────────────────────────────────────

// liveInput is the one shape of an input the helper reads; re-marshalling it drops everything else, and JSON escaping
// keeps each input on one line.
type liveInput struct {
	T    string   `json:"t"`
	X    *float64 `json:"x,omitempty"`
	Y    *float64 `json:"y,omitempty"`
	X1   *float64 `json:"x1,omitempty"`
	Y1   *float64 `json:"y1,omitempty"`
	X2   *float64 `json:"x2,omitempty"`
	Y2   *float64 `json:"y2,omitempty"`
	Ms   *float64 `json:"ms,omitempty"`
	Text *string  `json:"text,omitempty"`
	Key  *string  `json:"key,omitempty"`
}

var liveInputKinds = map[string]bool{"tap": true, "long": true, "swipe": true, "text": true, "key": true}

// liveInputLine is the stdin line for one input, nil for anything that is not one.
func liveInputLine(raw json.RawMessage) []byte {
	var in liveInput
	if len(raw) == 0 || json.Unmarshal(raw, &in) != nil || !liveInputKinds[in.T] {
		return nil
	}
	line, err := json.Marshal(in)
	if err != nil {
		return nil
	}
	return append(line, '\n')
}

// input queues one input for the helper's stdin; a full queue (a helper that stopped reading) drops it.
func (s *liveSession) input(raw json.RawMessage) {
	line := liveInputLine(raw)
	if line == nil {
		return
	}
	select {
	case <-s.quit:
		return
	default:
	}
	select {
	case s.inputs <- line:
		s.count(func(c *liveCounts) { c.inputs++ })
	default:
		s.count(func(c *liveCounts) { c.inputsDropped++ })
	}
}

// writeInputs feeds stdin in order; a write blocked on a helper that does not read ends when stop closes stdin.
func (s *liveSession) writeInputs(w *os.File) {
	for {
		select {
		case <-s.quit:
			return
		case <-s.exited:
			return
		case line := <-s.inputs:
			if _, err := w.Write(line); err != nil {
				return
			}
		}
	}
}

// ─── sending ───────────────────────────────────────────────────────────

// ack frees the window for every frame up to seq.
func (s *liveSession) ack(seq int64) {
	s.mu.Lock()
	kept := s.unacked[:0]
	for _, n := range s.unacked {
		if n > seq {
			kept = append(kept, n)
		}
	}
	s.unacked = kept
	s.mu.Unlock()
	s.poke()
}

func (s *liveSession) poke() {
	select {
	case s.wake <- struct{}{}:
	default:
	}
}

// push queues a state frame; nothing goes out after `ended`.
func (s *liveSession) push(frame map[string]any) {
	raw, err := json.Marshal(frame)
	if err != nil {
		return
	}
	s.mu.Lock()
	ok := !s.closing && (len(s.texts) < liveTextsMax || frame["state"] == "ended")
	if ok {
		s.texts = append(s.texts, raw)
	}
	s.mu.Unlock()
	s.poke()
}

// sendLoop is the session's only writer, so `starting` comes before `live` and `ended` is last. State frames go
// first; a frame goes when fewer than liveWindow are unacked.
func (s *liveSession) sendLoop() {
	defer close(s.sendOK)
	for {
		typ, msg, seq, more := s.next()
		if !more {
			return
		}
		if msg == nil {
			<-s.wake
			continue
		}
		ctx, cancel := context.WithTimeout(context.Background(), liveWriteTimeout)
		err := s.conn.Write(ctx, typ, msg)
		cancel()
		if seq > 0 {
			s.sent(seq, err == nil)
		}
	}
}

// next picks what to write: a state frame, a frame the window lets through, nothing yet (nil), or the end (!more).
func (s *liveSession) next() (websocket.MessageType, []byte, int64, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.texts) > 0 {
		msg := s.texts[0]
		s.texts = s.texts[1:]
		return websocket.MessageText, msg, 0, true
	}
	if s.closing {
		return 0, nil, 0, false
	}
	if s.frame == nil || len(s.unacked) >= liveWindow {
		return 0, nil, 0, true
	}
	f := s.frame
	s.frame = nil
	msg := liveFrameMessage(s.id, s.seq+1, f)
	if len(msg) > s.max {
		s.n.tooBig++
		return 0, nil, 0, true
	}
	s.seq++
	s.unacked = append(s.unacked, s.seq)
	return websocket.MessageBinary, msg, s.seq, true
}

// sent settles a frame write: a frame that did not go out will never be acked, so it leaves the window.
func (s *liveSession) sent(seq int64, ok bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if ok {
		s.n.sent++
		return
	}
	for i, n := range s.unacked {
		if n == seq {
			s.unacked = append(s.unacked[:i], s.unacked[i+1:]...)
			break
		}
	}
}

// liveFrameHeader is the JSON in front of each JPEG; w / h are the JPEG's pixels.
type liveFrameHeader struct {
	T   string `json:"t"`
	ID  string `json:"id"`
	Seq int64  `json:"seq"`
	W   int    `json:"w"`
	H   int    `json:"h"`
}

// liveFrameMessage is one binary message: [u32 BE header length][header JSON][JPEG].
func liveFrameMessage(id string, seq int64, f *liveJPEG) []byte {
	head, _ := json.Marshal(liveFrameHeader{T: "liveFrame", ID: id, Seq: seq, W: f.w, H: f.h})
	msg := make([]byte, 4, 4+len(head)+len(f.data))
	binary.BigEndian.PutUint32(msg, uint32(len(head)))
	msg = append(msg, head...)
	return append(msg, f.data...)
}

// finish sends `ended` once, waits for the send loop to write it, and leaves the app.
func (s *liveSession) finish(why string) {
	why = oneLine(why)
	s.push(map[string]any{"t": "liveState", "id": s.id, "state": "ended", "reason": why})
	s.mu.Lock()
	s.closing = true
	n := s.n
	ran := s.proc != nil
	s.mu.Unlock()
	s.poke()
	<-s.sendOK
	s.app.clearLive(s)
	if ran {
		s.app.ui.log("live phone view ended: %s (%d frames, %d skipped, %d too big, %d inputs)", why, n.sent, n.skipped, n.tooBig, n.inputs)
	} else {
		s.app.ui.detail("live %s refused: %s", shortID(s.id), why)
	}
	close(s.done)
}
