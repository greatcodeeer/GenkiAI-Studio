package main

import (
	"context"
	"fmt"
	"io"
	"os"
	"strings"
	"sync"
	"time"
)

// Console (plan §2.3): one window, redrawn once a second with ANSI; `--no-ui` or a non-terminal stdout degrades to
// one log line per event. Ethan 2026-10-20: the console shows only what a person at the machine needs — the name, the
// connection state, the jobs, and the key events (connected, disconnected with a short reason, approval, denial, stop).
// Details (each job queued / started / finished, every failed retry, screenshots) go only to the `--service` log, the
// record for troubleshooting.

const uiRecentLines = 5
const uiTableRows = 12

type UI struct {
	app     *App
	enabled bool
	verbose bool // --service: details too
	out     io.Writer
	mu      sync.Mutex
	recent  []string
	drawn   int
	width   int
	height  int
	title   string // the window title last sent (OSC 0), so it is sent only when it changes
}

func newUI(wantUI, verbose bool) *UI {
	u := &UI{out: os.Stdout, width: 120, verbose: verbose}
	if wantUI && isTerminal(os.Stdout) {
		u.enabled = setupConsole()
	}
	return u
}

// log records a key event: on screen with the console, one line without it.
func (u *UI) log(format string, args ...any) {
	line := time.Now().Format("15:04:05") + " " + fmt.Sprintf(format, args...)
	u.mu.Lock()
	defer u.mu.Unlock()
	if !u.enabled {
		fmt.Fprintln(u.out, line)
		return
	}
	u.recent = append(u.recent, line)
	if len(u.recent) > uiRecentLines {
		u.recent = u.recent[len(u.recent)-uiRecentLines:]
	}
}

// detail records what only troubleshooting needs: written with --service, dropped otherwise.
func (u *UI) detail(format string, args ...any) {
	if !u.verbose || u.enabled {
		return
	}
	u.log(format, args...)
}

func (u *UI) loop(ctx context.Context) {
	if !u.enabled {
		return
	}
	t := time.NewTicker(time.Second)
	defer t.Stop()
	u.redraw()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			u.redraw()
		}
	}
}

// flushFinal leaves the last table on screen followed by the recent log lines, then a blank line for the shell.
func (u *UI) flushFinal() {
	if !u.enabled {
		return
	}
	u.redraw()
	u.mu.Lock()
	u.drawn = 0
	fmt.Fprint(u.out, "\n")
	u.mu.Unlock()
}

func (u *UI) redraw() {
	if u.app == nil {
		return
	}
	if w, h := termSize(); w > 20 {
		u.mu.Lock()
		u.width, u.height = w, h
		u.mu.Unlock()
	}
	u.mu.Lock()
	width, height := u.width, u.height
	u.mu.Unlock()
	lines := u.render(height)
	title := u.app.windowTitle()
	u.mu.Lock()
	defer u.mu.Unlock()
	var b strings.Builder
	if title != u.title {
		// OSC 0: the console window / tab shows which machine this is (conhost with VT processing, Windows Terminal, xterm-likes)
		fmt.Fprintf(&b, "\x1b]0;%s\x07", title)
		u.title = title
	}
	if u.drawn > 0 {
		fmt.Fprintf(&b, "\x1b[%dA\r\x1b[J", u.drawn)
	}
	// every line stays one row: a line that wrapped would make the next redraw move up too few rows and leave copies
	for _, l := range lines {
		b.WriteString(clip(l, width-1))
		b.WriteString("\n")
	}
	fmt.Fprint(u.out, b.String())
	u.drawn = len(lines)
}

// render is the screen; with a known window height it keeps below it (jobs first, then events, give way), since the
// redraw cannot move above the top of the window.
func (u *UI) render(height int) []string {
	app := u.app
	app.mu.Lock()
	online, onlineSince, offlineAt, nextTry := app.online, app.onlineSince, app.offlineAt, app.nextTry
	held, heldSince := app.held, app.heldSince
	project, label := app.st.ProjectName, app.st.Label
	app.mu.Unlock()
	now := time.Now()
	name := label
	if name == "" {
		name = app.meta.Hostname
	}
	head := []string{"GenkiAI Remote Instance · " + name + " · project " + project}
	switch {
	case online:
		head = append(head, "Connected · "+hms(now.Sub(onlineSince)))
	case held:
		head = append(head, fmt.Sprintf("Waiting since %s for someone in the project to allow this machine (key %s)", heldSince.Local().Format("15:04"), app.fingerprint(nil)))
	case !offlineAt.IsZero():
		retry := ""
		if nextTry.After(now) {
			retry = fmt.Sprintf(" · retry in %d s", int(nextTry.Sub(now).Seconds())+1)
		}
		head = append(head, "Offline · "+hms(now.Sub(offlineAt))+retry)
	default:
		head = append(head, "Connecting to "+hostOf(app.st.Base)+" …")
	}

	var jobs []string
	for _, j := range app.runner.table(uiTableRows) {
		j.mu.Lock()
		state, exit, started, ended, last, kind := j.State, j.Exit, j.StartedAt, j.EndedAt, j.LastLine, j.Kind
		j.mu.Unlock()
		st := state
		if kind == "shot" && state == "done" {
			st = "uploaded"
		} else if exit != nil && (state == "done" || state == "failed") {
			st = fmt.Sprintf("%s %d", state, *exit)
		}
		el := "—"
		switch {
		case started.IsZero():
		case ended.IsZero():
			el = hms(now.Sub(started))
		default:
			el = hms(ended.Sub(started))
		}
		jobs = append(jobs, fmt.Sprintf("%-8s %-10s %-9s %s", clip(shortID(j.ID), 8), st, el, last))
	}
	u.mu.Lock()
	recent := append([]string(nil), u.recent...)
	u.mu.Unlock()
	foot := []string{"Ctrl+C stops it (running jobs end first)."}
	if app.startHint != "" {
		foot = append(foot, app.startHint)
	}

	// fit the window: head + blank + jobs (or "No jobs yet.") + blank + events + blank + foot, one row spare
	if height > 0 {
		rows := func() int {
			n := len(head) + 1 + 1 + len(jobs) + 1 + len(foot) + 1
			if len(jobs) > 0 {
				n++ // the table title
			}
			if len(recent) > 0 {
				n += len(recent) + 1
			}
			return n
		}
		for rows() > height {
			switch {
			case len(jobs) > 3:
				jobs = jobs[:len(jobs)-1]
			case len(recent) > 2:
				recent = recent[1:]
			case len(foot) > 1:
				foot = foot[:1]
			case len(jobs) > 1:
				jobs = jobs[:len(jobs)-1]
			case len(recent) > 0:
				recent = recent[1:]
			default:
				return append(head, foot...) // a window this low shows the state only
			}
		}
	}
	lines := append(head, "")
	if len(jobs) == 0 {
		lines = append(lines, "No jobs yet.")
	} else {
		lines = append(lines, fmt.Sprintf("%-8s %-10s %-9s %s", "JOB", "STATE", "TIME", "LAST LINE"))
		lines = append(lines, jobs...)
	}
	lines = append(lines, "")
	if len(recent) > 0 {
		lines = append(lines, recent...)
		lines = append(lines, "")
	}
	return append(lines, foot...)
}

// hostOf is the host of a base URL (https://zion.rsi.am → zion.rsi.am).
func hostOf(base string) string {
	if i := strings.Index(base, "://"); i >= 0 {
		base = base[i+3:]
	}
	return strings.TrimRight(base, "/")
}

// windowTitle names the machine the way the project does: the owner's label, else the hostname.
func (app *App) windowTitle() string {
	app.mu.Lock()
	project, label := app.st.ProjectName, app.st.Label
	app.mu.Unlock()
	name := label
	if name == "" {
		name = app.meta.Hostname
	}
	var b strings.Builder
	for _, r := range "GenkiAI Remote Instance · " + name + " · " + project {
		if r < 0x20 || (r >= 0x7f && r <= 0x9f) {
			r = ' ' // a control character would end the OSC sequence early or start another one
		}
		b.WriteRune(r)
	}
	return b.String()
}

func hms(d time.Duration) string {
	if d < 0 {
		d = 0
	}
	s := int(d.Seconds())
	return fmt.Sprintf("%02d:%02d:%02d", s/3600, (s%3600)/60, s%60)
}

// clip cuts a line to n cells (control characters replaced) so one logical line stays one terminal row. A non-ASCII
// character counts as two cells: CJK is wide everywhere, and in a CJK console punctuation such as "·" is too — counting
// too wide only cuts a long line a little early, counting too narrow wraps it. The cut is marked with ASCII "..".
func clip(s string, n int) string {
	n = max(n, 3)
	cells := 0
	for _, r := range s {
		cells += cellsOf(r)
	}
	var b strings.Builder
	used := 0
	for _, r := range s {
		if r < 0x20 || r == 0x7f {
			r = ' '
		}
		if cells > n && used+cellsOf(r) > n-2 {
			b.WriteString("..")
			break
		}
		b.WriteRune(r)
		used += cellsOf(r)
	}
	return b.String()
}

func cellsOf(r rune) int {
	if r > 0x7e {
		return 2
	}
	return 1
}
