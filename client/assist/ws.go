package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
)

// Control plane (plan §3.1): one WS, JSON text frames, hello first, `status` every heartbeatMs, reconnect on the outage
// schedule (retry.go). Reconnect approval (2026-10-13): Studio opens with a `challenge` the machine key signs in the
// hello; a boot the project has not allowed yet is held (`hold`) until someone allows it (`welcome`) or denies it.

// closeUnauthorized is Studio's close code for a well-formed token it does not know (revoked): it upgrades first and
// closes with it, because the relay in front would turn an HTTP 401 into 1011.
const closeUnauthorized websocket.StatusCode = 4401

// closeDenied is Studio's close code after `bye denied` (this start was denied, or an earlier denial's cool-down is
// still running); the close alone means the same.
const closeDenied websocket.StatusCode = 4403

// challengeWait is how long the first frame may take after the upgrade. Studio sends its challenge at once; one from
// before 2026-10-13 sends nothing until our hello (and gives us 10 s for it).
var challengeWait = 5 * time.Second

type App struct {
	st        *HostState
	api       *API
	ui        *UI
	meta      HostMeta
	runner    *Runner
	guard     *Guard
	id        *Identity // machine key + boot; nil: a hello without them (as before 2026-10-13)
	startHint string    // how this pairing starts again next time, shown once Studio admits this start

	mu          sync.Mutex
	conn        *websocket.Conn
	limits      Limits
	heartbeat   time.Duration
	online      bool
	onlineSince time.Time
	offlineAt   time.Time
	lastBeat    time.Time
	nextTry     time.Time
	pending     [][]byte // durable frames (start / exit / done) waiting for a connection
	held        bool     // connected, but Studio waits for someone in the project to allow this machine
	heldSince   time.Time
	hinted      bool
	startedAt   time.Time
	byeReason   string
	dropNote    string // why the liveness check closed the connection, for the reconnect loop to say
	exitCode    int
	quit        chan struct{}
	quitOnce    sync.Once
	downOnce    sync.Once

	liveMu sync.Mutex
	live   *liveSession // the live phone view of the current connection (live.go)
}

func newApp(st *HostState, ui *UI) *App {
	app := &App{st: st, api: newAPI(st), ui: ui, meta: hostMeta(), limits: defaultLimits(), heartbeat: 20 * time.Second, startedAt: time.Now(), quit: make(chan struct{})}
	app.runner = newRunner(app)
	app.guard = newGuard(app)
	ui.app = app
	return app
}

// run blocks until Ctrl+C / SIGTERM, a `bye` that ends the pairing, or the project replacing this connection.
func (app *App) run(ctx context.Context) int {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	go app.ui.loop(ctx)
	go app.runner.loop(ctx)
	go app.guard.loop(ctx)
	if !app.ui.enabled { // the console shows this in its head
		app.ui.log("genkiai-assist %s · project %q · host %s%s (%s/%s) · %s", version, app.st.ProjectName, app.meta.Hostname, labelNote(app.st.Label), app.meta.OS, app.meta.Arch, hostOf(app.st.Base))
	}
	// the outage runs from the first failed dial / dropped connection until Studio answers the hello (welcome or hold):
	// through the relay an upgrade succeeds even while Studio is down, so only an answer proves the connection works
	var down outage
	lastWhy := ""
	for {
		answered, err := app.connectOnce(ctx)
		select {
		case <-ctx.Done():
			app.shutdown("stopping — Ctrl+C")
			return 0
		case <-app.quit:
			app.ui.flushFinal() // the reason stays on screen
			return app.exitCode
		default:
		}
		if answered {
			down.reset() // that connection worked: its drop starts a new outage
		}
		// one line on screen per outage (the status line counts it); each changed reason after that is a detail
		if err != nil {
			why := app.dropWhy(err)
			switch {
			case down.since.IsZero() && answered:
				app.ui.log("disconnected: %s — reconnecting", why)
			case down.since.IsZero():
				app.ui.log("cannot reach %s: %s — retrying", hostOf(app.st.Base), why)
			case why != lastWhy:
				app.ui.detail("connection: %s", why)
			}
			lastWhy = why
		}
		wait := down.next()
		app.mu.Lock()
		app.nextTry = time.Now().Add(wait)
		app.mu.Unlock()
		ok, why := retryWait(ctx, wait)
		if !ok {
			app.shutdown("stopping — Ctrl+C")
			return 0
		}
		if why != "" {
			app.ui.detail("%s — reconnecting now", why)
		}
	}
}

func (app *App) wsURL() string {
	base := app.st.Base
	switch {
	case strings.HasPrefix(base, "https://"):
		base = "wss://" + base[len("https://"):]
	case strings.HasPrefix(base, "http://"):
		base = "ws://" + base[len("http://"):]
	}
	return strings.TrimRight(base, "/") + "/remote-assist/ws"
}

// connectOnce dials, says hello, then serves frames until the socket drops; `answered` tells whether Studio answered
// the hello on the way (welcome, or hold while it waits for approval). A `bye` that ends the program, a denial or a
// revocation returns nil after setting app.quit.
func (app *App) connectOnce(ctx context.Context) (answered bool, err error) {
	dialCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
	h := http.Header{}
	h.Set("Authorization", "Bearer "+app.st.Token)
	h.Set("User-Agent", "genkiai-assist/"+version)
	conn, res, err := websocket.Dial(dialCtx, app.wsURL(), &websocket.DialOptions{HTTPHeader: h, HTTPClient: &http.Client{Timeout: 0}})
	cancel()
	if err != nil {
		if res != nil && res.StatusCode == http.StatusUnauthorized {
			app.revoke(4, "unauthorized", "the project does not recognise this host any more (HTTP 401) — pair again with --join")
			return false, nil
		}
		if res != nil {
			return false, plainError(fmt.Sprintf("handshake refused: HTTP %d", res.StatusCode))
		}
		return false, err
	}
	conn.SetReadLimit(int64(app.limits.FrameBytes)) // Studio's 256 KiB also covers a `live` frame with iphone.py (~70 KB)
	defer conn.CloseNow()
	// the live session belongs to this connection: stopped before the socket closes, so its `ended` still goes out
	// when the socket is up (bye replaced / revoked / denied)
	defer app.endLive(conn, "the connection to Studio closed")
	app.mu.Lock()
	app.conn = conn
	app.mu.Unlock()
	defer func() {
		app.mu.Lock()
		if app.conn == conn {
			app.conn = nil
		}
		if app.online {
			app.online = false
			app.offlineAt = time.Now()
		}
		app.held = false
		app.mu.Unlock()
	}()

	// Reads run on their own context: coder/websocket closes the socket as soon as the read context is cancelled, and
	// on Ctrl+C the exit frames of the jobs we stop must still go out over this connection before it closes.
	readCtx, stopRead := context.WithCancel(context.Background())
	defer stopRead()
	go func() {
		select {
		case <-ctx.Done():
			app.shutdown("stopping — Ctrl+C")
			stopRead()
		case <-readCtx.Done():
		}
	}()

	// The first frame is Studio's challenge, or nothing from an older Studio until our hello. It is read on a goroutine
	// so the wait can end without ending the read (that would close the socket); the loop below takes it over.
	first := make(chan wsRead, 1)
	go func() {
		typ, data, err := conn.Read(readCtx)
		first <- wsRead{typ, data, err}
	}()
	var early *wsRead // a first frame that is not a challenge (or the close right after the upgrade): the loop serves it
	nonce := ""
	wait := time.NewTimer(challengeWait)
	select {
	case r := <-first:
		first = nil
		if nonce = challengeNonce(r); nonce == "" {
			early = &r
		}
	case <-wait.C:
	}
	wait.Stop()
	var helloErr error
	if early == nil || early.err == nil {
		// a failed hello leaves a closed socket: the read below tells why (a close 4401 / 4403 right after the upgrade)
		helloErr = writeFrame(ctx, conn, app.hello(nonce))
	}

	hbCtx, stopHB := context.WithCancel(ctx)
	// Defers run last-in first-out: stopHB first, then wait — neither loop outlives this connection.
	var loops sync.WaitGroup
	defer loops.Wait()
	defer stopHB()
	loops.Add(2)
	go func() { defer loops.Done(); app.heartbeatLoop(hbCtx, conn) }()
	go func() { defer loops.Done(); app.livenessLoop(hbCtx, conn) }()

	for {
		var r wsRead
		switch {
		case early != nil:
			r, early = *early, nil
		case first != nil:
			r = <-first
			first = nil
		default:
			r.typ, r.data, r.err = conn.Read(readCtx)
		}
		if r.err != nil {
			if ctx.Err() != nil {
				return answered, nil
			}
			switch st := websocket.CloseStatus(r.err); st {
			case closeUnauthorized:
				app.revoke(4, "unauthorized", unauthorizedClose)
				return answered, nil
			case closeDenied:
				app.deny(0)
				return answered, nil
			case -1:
				if helloErr != nil {
					return answered, fmt.Errorf("hello: %w", helloErr)
				}
				return answered, r.err
			case websocket.StatusServiceRestart:
				return answered, plainError("the relay in front of Studio is restarting (1012)")
			default:
				return answered, plainError(fmt.Sprintf("closed by Studio (%d)", st))
			}
		}
		if r.typ != websocket.MessageText {
			continue
		}
		data := r.data
		var frame map[string]json.RawMessage
		if json.Unmarshal(data, &frame) != nil {
			continue
		}
		t := str(frame["t"])
		switch t {
		case "welcome":
			app.onWelcome(frame)
			answered = true
		case "hold":
			app.onHold(frame)
			answered = true
		case "reject":
			return answered, plainError("rejected by Studio: " + str(frame["reason"]))
		case "run":
			var body struct {
				Job JobSpec `json:"job"`
			}
			if json.Unmarshal(data, &body) == nil && body.Job.ID != "" {
				app.runner.enqueue(&body.Job)
			}
		case "label":
			app.setLabel(str(frame["label"]))
		case "signal":
			app.runner.signal(str(frame["jobId"]), str(frame["kind"]))
		case "shot":
			var body ShotSpec
			if json.Unmarshal(data, &body) == nil && body.ID != "" {
				app.runner.shot(&body)
			}
		case "live", "liveIn", "liveAck":
			app.onLive(conn, t, data)
		case "bye":
			reason := str(frame["reason"])
			switch reason {
			case "revoked":
				if boolOf(frame["permanent"]) {
					app.revoke(3, "denied_permanently", fmt.Sprintf("project %q permanently denied this machine", app.st.ProjectName))
					return answered, nil
				}
				app.revoke(3, reason, "the project owner revoked this host")
				return answered, nil
			case "denied":
				app.deny(time.Duration(numOf(frame["retryAfterMs"])) * time.Millisecond)
				return answered, nil
			case "replaced":
				// Stop the jobs as on a normal exit: on Linux they run detached and would lose their timeout and the guard.
				app.ui.log("another copy of genkiai-assist connected for this host — this one stops its jobs and exits")
				app.runner.stopAll("replaced by another copy")
				app.end(0, reason)
				return answered, nil
			case "shutdown": // Studio restarts; reconnect
				return answered, plainError("Studio is restarting")
			default:
				return answered, plainError("Studio said bye (" + reason + ")")
			}
		}
	}
}

type wsRead struct {
	typ  websocket.MessageType
	data []byte
	err  error
}

// challengeNonce is the nonce of a `challenge` frame, "" for anything else.
func challengeNonce(r wsRead) string {
	if r.err != nil || r.typ != websocket.MessageText {
		return ""
	}
	var f struct {
		T     string `json:"t"`
		Nonce string `json:"nonce"`
	}
	if json.Unmarshal(r.data, &f) != nil || f.T != "challenge" {
		return ""
	}
	return f.Nonce
}

// hello introduces this host. With the machine identity it also names this boot and shows the key; the signature over
// Studio's challenge is left out when none came (an older Studio ignores all three).
func (app *App) hello(nonce string) map[string]any {
	h := map[string]any{"t": "hello", "host": app.meta, "agent": map[string]any{"version": version, "caps": hostCaps()}, "jobs": app.runner.helloJobs()}
	if app.id != nil {
		m := map[string]string{"pub": app.id.Pub}
		if nonce != "" {
			m["sig"] = app.id.sign(tokenHostID(app.st), nonce)
		}
		h["machine"] = m
		h["boot"] = app.id.Boot
	}
	return h
}

// onHold: this boot of the machine is not allowed yet. Studio keeps the connection open and sends nothing to do until
// someone in the project answers the card in the chat: allowed ⇒ welcome, denied ⇒ bye denied.
func (app *App) onHold(frame map[string]json.RawMessage) {
	since := time.Now()
	if ms := numOf(frame["since"]); ms > 0 {
		since = time.UnixMilli(int64(ms))
	}
	app.mu.Lock()
	again := app.heldSince.Equal(since) // the same request after a reconnect (Studio restarted): said already
	app.held, app.heldSince = true, since
	app.mu.Unlock()
	if !again {
		app.ui.log("Waiting for someone in project %q to allow this machine (key %s) …", app.st.ProjectName, app.fingerprint(frame))
	}
}

// fingerprint is this machine's key as the approval card shows it.
func (app *App) fingerprint(frame map[string]json.RawMessage) string {
	if app.id != nil {
		return app.id.FP
	}
	if fp := str(frame["fingerprint"]); fp != "" {
		return fp
	}
	return "—"
}

func (app *App) onWelcome(frame map[string]json.RawMessage) {
	var w struct {
		Project struct {
			ID   string `json:"id"`
			Name string `json:"name"`
		} `json:"project"`
		Host struct {
			Label *string `json:"label"`
		} `json:"host"`
		HeartbeatMs int    `json:"heartbeatMs"`
		Limits      Limits `json:"limits"`
	}
	raw, _ := json.Marshal(frame)
	_ = json.Unmarshal(raw, &w)
	app.mu.Lock()
	if w.HeartbeatMs >= 5000 {
		app.heartbeat = time.Duration(w.HeartbeatMs) * time.Millisecond
	}
	if w.Limits.OutChunkBytes > 0 {
		app.limits = w.Limits
	}
	changed := false
	if w.Project.Name != "" && w.Project.Name != app.st.ProjectName {
		app.st.ProjectName = w.Project.Name
		changed = true
	}
	if w.Host.Label != nil && *w.Host.Label != app.st.Label { // an older Studio sends no label: keep the saved one
		app.st.Label = *w.Host.Label
		changed = true
	}
	if changed {
		_ = saveLiveState(app.st)
	}
	app.online = true
	app.onlineSince = time.Now()
	app.lastBeat = time.Now()
	wasHeld := app.held
	app.held = false
	hint := ""
	if !app.hinted {
		app.hinted, hint = true, app.startHint
	}
	pending := app.pending
	app.pending = nil
	conn := app.conn
	app.mu.Unlock()
	if wasHeld {
		app.ui.log("allowed — connected to project %q", app.st.ProjectName)
	} else {
		app.ui.log("connected to project %q", app.st.ProjectName)
	}
	if hint != "" && !app.ui.enabled { // the console keeps it at the foot
		app.ui.log("%s", hint)
	}
	for _, p := range pending {
		if err := conn.Write(context.Background(), websocket.MessageText, p); err != nil {
			app.mu.Lock()
			app.pending = append(app.pending, p)
			app.mu.Unlock()
		}
	}
}

// setLabel takes the owner's (or the seat's) rename while connected: the console header and window title follow.
func (app *App) setLabel(label string) {
	app.mu.Lock()
	if label == app.st.Label {
		app.mu.Unlock()
		return
	}
	app.st.Label = label
	_ = saveLiveState(app.st)
	app.mu.Unlock()
	if label == "" {
		app.ui.log("label cleared — the project sees this host as %q", app.meta.Hostname)
	} else {
		app.ui.log("the project now calls this host %q", label)
	}
}

func (app *App) heartbeatLoop(ctx context.Context, conn *websocket.Conn) {
	for {
		app.mu.Lock()
		hb := app.heartbeat
		app.mu.Unlock()
		select {
		case <-ctx.Done():
			return
		case <-time.After(hb):
		}
		st := map[string]any{"t": "status", "at": time.Now().UnixMilli(), "jobs": app.runner.statusJobs()}
		if load := app.guard.memLoad(); load >= 0 {
			st["memLoad"] = load // the machine's memory in use, percent (an older Studio ignores it)
		}
		if err := writeFrame(ctx, conn, st); err != nil {
			return
		}
		app.mu.Lock()
		app.lastBeat = time.Now()
		app.mu.Unlock()
	}
}

// A link that dies without a FIN (Wi-Fi gone, NAT entry dropped) never fails a write fast, so the connection is pinged
// every pingEvery; no pong within pingTimeout ends it and the reconnect schedule starts (Ethan 2026-10-20: 10 s / 15 s,
// the ngrok agent's values; 5 s / 5 s dropped working links on a slow network). When the network of this machine
// changes or the machine wakes from sleep, a ping goes out at once with netPingTimeout: a connection over an address
// that is gone does not answer it, and a connection that still works does.
var (
	pingEvery      = 10 * time.Second
	pingTimeout    = 15 * time.Second
	netPingTimeout = 5 * time.Second
)

func (app *App) livenessLoop(ctx context.Context, conn *websocket.Conn) {
	next := time.NewTimer(pingEvery)
	defer next.Stop()
	poll := time.NewTicker(netPollEvery)
	defer poll.Stop()
	w := newNetWatch()
	for {
		timeout, why := pingTimeout, ""
		select {
		case <-ctx.Done():
			return
		case <-next.C:
		case <-poll.C:
			if why = w.changed(); why == "" {
				continue
			}
			timeout = netPingTimeout
		}
		pctx, cancel := context.WithTimeout(ctx, timeout)
		err := conn.Ping(pctx)
		cancel()
		if err != nil {
			if ctx.Err() == nil {
				note := fmt.Sprintf("no answer to a ping in %s", timeout)
				if why != "" {
					note = why + " and the link did not answer a ping in " + timeout.String()
				}
				app.mu.Lock()
				app.dropNote = note
				app.mu.Unlock()
				_ = conn.CloseNow()
			}
			return
		}
		// the ping held up the polls: a slow pong (up to pingTimeout) must not look like sleep at the next poll
		w.settle()
		next.Reset(pingEvery)
	}
}

// send writes a frame now; durable frames (start / exit / done) are kept for the next connection when offline.
func (app *App) send(frame map[string]any, durable bool) {
	raw, err := json.Marshal(frame)
	if err != nil {
		return
	}
	app.mu.Lock()
	conn := app.conn
	online := app.online
	app.mu.Unlock()
	if conn != nil && online {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		err = conn.Write(ctx, websocket.MessageText, raw)
		cancel()
		if err == nil {
			return
		}
	}
	if durable {
		app.mu.Lock()
		app.pending = append(app.pending, raw)
		app.mu.Unlock()
	}
}

const unauthorizedClose = "the project does not recognise this host any more (close 4401) — pair again with --join"

// plainError is a reason this program words itself: shown as it is.
type plainError string

func (e plainError) Error() string { return string(e) }

// dropWhy is the short reason a connection ended: what the liveness check saw, else shortReason.
func (app *App) dropWhy(err error) string {
	app.mu.Lock()
	note := app.dropNote
	app.dropNote = ""
	app.mu.Unlock()
	if note != "" {
		return note
	}
	return shortReason(err)
}

// shortReason makes a network error fit one console line: the innermost cause of Go's "op: op: cause" chain, with
// the common ones in words (the full error goes nowhere; nobody at the machine can act on more).
func shortReason(err error) string {
	var pe plainError
	if errors.As(err, &pe) {
		return string(pe)
	}
	s := err.Error()
	if i := strings.LastIndex(s, "lookup "); i >= 0 && strings.HasSuffix(s, "no such host") {
		if f := strings.Fields(strings.TrimSuffix(s[i+len("lookup "):], ": no such host")); len(f) > 0 {
			return "cannot resolve " + strings.TrimSuffix(f[0], ":")
		}
	}
	switch {
	case errors.Is(err, context.DeadlineExceeded) || strings.Contains(s, "i/o timeout") || strings.Contains(s, "deadline exceeded"):
		return "timed out"
	case errors.Is(err, io.EOF) || strings.HasSuffix(s, "EOF"):
		return "the connection was closed"
	}
	if i := strings.LastIndex(s, ": "); i >= 0 && i+2 < len(s) {
		s = s[i+2:]
	}
	return s
}

// revoke ends a pairing the project no longer honours (`bye revoked`, permanent or not, or the token refused: HTTP 401
// at the handshake, close 4401 right after it): forget the saved token and what starts it again (Linux autostart,
// Windows restart.bat) unless a newer --join has saved another pairing in its place, stop every job — they run
// detached and would outlive this process — then exit with `code`.
func (app *App) revoke(code int, reason, why string) {
	app.ui.log("%s — removing the saved pairing and stopping all jobs", why)
	notes, err := forgetPairing(app.st)
	switch {
	case errors.Is(err, errPairingChanged):
		app.ui.log("%s now holds a newer pairing (another --join) — it stays", stateDir(app.st.ProjectID))
	case err != nil:
		app.ui.log("could not remove the saved pairing in %s: %v — remove it with: genkiai-assist --project %s --leave", stateDir(app.st.ProjectID), err, app.st.ProjectID)
	}
	for _, note := range notes {
		app.ui.log("%s", note)
	}
	app.runner.stopAll("revoked")
	app.end(code, reason)
}

// deny ends a start the project refused (`bye denied`, close 4403). The pairing and its autostart stay: once Studio's
// cool-down is over this machine may ask again. Exit 5 keeps systemd from restarting it before that.
func (app *App) deny(retryAfter time.Duration) {
	when := "later"
	if retryAfter > 0 {
		when = "after " + localClock(time.Now().Add(retryAfter))
	}
	app.ui.log("project %q denied this machine. It can ask again %s.", app.st.ProjectName, when)
	app.runner.stopAll("denied")
	app.end(5, "denied")
}

// localClock is a moment in local time: the time of day today, with the date otherwise.
func localClock(t time.Time) string {
	t = t.Local()
	if y, m, d := time.Now().Date(); t.Year() == y && t.Month() == m && t.Day() == d {
		return t.Format("15:04")
	}
	return t.Format("Jan 2 15:04")
}

// closeStatusSoon reads briefly for a close frame already on its way (after a failed write); -1 when there is none.
func closeStatusSoon(conn *websocket.Conn) websocket.StatusCode {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_, _, err := conn.Read(ctx)
	return websocket.CloseStatus(err)
}

func (app *App) end(code int, reason string) {
	app.quitOnce.Do(func() {
		app.mu.Lock()
		app.exitCode = code
		app.byeReason = reason
		app.mu.Unlock()
		close(app.quit)
	})
}

// shutdown runs once: stop the jobs and the live view (their exit / ended frames go out while the socket is still up),
// close the socket cleanly, leave the final table on screen.
func (app *App) shutdown(why string) {
	app.downOnce.Do(func() {
		app.ui.log("%s", why)
		lived := make(chan struct{})
		go func() { defer close(lived); app.endLive(nil, "genkiai-assist is stopping") }()
		app.runner.stopAll("program exit")
		<-lived
		app.mu.Lock()
		conn := app.conn
		app.mu.Unlock()
		if conn != nil {
			_ = conn.Close(websocket.StatusNormalClosure, "bye")
		}
		app.ui.flushFinal()
	})
}

func writeFrame(ctx context.Context, conn *websocket.Conn, frame any) error {
	raw, err := json.Marshal(frame)
	if err != nil {
		return err
	}
	wctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	return conn.Write(wctx, websocket.MessageText, raw)
}

func boolOf(raw json.RawMessage) bool {
	var b bool
	return raw != nil && json.Unmarshal(raw, &b) == nil && b
}

func numOf(raw json.RawMessage) float64 {
	var n float64
	if raw == nil || json.Unmarshal(raw, &n) != nil {
		return 0
	}
	return n
}

func str(raw json.RawMessage) string {
	var s string
	if raw == nil || json.Unmarshal(raw, &s) != nil {
		return ""
	}
	return s
}

var errOffline = errors.New("offline")
