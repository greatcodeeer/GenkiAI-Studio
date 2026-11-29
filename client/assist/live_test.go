package main

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// Live view pieces that need no helper or socket, and the --join collision check (contract B.7); they run on every OS.

func TestLiveInputLineIsReMarshalled(t *testing.T) {
	for _, c := range []struct{ in, want string }{
		{`{"t":"tap","x":0,"y":1,"extra":"$(rm -rf ~)"}`, `{"t":"tap","x":0,"y":1}`},
		{`{"t":"text","text":"line\nbreak \"quoted\""}`, `{"t":"text","text":"line\nbreak \"quoted\""}`},
		{`{"key":"home","t":"key"}`, `{"t":"key","key":"home"}`},
		{`{"t":"swipe","x1":0.1,"y1":0.2,"x2":0.3,"y2":0.4,"ms":250}`, `{"t":"swipe","x1":0.1,"y1":0.2,"x2":0.3,"y2":0.4,"ms":250}`},
		{`{"t":"shell","cmd":"id"}`, ``},
		{`{"t":"tap","x":"0.5"}`, ``}, // wrong type: not an input
		{`"tap"`, ``},
		{``, ``},
	} {
		got := string(liveInputLine(json.RawMessage(c.in)))
		want := c.want
		if want != "" {
			want += "\n"
		}
		if got != want {
			t.Fatalf("%s → %q, want %q", c.in, got, want)
		}
		if strings.Count(got, "\n") > 1 {
			t.Fatalf("more than one line: %q", got)
		}
	}
}

func TestLiveArgs(t *testing.T) {
	f := func(v float64) *float64 { return &v }
	for _, c := range []struct {
		v    *float64
		want string
	}{{nil, "8"}, {f(0), "1"}, {f(99), "15"}, {f(7.6), "8"}, {f(-3), "1"}} {
		if got := liveArg(c.v, 1, 15, 8); got != c.want {
			t.Fatalf("%v → %s, want %s", c.v, got, c.want)
		}
	}
}

func TestLiveScriptSumAndFile(t *testing.T) {
	script := "print('hi')\n"
	sum := sha256.Sum256([]byte(script))
	hexSum := hex.EncodeToString(sum[:])
	if got, why := liveScriptSum(script, strings.ToUpper(hexSum)); got != hexSum || why != "" {
		t.Fatalf("%q %q", got, why)
	}
	if _, why := liveScriptSum(script+" ", hexSum); !strings.Contains(why, "sha256") {
		t.Fatalf("mismatch accepted: %q", why)
	}
	if _, why := liveScriptSum("", ""); why == "" {
		t.Fatal("empty script accepted")
	}
	dir := filepath.Join(t.TempDir(), "live")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	stale := filepath.Join(dir, "iphone-000000000000.py")
	if err := os.WriteFile(stale, []byte("old"), 0o600); err != nil {
		t.Fatal(err)
	}
	path, err := writeLiveScript(dir, hexSum, script)
	if err != nil || filepath.Base(path) != "iphone-"+hexSum[:12]+".py" {
		t.Fatalf("%s %v", path, err)
	}
	if raw, _ := os.ReadFile(path); string(raw) != script {
		t.Fatalf("content %q", raw)
	}
	if _, err := os.Stat(stale); !os.IsNotExist(err) {
		t.Fatal("the copy of another version stayed")
	}
}

func TestLiveFrameMessageLayout(t *testing.T) {
	msg := liveFrameMessage("L9", 7, &liveJPEG{data: []byte{0xff, 0xd8, 1, 2}, w: 3, h: 4})
	n := binary.BigEndian.Uint32(msg)
	if got := string(msg[4 : 4+n]); got != `{"t":"liveFrame","id":"L9","seq":7,"w":3,"h":4}` {
		t.Fatalf("header %s", got)
	}
	if string(msg[4+n:]) != "\xff\xd8\x01\x02" {
		t.Fatal("payload")
	}
}

// The ack window: two in flight; a failed write leaves it (it will never be acked); an ack frees every seq up to it.
func TestLiveWindow(t *testing.T) {
	s := &liveSession{id: "w", max: 1 << 20, wake: make(chan struct{}, 1)}
	frame := func() { s.frame = &liveJPEG{data: []byte{1}, w: 1, h: 1} }
	take := func() int64 {
		_, msg, seq, _ := s.next()
		if msg == nil {
			return 0
		}
		return seq
	}
	frame()
	if take() != 1 {
		t.Fatal("first frame")
	}
	frame()
	if take() != 2 {
		t.Fatal("second frame")
	}
	frame()
	if take() != 0 {
		t.Fatal("a third frame went while two were unacked")
	}
	s.sent(2, false)
	if take() != 3 {
		t.Fatal("a failed write kept its place in the window")
	}
	s.ack(1)
	frame()
	if take() != 4 || len(s.unacked) != 2 {
		t.Fatalf("after ack 1: %v", s.unacked)
	}
	s.ack(4)
	if len(s.unacked) != 0 {
		t.Fatalf("ack 4 left %v", s.unacked)
	}
	s.max = 10 // Studio's frame limit: too big to send, and no seq is used up
	frame()
	if take() != 0 || s.n.tooBig != 1 || s.seq != 4 {
		t.Fatalf("oversized message: seq %d counts %+v", s.seq, s.n)
	}
}

func TestOneLineReason(t *testing.T) {
	if got := oneLine("  a\n\tb  c\r\n"); got != "a b c" {
		t.Fatalf("%q", got)
	}
	if got := oneLine(strings.Repeat("é", 400)); len(got) > liveReasonMax {
		t.Fatalf("%d bytes", len(got))
	}
}

// ─── --join over another pairing (contract B.7) ────────────────────────

func TestJoinConflict(t *testing.T) {
	t.Setenv("GENKIAI_ASSIST_HOME", t.TempDir())
	room := &HostState{Base: "https://a.example", ProjectID: "staff:abc", ProjectName: "iPhone", HostID: "h1", Token: "t1"}
	if c := joinConflictOf(room, pairingKeys()); c != nil {
		t.Fatalf("nothing saved, got %+v", c)
	}
	other := &HostState{Base: "https://a.example", ProjectID: "staff_abc", ProjectName: "Old", HostID: "h0", Token: "t0"}
	if err := saveState(other); err != nil {
		t.Fatal(err)
	}
	if stateDir("staff:abc") != stateDir("staff_abc") {
		t.Fatal("the test needs the two ids to share a directory")
	}
	if c := joinConflictOf(room, pairingKeys()); c == nil || c.raced || c.old.ProjectID != "staff_abc" {
		t.Fatalf("another project in the directory: %+v", c)
	}
	if err := saveState(room); err != nil {
		t.Fatal(err)
	}
	again := *room
	again.Base, again.HostID, again.Token = "https://A.example/", "h2", "t2"
	if c := joinConflictOf(&again, pairingKeys()); c != nil {
		t.Fatalf("a re-join of the same room on the same Studio refused: %+v", c)
	}
	if c := joinConflictOf(&again, map[string]string{}); c == nil || !c.raced {
		t.Fatalf("a pairing saved after this --join started was not seen: %+v", c)
	}
	elsewhere := again
	elsewhere.Base = "https://b.example"
	if c := joinConflictOf(&elsewhere, pairingKeys()); c == nil || c.raced || c.old.Base != "https://a.example" {
		t.Fatalf("the same room id on another Studio: %+v", c)
	}
	msg := joinRefusal(&elsewhere, &joinConflict{old: room}, nil)
	for _, want := range []string{stateDir("staff:abc"), "on https://a.example", "was not saved", "--project staff:abc --leave"} {
		if !strings.Contains(msg, want) {
			t.Fatalf("message lacks %q: %s", want, msg)
		}
	}
	if msg := joinRefusal(&again, &joinConflict{old: room, raced: true}, nil); !strings.Contains(msg, "another genkiai-assist --join") || !strings.Contains(msg, "genkiai-assist --project staff:abc") {
		t.Fatalf("raced message: %s", msg)
	}
	if err := os.WriteFile(filepath.Join(stateDir("staff:abc"), "host.json"), []byte("{broken"), 0o600); err != nil {
		t.Fatal(err)
	}
	if c := joinConflictOf(&elsewhere, pairingKeys()); c != nil {
		t.Fatalf("a damaged file holds no pairing: %+v", c)
	}
}

// Review @ 「连接你的 iPhone」 2–4: two --join runs for one directory both passed the check before either saved. Under
// the directory's lock exactly one of several saves at once wins; the others see it and are refused.
func TestConcurrentJoinsSaveOnce(t *testing.T) {
	t.Setenv("GENKIAI_ASSIST_HOME", t.TempDir())
	before := pairingKeys()
	const n = 8
	type result struct {
		token    string
		conflict *joinConflict
		err      error
	}
	results := make(chan result, n)
	start := make(chan struct{})
	for i := 0; i < n; i++ {
		go func(i int) {
			st := &HostState{Base: "https://a.example", ProjectID: "staff:abc", HostID: fmt.Sprintf("h%d", i), Token: fmt.Sprintf("t%d", i)}
			<-start
			c, err := saveJoined(st, before)
			results <- result{st.Token, c, err}
		}(i)
	}
	close(start)
	winner := ""
	for i := 0; i < n; i++ {
		r := <-results
		switch {
		case r.err != nil:
			t.Fatalf("%s: %v", r.token, r.err)
		case r.conflict == nil && winner != "":
			t.Fatalf("both %s and %s saved", winner, r.token)
		case r.conflict == nil:
			winner = r.token
		case !r.conflict.raced:
			t.Fatalf("%s: conflict %+v, want raced", r.token, r.conflict)
		}
	}
	saved := savedPairing(stateDir("staff:abc"))
	if winner == "" || saved == nil || saved.Token != winner {
		t.Fatalf("winner %q, saved %+v", winner, saved)
	}
}

// A lock held elsewhere is waited for, up to stateLockWait.
func TestSaveJoinedWaitsForTheLock(t *testing.T) {
	t.Setenv("GENKIAI_ASSIST_HOME", t.TempDir())
	old := stateLockWait
	t.Cleanup(func() { stateLockWait = old })
	st := &HostState{Base: "https://a.example", ProjectID: "p9", HostID: "h", Token: "t"}
	unlock, err := lockStateDir(stateDir("p9"))
	if err != nil {
		t.Fatal(err)
	}
	stateLockWait = 200 * time.Millisecond
	if _, err := saveJoined(st, pairingKeys()); err == nil || !strings.Contains(err.Error(), "locked") {
		t.Fatalf("saved past a held lock: %v", err)
	}
	stateLockWait = 5 * time.Second
	go func() {
		time.Sleep(300 * time.Millisecond)
		unlock()
	}()
	if c, err := saveJoined(st, pairingKeys()); c != nil || err != nil {
		t.Fatalf("after the lock was released: %+v %v", c, err)
	}
	stubPairingGone(t)
	if _, err := forgetPairing(st); err != nil {
		t.Fatal(err)
	}
	if savedPairing(stateDir("p9")) != nil {
		t.Fatal("the pairing stayed")
	}
}

// stubPairingGone records the autostart removals instead of touching the machine (goneIDs reads them).
func stubPairingGone(t *testing.T) {
	t.Helper()
	gone.Lock()
	gone.ids = nil
	gone.Unlock()
	old := onPairingGone
	onPairingGone = func(projectID string) []string {
		gone.Lock()
		gone.ids = append(gone.ids, projectID)
		gone.Unlock()
		return nil
	}
	t.Cleanup(func() { onPairingGone = old })
}

// Review round 2 @ 「连接你的 iPhone」 2–4: removing an old pairing (--leave, revoke) while a new --join of the same
// room holds the lock and saves must leave the new pairing, its autostart entry and the lock file alone.
func TestForgetKeepsANewerPairing(t *testing.T) {
	t.Setenv("GENKIAI_ASSIST_HOME", t.TempDir())
	stubPairingGone(t)
	old := &HostState{Base: "https://a.example", ProjectID: "staff:abc", HostID: "h1", Token: "t1"}
	if err := saveState(old); err != nil {
		t.Fatal(err)
	}
	dir := stateDir("staff:abc")
	unlock, err := lockStateDir(dir) // the new --join, between its check and its save
	if err != nil {
		t.Fatal(err)
	}
	lockInfo, _ := os.Stat(filepath.Join(dir, joinLockName))
	done := make(chan error, 1)
	go func() {
		_, err := forgetPairing(old)
		done <- err
	}()
	select {
	case err := <-done:
		t.Fatalf("removal ran while the lock was held: %v", err)
	case <-time.After(300 * time.Millisecond):
	}
	newer := &HostState{Base: "https://a.example", ProjectID: "staff:abc", HostID: "h2", Token: "t2"}
	if err := saveState(newer); err != nil {
		t.Fatal(err)
	}
	unlock()
	if err := <-done; !errors.Is(err, errPairingChanged) {
		t.Fatalf("removal of the old pairing: %v", err)
	}
	if saved := savedPairing(dir); saved == nil || saved.Token != "t2" {
		t.Fatalf("the newer pairing is gone: %+v", saved)
	}
	if ids := goneIDs(); len(ids) != 0 {
		t.Fatalf("autostart removed for the newer pairing: %v", ids)
	}
	if info, err := os.Stat(filepath.Join(dir, joinLockName)); err != nil || !os.SameFile(info, lockInfo) {
		t.Fatalf("the lock file was replaced or removed: %v", err)
	}
	// the newer pairing itself goes, with its autostart; the lock file stays the same file
	if _, err := forgetPairing(newer); err != nil {
		t.Fatal(err)
	}
	if savedPairing(dir) != nil || len(goneIDs()) != 1 {
		t.Fatalf("not removed: %+v %v", savedPairing(dir), goneIDs())
	}
	if info, err := os.Stat(filepath.Join(dir, joinLockName)); err != nil || !os.SameFile(info, lockInfo) {
		t.Fatalf("the lock file was replaced or removed: %v", err)
	}
}

// A --join of the room and a --leave of its old pairing at the same time: in either order the new pairing survives,
// and the autostart entry is dropped only when the old pairing was the one removed.
func TestConcurrentJoinAndLeave(t *testing.T) {
	t.Setenv("GENKIAI_ASSIST_HOME", t.TempDir())
	stubPairingGone(t)
	dir := stateDir("staff:abc")
	for i := 0; i < 40; i++ {
		old := &HostState{Base: "https://a.example", ProjectID: "staff:abc", HostID: "h1", Token: fmt.Sprintf("old%d", i)}
		if err := saveState(old); err != nil {
			t.Fatal(err)
		}
		before := pairingKeys()
		newer := &HostState{Base: "https://a.example", ProjectID: "staff:abc", HostID: "h2", Token: fmt.Sprintf("new%d", i)}
		gone.Lock()
		gone.ids = nil
		gone.Unlock()
		start := make(chan struct{})
		var joinErr, leaveErr error
		var conflict *joinConflict
		var wg sync.WaitGroup
		wg.Add(2)
		go func() { defer wg.Done(); <-start; conflict, joinErr = saveJoined(newer, before) }()
		go func() { defer wg.Done(); <-start; _, leaveErr = forgetPairing(old) }()
		close(start)
		wg.Wait()
		if joinErr != nil || conflict != nil {
			t.Fatalf("round %d: join %+v %v", i, conflict, joinErr)
		}
		if saved := savedPairing(dir); saved == nil || saved.Token != newer.Token {
			t.Fatalf("round %d: the new pairing is gone (%+v), leave %v", i, saved, leaveErr)
		}
		switch ids := goneIDs(); {
		case leaveErr == nil && len(ids) != 1, errors.Is(leaveErr, errPairingChanged) && len(ids) != 0:
			t.Fatalf("round %d: leave %v, autostart removals %v", i, leaveErr, ids)
		case leaveErr != nil && !errors.Is(leaveErr, errPairingChanged):
			t.Fatalf("round %d: leave %v", i, leaveErr)
		}
	}
}

// The running copy's label / name saves neither write an old token over a newer pairing nor bring back a removed one;
// a revoke of the old pairing leaves the newer one and its autostart entry.
func TestRunningCopyLeavesANewerPairing(t *testing.T) {
	srv := httptest.NewServer(http.NotFoundHandler())
	defer srv.Close()
	app := testApp(t, srv, 16)
	dir := stateDir(app.st.ProjectID)
	app.setLabel("first") // nothing saved: nothing is written
	if savedPairing(dir) != nil {
		t.Fatal("a label brought back a removed pairing")
	}
	newer := *app.st
	newer.HostID, newer.Token = "h2", "t2"
	if err := saveState(&newer); err != nil {
		t.Fatal(err)
	}
	app.setLabel("second")
	if saved := savedPairing(dir); saved == nil || saved.Token != "t2" || saved.Label == "second" {
		t.Fatalf("the running copy wrote over the newer pairing: token %q label %q", saved.Token, saved.Label)
	}
	app.revoke(4, "unauthorized", "test")
	if saved := savedPairing(dir); saved == nil || saved.Token != "t2" {
		t.Fatalf("revoke removed the newer pairing: %+v", saved)
	}
	if ids := goneIDs(); len(ids) != 0 {
		t.Fatalf("revoke removed the newer pairing's autostart: %v", ids)
	}
}

// stubPrepareStart stands in for the autostart entry: entry is what the last start or `--autostart` applied.
type fakeEntry struct {
	mu      sync.Mutex
	on      bool
	applied []bool
}

func (e *fakeEntry) set(on bool) {
	e.mu.Lock()
	e.on = on
	e.applied = append(e.applied, on)
	e.mu.Unlock()
}

func stubPrepareStart(t *testing.T) *fakeEntry {
	t.Helper()
	e := &fakeEntry{}
	old := prepareStartOf
	prepareStartOf = func(st *HostState) ([]string, string) {
		e.set(st.autostartOn())
		return nil, ""
	}
	t.Cleanup(func() { prepareStartOf = old })
	return e
}

// Review round 3 @ 「连接你的 iPhone」 2–4: a start applies the autostart preference saved when it holds the lock, not
// the one it read before; with the pairing replaced it changes nothing.
func TestStartAppliesTheSavedAutostartPreference(t *testing.T) {
	t.Setenv("GENKIAI_ASSIST_HOME", t.TempDir())
	entry := stubPrepareStart(t)
	st := &HostState{Base: "https://a.example", ProjectID: "p1", HostID: "h1", Token: "t1"}
	if err := saveState(st); err != nil {
		t.Fatal(err)
	}
	loaded := *st // what main read: autostart on
	unlock, err := lockStateDir(stateDir("p1"))
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() {
		_, _, err := startPrepared(&loaded)
		done <- err
	}()
	select {
	case err := <-done:
		t.Fatalf("the start ran while the lock was held: %v", err)
	case <-time.After(300 * time.Millisecond):
	}
	off := *st
	no := false
	off.Autostart = &no // `--autostart off` in another process
	if err := saveState(&off); err != nil {
		t.Fatal(err)
	}
	unlock()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if len(entry.applied) != 1 || entry.applied[0] || loaded.autostartOn() {
		t.Fatalf("applied %v, copy on=%v — want the saved off", entry.applied, loaded.autostartOn())
	}
	newer := *st
	newer.HostID, newer.Token = "h2", "t2"
	if err := saveState(&newer); err != nil {
		t.Fatal(err)
	}
	if _, _, err := startPrepared(&loaded); !errors.Is(err, errPairingChanged) || len(entry.applied) != 1 {
		t.Fatalf("a replaced pairing: %v, applied %v", err, entry.applied)
	}
}

// A start (which read "on") and `--autostart off` at the same time: whichever goes first, the entry ends off.
func TestStartAndAutostartOffAtOnce(t *testing.T) {
	t.Setenv("GENKIAI_ASSIST_HOME", t.TempDir())
	entry := stubPrepareStart(t)
	for i := 0; i < 40; i++ {
		st := &HostState{Base: "https://a.example", ProjectID: "p1", HostID: "h1", Token: fmt.Sprintf("t%d", i)}
		if err := saveState(st); err != nil {
			t.Fatal(err)
		}
		starting, leaving := *st, *st
		start := make(chan struct{})
		var wg sync.WaitGroup
		var errStart, errOff error
		wg.Add(2)
		go func() { defer wg.Done(); <-start; _, _, errStart = startPrepared(&starting) }()
		go func() {
			defer wg.Done()
			<-start
			_, errOff = saveAutostart(&leaving, false, func(_ *HostState, on bool) []string { entry.set(on); return nil })
		}()
		close(start)
		wg.Wait()
		if errStart != nil || errOff != nil {
			t.Fatalf("round %d: start %v, off %v", i, errStart, errOff)
		}
		if entry.on {
			t.Fatalf("round %d: the start brought the entry back after --autostart off (applied %v)", i, entry.applied)
		}
	}
}

// Review round 3: a revoke whose cleanup fails (here: the lock stays held) says so instead of leaving the pairing
// behind without a word.
func TestRevokeLogsACleanupFailure(t *testing.T) {
	srv := httptest.NewServer(http.NotFoundHandler())
	defer srv.Close()
	app := testApp(t, srv, 16)
	if err := saveState(app.st); err != nil {
		t.Fatal(err)
	}
	log := &syncBuf{}
	app.ui.out = log
	old := stateLockWait
	stateLockWait = 200 * time.Millisecond
	t.Cleanup(func() { stateLockWait = old })
	unlock, err := lockStateDir(stateDir(app.st.ProjectID))
	if err != nil {
		t.Fatal(err)
	}
	defer unlock()
	app.revoke(4, "unauthorized", "test")
	out := log.String()
	if !strings.Contains(out, "could not remove the saved pairing in "+stateDir("p1")) || !strings.Contains(out, "locked") || !strings.Contains(out, "genkiai-assist --project p1 --leave") {
		t.Fatalf("log %q", out)
	}
	if strings.Contains(out, "newer pairing") {
		t.Fatalf("a cleanup failure reported as a replacement: %q", out)
	}
	if savedPairing(stateDir("p1")) == nil || len(goneIDs()) != 0 {
		t.Fatal("removed without the lock")
	}
}
