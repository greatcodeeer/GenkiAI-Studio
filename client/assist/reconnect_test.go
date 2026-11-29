package main

import (
	"bytes"
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// Reconnect behaviour that runs on every OS (Ethan 2026-10-20): jitter on the retry schedule, waits that end when the
// network changes or the machine wakes, an at-once ping on a live connection when the network changes, and the
// message for a relay restart (close 1012).

// syncBuf collects the log lines (UI off) while the program runs.
type syncBuf struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (l *syncBuf) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}

func (l *syncBuf) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.String()
}

// welcomeStudio welcomes every connection and keeps it open; accepted gets the time of each upgrade.
func welcomeStudio(t *testing.T) (*httptest.Server, <-chan time.Time) {
	t.Helper()
	stop := make(chan struct{})
	accepted := make(chan time.Time, 8)
	mux := http.NewServeMux()
	mux.HandleFunc("/remote-assist/ws", func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer c.CloseNow()
		accepted <- time.Now()
		_ = c.Write(r.Context(), websocket.MessageText, []byte(`{"t":"welcome","heartbeatMs":20000}`))
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		go func() {
			<-stop
			cancel()
		}()
		for {
			if _, _, err := c.Read(ctx); err != nil {
				return
			}
		}
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	t.Cleanup(func() { close(stop) })
	return srv, accepted
}

// freezableProxy forwards TCP to srv; once frozen it swallows every byte both ways without closing anything (a link
// that died without a FIN).
func freezableProxy(t *testing.T, srv *httptest.Server) (string, *atomic.Bool) {
	t.Helper()
	frozen := &atomic.Bool{}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	pipe := func(dst, src net.Conn) {
		buf := make([]byte, 32<<10)
		for {
			n, err := src.Read(buf)
			if err != nil {
				_ = dst.Close()
				return
			}
			if !frozen.Load() {
				_, _ = dst.Write(buf[:n])
			}
		}
	}
	go func() {
		for {
			in, err := ln.Accept()
			if err != nil {
				return
			}
			out, err := net.Dial("tcp", srv.Listener.Addr().String())
			if err != nil {
				_ = in.Close()
				continue
			}
			go pipe(out, in)
			go pipe(in, out)
		}
	}()
	return ln.Addr().String(), frozen
}

// startApp runs the program until the returned stop is called.
func startApp(t *testing.T, app *App) (stop func()) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	codeCh := make(chan int, 1)
	go func() { codeCh <- app.run(ctx) }()
	return func() {
		cancel()
		select {
		case <-codeCh:
		case <-time.After(10 * time.Second):
			t.Error("run did not return")
		}
	}
}

// fakeNet replaces netAddrs with an address the test can change.
func fakeNet(t *testing.T) *atomic.Value {
	t.Helper()
	v := &atomic.Value{}
	v.Store("eth0=192.0.2.10/24")
	old := netAddrs
	netAddrs = func() string { return v.Load().(string) }
	t.Cleanup(func() { netAddrs = old })
	return v
}

func setPoll(t *testing.T, d time.Duration) {
	t.Helper()
	old := netPollEvery
	netPollEvery = d
	t.Cleanup(func() { netPollEvery = old })
}

func TestJitterStaysWithinTwentyPercent(t *testing.T) {
	for _, d := range []time.Duration{time.Second, 5 * time.Second, 30 * time.Second} {
		lo, hi := d*8/10, d*12/10
		minSeen, maxSeen := hi, lo
		for i := 0; i < 2000; i++ {
			j := jitter(d)
			if j < lo || j > hi {
				t.Fatalf("jitter(%s) = %s, outside [%s, %s]", d, j, lo, hi)
			}
			minSeen, maxSeen = min(minSeen, j), max(maxSeen, j)
		}
		// 2000 uniform draws: the spread covers most of the range (a constant would leave it at zero)
		if maxSeen-minSeen < (hi-lo)*8/10 {
			t.Fatalf("jitter(%s) spread only %s..%s", d, minSeen, maxSeen)
		}
	}
}

// The outage keeps the owner's steps; only each wait is spread.
func TestOutageWaitsAreSpreadAroundTheSteps(t *testing.T) {
	clock := useFakeClock(t)
	retryJitter = jitter // the fake clock turned it off
	var o outage
	for i := 0; i < 60; i++ {
		down := clock.Now().Sub(o.since)
		if o.since.IsZero() {
			down = 0
		}
		step := retryDelay(down)
		w := o.next()
		if w < step*8/10 || w > step*12/10 {
			t.Fatalf("wait %d after %s down: %s, step %s", i, down, w, step)
		}
		clock.Sleep(context.Background(), w)
	}
}

func TestWaitNetEndsWhenTheNetworkChanges(t *testing.T) {
	setPoll(t, 20*time.Millisecond)
	addr := fakeNet(t)
	go func() {
		time.Sleep(150 * time.Millisecond)
		addr.Store("wlan0=198.51.100.7/24")
	}()
	start := time.Now()
	ok, why := waitNet(context.Background(), 10*time.Second)
	if !ok || why != "the network of this machine changed" {
		t.Fatalf("waitNet = %v, %q", ok, why)
	}
	if took := time.Since(start); took > 2*time.Second {
		t.Fatalf("ended %s after the change was made", took)
	}
}

func TestWaitNetEndsAfterTheMachineSlept(t *testing.T) {
	setPoll(t, 20*time.Millisecond)
	fakeNet(t)
	var jump atomic.Int64
	old := wallNow
	wallNow = func() time.Time { return time.Now().Add(time.Duration(jump.Load())) }
	t.Cleanup(func() { wallNow = old })
	go func() {
		time.Sleep(150 * time.Millisecond)
		jump.Store(int64(40 * time.Minute)) // the wall clock went on while the process stood still
	}()
	ok, why := waitNet(context.Background(), 10*time.Second)
	if !ok || why != "this machine woke from sleep" {
		t.Fatalf("waitNet = %v, %q", ok, why)
	}
}

func TestWaitNetRunsItsTimeWhenNothingChanges(t *testing.T) {
	setPoll(t, 20*time.Millisecond)
	fakeNet(t)
	start := time.Now()
	ok, why := waitNet(context.Background(), 300*time.Millisecond)
	if !ok || why != "" {
		t.Fatalf("waitNet = %v, %q", ok, why)
	}
	if took := time.Since(start); took < 300*time.Millisecond {
		t.Fatalf("ended after %s", took)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if ok, _ := waitNet(ctx, time.Second); ok {
		t.Fatal("a cancelled wait reported ok")
	}
}

// netAddrs reads this machine: something is up (the test machine has a network), and two looks agree.
func TestNetAddrsOfThisMachine(t *testing.T) {
	start := time.Now()
	a := netAddrs()
	took := time.Since(start)
	b := netAddrs()
	t.Logf("netAddrs (%s): %s", took, a)
	if a == "" || a == "?" {
		t.Fatalf("netAddrs = %q", a)
	}
	if a != b {
		t.Fatalf("two looks differ:\n%s\n%s", a, b)
	}
	if took > 500*time.Millisecond {
		t.Fatalf("one look took %s (it runs every second)", took)
	}
}

// On a live connection a network change sends a ping at once: over a dead link it fails within netPingTimeout and the
// program reconnects long before the regular ping would have noticed.
func TestNetworkChangePingsAtOnce(t *testing.T) {
	oldEvery, oldTimeout, oldNet := pingEvery, pingTimeout, netPingTimeout
	pingEvery, pingTimeout, netPingTimeout = time.Hour, time.Hour, 300*time.Millisecond
	t.Cleanup(func() { pingEvery, pingTimeout, netPingTimeout = oldEvery, oldTimeout, oldNet })
	setPoll(t, 50*time.Millisecond)
	addr := fakeNet(t)

	srv, accepted := welcomeStudio(t)
	proxy, frozen := freezableProxy(t, srv)
	app := testApp(t, srv, 16)
	app.st.Base = "http://" + proxy
	if err := saveState(app.st); err != nil {
		t.Fatal(err)
	}
	out := &syncBuf{}
	app.ui.out = out
	stop := startApp(t, app)
	defer stop()
	select {
	case <-accepted:
	case <-time.After(5 * time.Second):
		t.Fatal("first connection never arrived")
	}

	// a change while the link works: the ping is answered, the connection stays
	addr.Store("eth0=192.0.2.10/24,wlan0=198.51.100.7/24")
	time.Sleep(600 * time.Millisecond)
	select {
	case <-accepted:
		t.Fatalf("reconnected although the link answered:\n%s", out)
	default:
	}

	// a change while the link is dead: the ping fails within netPingTimeout, then the reconnect
	frozen.Store(true)
	cut := time.Now()
	addr.Store("wlan0=198.51.100.99/24")
	time.Sleep(netPingTimeout + 200*time.Millisecond)
	frozen.Store(false)
	select {
	case at := <-accepted:
		if gap := at.Sub(cut); gap > netPingTimeout+50*time.Millisecond+1200*time.Millisecond+time.Second {
			t.Fatalf("reconnected %s after the change", gap)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("no reconnect after the network changed on a dead link:\n%s", out)
	}
	if !strings.Contains(out.String(), "the network of this machine changed and the link did not answer a ping in 300ms") {
		t.Fatalf("log:\n%s", out)
	}
}

// The relay closes with 1012 when it restarts: the log says so instead of a bare close code, and the next try follows
// the schedule (1 s).
func TestRelayRestartCloseIsNamed(t *testing.T) {
	clock := useFakeClock(t)
	mux := http.NewServeMux()
	mux.HandleFunc("/remote-assist/ws", func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		_ = c.Write(r.Context(), websocket.MessageText, []byte(`{"t":"welcome","heartbeatMs":20000}`))
		_ = c.Close(websocket.StatusServiceRestart, "relay restarting")
	})
	srv := httptest.NewServer(mux)
	defer srv.Close()
	app := testApp(t, srv, 16)
	if err := saveState(app.st); err != nil {
		t.Fatal(err)
	}
	out := &syncBuf{}
	app.ui.out = out
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	clock.onWait = func(n int, d time.Duration) bool {
		cancel()
		return false
	}
	codeCh := make(chan int, 1)
	go func() { codeCh <- app.run(ctx) }()
	select {
	case <-codeCh:
	case <-time.After(10 * time.Second):
		t.Fatal("run did not return")
	}
	if !strings.Contains(out.String(), "the relay in front of Studio is restarting (1012)") {
		t.Fatalf("log:\n%s", out)
	}
	if w := clock.Waits(); len(w) != 1 || w[0] != time.Second {
		t.Fatalf("waits %v", w)
	}
}

// slowProxy forwards TCP to srv; Studio's bytes reach the program delay late (a slow but working link).
func slowProxy(t *testing.T, srv *httptest.Server) (string, *atomic.Int64) {
	t.Helper()
	delay := &atomic.Int64{}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	pipe := func(dst, src net.Conn, slow bool) {
		buf := make([]byte, 32<<10)
		for {
			n, err := src.Read(buf)
			if err != nil {
				_ = dst.Close()
				return
			}
			if d := time.Duration(delay.Load()); slow && d > 0 {
				time.Sleep(d)
			}
			if _, err := dst.Write(buf[:n]); err != nil {
				_ = src.Close()
				return
			}
		}
	}
	go func() {
		for {
			in, err := ln.Accept()
			if err != nil {
				return
			}
			out, err := net.Dial("tcp", srv.Listener.Addr().String())
			if err != nil {
				_ = in.Close()
				continue
			}
			go pipe(out, in, false)
			go pipe(in, out, true)
		}
	}()
	return ln.Addr().String(), delay
}

// review#1 major: a pong that takes longer than the sleep check's window but less than pingTimeout held up the polls,
// the next poll saw the wall clock jump, called it a wake from sleep and sent a ping with the short timeout — which the
// same slow link could not answer, so a working connection was dropped.
func TestSlowPongIsNotSleep(t *testing.T) {
	oldEvery, oldTimeout, oldNet, oldGap := pingEvery, pingTimeout, netPingTimeout, sleepGap
	pingEvery, pingTimeout, netPingTimeout, sleepGap = 200*time.Millisecond, 2*time.Second, 300*time.Millisecond, 300*time.Millisecond
	t.Cleanup(func() { pingEvery, pingTimeout, netPingTimeout, sleepGap = oldEvery, oldTimeout, oldNet, oldGap })
	setPoll(t, 50*time.Millisecond)
	fakeNet(t)

	srv, accepted := welcomeStudio(t)
	proxy, delay := slowProxy(t, srv)
	app := testApp(t, srv, 16)
	app.st.Base = "http://" + proxy
	if err := saveState(app.st); err != nil {
		t.Fatal(err)
	}
	out := &syncBuf{}
	app.ui.out = out
	stop := startApp(t, app)
	defer stop()
	select {
	case <-accepted:
	case <-time.After(5 * time.Second):
		t.Fatal("first connection never arrived")
	}
	delay.Store(int64(700 * time.Millisecond)) // > poll + sleepGap, < pingTimeout, > netPingTimeout
	time.Sleep(3 * time.Second)
	select {
	case <-accepted:
		t.Fatalf("a slow but working link was dropped:\n%s", out)
	default:
	}
	if strings.Contains(out.String(), "disconnected") {
		t.Fatalf("log:\n%s", out)
	}
}
