package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// The owner's label (Ethan 2026-10-12): welcome carries it, a `label` frame changes it while connected, the console
// header and window title show it, and it is saved with the pairing so the next start shows it before Studio answers.

func welcomeFrame(t *testing.T, body string) map[string]json.RawMessage {
	t.Helper()
	var f map[string]json.RawMessage
	if err := json.Unmarshal([]byte(body), &f); err != nil {
		t.Fatal(err)
	}
	return f
}

func savedLabel(t *testing.T) string {
	t.Helper()
	states, err := loadStates()
	if err != nil || len(states) != 1 {
		t.Fatalf("saved pairings: %v %d", err, len(states))
	}
	return states[0].Label
}

func TestLabelFromWelcomeAndFrame(t *testing.T) {
	srv := httptest.NewServer(http.NotFoundHandler())
	defer srv.Close()
	app := testApp(t, srv, 16)
	app.meta.Hostname = "DESKTOP-7Q"
	if err := saveState(app.st); err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	app.ui.enabled, app.ui.out = true, &out

	app.onWelcome(welcomeFrame(t, `{"t":"welcome","project":{"id":"p1","name":"Test"},"host":{"id":"h1","label":"Build box"},"heartbeatMs":20000}`))
	if app.st.Label != "Build box" || savedLabel(t) != "Build box" {
		t.Fatalf("label %q saved %q", app.st.Label, savedLabel(t))
	}
	if head := app.ui.render(0)[0]; head != `GenkiAI Remote Instance · Build box · project Test` {
		t.Fatalf("header %q", head)
	}
	app.ui.redraw()
	if !strings.HasPrefix(out.String(), "\x1b]0;GenkiAI Remote Instance · Build box · Test\x07") {
		t.Fatalf("first draw does not set the window title: %q", out.String()[:min(80, out.Len())])
	}
	out.Reset()
	app.ui.redraw()
	if strings.Contains(out.String(), "\x1b]0;") {
		t.Fatal("window title sent again although it did not change")
	}

	// an older Studio sends no label: the saved one stays
	app.onWelcome(welcomeFrame(t, `{"t":"welcome","project":{"id":"p1","name":"Test"},"host":{"id":"h1"}}`))
	if app.st.Label != "Build box" {
		t.Fatalf("label dropped by a welcome without one: %q", app.st.Label)
	}

	// rename while connected
	app.setLabel("渲染机")
	if savedLabel(t) != "渲染机" {
		t.Fatalf("rename not saved: %q", savedLabel(t))
	}
	out.Reset()
	app.ui.redraw()
	if !strings.Contains(out.String(), "\x1b]0;GenkiAI Remote Instance · 渲染机 · Test\x07") || !strings.Contains(out.String(), `GenkiAI Remote Instance · 渲染机 · project Test`) {
		t.Fatalf("rename not shown: %q", out.String()[:min(120, out.Len())])
	}

	// cleared: back to the hostname
	app.setLabel("")
	if savedLabel(t) != "" || app.ui.render(0)[0] != `GenkiAI Remote Instance · DESKTOP-7Q · project Test` {
		t.Fatalf("clear: saved %q header %q", savedLabel(t), app.ui.render(0)[0])
	}
	if got := app.windowTitle(); got != "GenkiAI Remote Instance · DESKTOP-7Q · Test" {
		t.Fatalf("title %q", got)
	}
}

// `--autostart off` runs as another process while this one is connected: a later rename or a new project name must
// not write the old preference back (review #23).
func TestLiveSaveKeepsAutostartFromDisk(t *testing.T) {
	srv := httptest.NewServer(http.NotFoundHandler())
	defer srv.Close()
	app := testApp(t, srv, 16)
	if err := saveState(app.st); err != nil {
		t.Fatal(err)
	}
	other := *app.st
	off := false
	other.Autostart = &off
	if err := saveState(&other); err != nil {
		t.Fatal(err)
	}

	app.setLabel("渲染机")
	app.onWelcome(welcomeFrame(t, `{"t":"welcome","project":{"id":"p1","name":"Renamed"},"host":{"id":"h1","label":"渲染机"}}`))
	states, err := loadStates()
	if err != nil || len(states) != 1 {
		t.Fatalf("saved pairings: %v %d", err, len(states))
	}
	got := states[0]
	if got.Autostart == nil || *got.Autostart || got.autostartOn() {
		t.Fatalf("autostart preference overwritten: %v", got.Autostart)
	}
	if got.Label != "渲染机" || got.ProjectName != "Renamed" {
		t.Fatalf("label %q project %q", got.Label, got.ProjectName)
	}

	// and back on from the other process: the next rename keeps it on
	on := true
	other.Autostart = &on
	if err := saveState(&other); err != nil {
		t.Fatal(err)
	}
	app.setLabel("Build box")
	if states, _ = loadStates(); len(states) != 1 || !states[0].autostartOn() || states[0].Label != "Build box" {
		t.Fatalf("after on: %+v", states)
	}
}

func TestWindowTitleDropsControlCharacters(t *testing.T) {
	srv := httptest.NewServer(http.NotFoundHandler())
	defer srv.Close()
	app := testApp(t, srv, 16)
	app.st.ProjectName = "p\x07\x1b]0;evil\u009c"
	app.st.Label = "a\nb"
	got := app.windowTitle()
	for _, r := range got {
		if r < 0x20 || (r >= 0x7f && r <= 0x9f) {
			t.Fatalf("control character %U left in %q", r, got)
		}
	}
	if got != "GenkiAI Remote Instance · a b · p  ]0;evil " {
		t.Fatalf("title %q", got)
	}
}

// Over a real socket: welcome with a label, then the owner renames while connected, then Studio replaces this copy.
// This fake is a Studio from before the challenge: it waits for the hello, which comes after challengeWait.
func TestLabelFrameOverSocket(t *testing.T) {
	shortChallengeWait(t)
	fs := newFakeStudio()
	mux := http.NewServeMux()
	mux.Handle("/", fs.handler())
	mux.HandleFunc("/remote-assist/ws", func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer c.CloseNow()
		ctx := r.Context()
		if _, _, err := c.Read(ctx); err != nil { // hello
			return
		}
		for _, f := range []string{
			`{"t":"welcome","project":{"id":"p1","name":"Test"},"host":{"id":"h1","label":"Build box"},"heartbeatMs":20000}`,
			`{"t":"label","label":"Render box"}`,
			`{"t":"bye","reason":"replaced"}`,
		} {
			if c.Write(ctx, websocket.MessageText, []byte(f)) != nil {
				return
			}
		}
		_, _, _ = c.Read(ctx)
	})
	srv := httptest.NewServer(mux)
	defer srv.Close()
	app := testApp(t, srv, 16)
	if err := saveState(app.st); err != nil {
		t.Fatal(err)
	}
	codeCh := make(chan int, 1)
	go func() { codeCh <- app.run(context.Background()) }()
	select {
	case code := <-codeCh:
		if code != 0 {
			t.Fatalf("exit code %d", code)
		}
	case <-time.After(15 * time.Second):
		t.Fatal("run did not return")
	}
	if app.st.Label != "Render box" || savedLabel(t) != "Render box" {
		t.Fatalf("label %q saved %q", app.st.Label, savedLabel(t))
	}
}
