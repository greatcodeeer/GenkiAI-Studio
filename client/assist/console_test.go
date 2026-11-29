package main

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// The console keeps to what a person at the machine needs (Ethan 2026-10-20).

// cells is the width clip assumes for s.
func cells(s string) int {
	n := 0
	for _, r := range s {
		n += cellsOf(r)
	}
	return n
}

// A wide line must not wrap: on Win-Test a header with a Chinese project name took two rows, every redraw moved up one
// row too few, and the header piled up on the screen.
func TestClipKeepsWideTextOnOneRow(t *testing.T) {
	head := "GenkiAI Remote Instance · US-EAST-2 · project 远程Win小主机"
	for _, n := range []int{20, 40, 57, 79} {
		got := clip(head, n)
		if cells(got) > n {
			t.Fatalf("clip(%d) = %q, %d cells", n, got, cells(got))
		}
		if !strings.HasSuffix(got, "..") && got != head {
			t.Fatalf("clip(%d) = %q: cut without a mark", n, got)
		}
	}
	if got := clip("Connected · 00:21:32", 79); got != "Connected · 00:21:32" {
		t.Fatalf("short line changed: %q", got)
	}
	if got := clip("a\tb\x1b[2Jc", 79); got != "a b [2Jc" {
		t.Fatalf("control characters kept: %q", got)
	}
}

func TestConsoleFitsTheWindow(t *testing.T) {
	srv := httptest.NewServer(http.NotFoundHandler())
	defer srv.Close()
	app := testApp(t, srv, 16)
	app.ui.enabled = true
	app.startHint = "Starts at sign-in. By hand: restart.bat in C:\\Users\\X"
	for i := 0; i < 12; i++ {
		app.runner.enqueue(&JobSpec{ID: fmt.Sprintf("job%02d", i), Script: "sleep 60"})
	}
	for i := 0; i < 8; i++ {
		app.ui.log("event %d", i)
	}
	for _, h := range []int{0, 40, 24, 16, 12, 9, 6} {
		lines := app.ui.render(h)
		if h > 0 && len(lines) > max(h-1, 3) {
			t.Fatalf("height %d: %d lines\n%s", h, len(lines), strings.Join(lines, "\n"))
		}
		if !strings.HasPrefix(lines[0], "GenkiAI Remote Instance · ") || !strings.HasPrefix(lines[len(lines)-2], "Ctrl+C") && !strings.HasPrefix(lines[len(lines)-1], "Ctrl+C") {
			t.Fatalf("height %d: head or foot missing\n%s", h, strings.Join(lines, "\n"))
		}
	}
	if lines := app.ui.render(0); len(lines) != 2+1+1+12+1+uiRecentLines+1+2 {
		t.Fatalf("unbounded window: %d lines", len(lines))
	}
	app.runner.stopAll("test end")
}

func TestShortReason(t *testing.T) {
	cases := map[string]error{
		"cannot resolve zion.rsi.am":              errors.New(`failed to WebSocket dial: failed to send handshake request: Get "https://zion.rsi.am/remote-assist/ws": dial tcp: lookup zion.rsi.am: no such host`),
		"connection refused":                      errors.New(`failed to WebSocket dial: failed to send handshake request: Get "https://x/remote-assist/ws": dial tcp 1.2.3.4:443: connect: connection refused`),
		"connection reset by peer":                errors.New(`failed to get reader: read tcp 10.0.0.2:5555->1.2.3.4:443: read: connection reset by peer`),
		"the connection was closed":               errors.New(`failed to get reader: failed to read frame header: EOF`),
		"timed out":                               fmt.Errorf("failed to WebSocket dial: %w", context.DeadlineExceeded),
		"handshake refused: HTTP 502":             plainError("handshake refused: HTTP 502"),
		"Studio is restarting":                    fmt.Errorf("wrapped: %w", plainError("Studio is restarting")),
		"certificate signed by unknown authority": errors.New(`tls: failed to verify certificate: x509: certificate signed by unknown authority`),
	}
	if got := shortReason(errors.New(`dial tcp: lookup zion.rsi.am on 127.0.0.53:53: no such host`)); got != "cannot resolve zion.rsi.am" {
		t.Errorf("resolver form: %q", got)
	}
	for want, err := range cases {
		if got := shortReason(err); got != want {
			t.Errorf("shortReason(%v) = %q, want %q", err, got, want)
		}
	}
}

// Without --service an outage is one line on the screen and the return one more; the failed retries in between and the
// routine job lines stay off it. With --service (the record for troubleshooting) they are written.
func TestOneLinePerOutage(t *testing.T) {
	for _, verbose := range []bool{false, true} {
		t.Run(fmt.Sprintf("verbose=%v", verbose), func(t *testing.T) {
			clock := useFakeClock(t)
			var conns atomic.Int32
			mux := http.NewServeMux()
			mux.HandleFunc("/remote-assist/ws", func(w http.ResponseWriter, r *http.Request) {
				n := conns.Add(1)
				if n < 6 {
					http.Error(w, "studio down", http.StatusBadGateway)
					return
				}
				c, err := websocket.Accept(w, r, nil)
				if err != nil {
					return
				}
				_ = c.Write(r.Context(), websocket.MessageText, []byte(`{"t":"welcome","heartbeatMs":20000}`))
				_ = c.Close(websocket.StatusNormalClosure, "")
			})
			srv := httptest.NewServer(mux)
			defer srv.Close()
			app := testApp(t, srv, 16)
			app.ui.verbose = verbose
			if err := saveState(app.st); err != nil {
				t.Fatal(err)
			}
			out := &syncBuf{}
			app.ui.out = out
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			clock.onWait = func(n int, d time.Duration) bool {
				if n == 7 {
					cancel()
					return false
				}
				return true
			}
			done := make(chan int, 1)
			go func() { done <- app.run(ctx) }()
			select {
			case <-done:
			case <-time.After(10 * time.Second):
				t.Fatal("run did not return")
			}
			app.runner.enqueue(&JobSpec{ID: "routine01", Script: "true"})
			log := out.String()
			reach := strings.Count(log, "cannot reach 127.0.0.1")
			retries := strings.Count(log, "connection: handshake refused: HTTP 502")
			if reach != 1 || !strings.Contains(log, "cannot reach 127.0.0.1") || !strings.Contains(log, "handshake refused: HTTP 502 — retrying") || !strings.Contains(log, `connected to project "Test"`) || strings.Count(log, "disconnected: closed by Studio (1000) — reconnecting") != 2 {
				t.Fatalf("log:\n%s", log)
			}
			// the same reason again is not repeated, not even with --service
			if retries != 0 || strings.Contains(log, "queued: true") != verbose {
				t.Fatalf("details (verbose=%v):\n%s", verbose, log)
			}
			app.runner.stopAll("test end")
		})
	}
}
