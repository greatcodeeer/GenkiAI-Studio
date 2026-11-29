package main

import (
	"encoding/xml"
	"io"
	"strings"
	"testing"
)

// The macOS pieces that are plain text or arithmetic, so they are checked on every OS.

func TestLaunchAgentPlist(t *testing.T) {
	got := launchAgentPlist("p1", "/Users/a b/genkiai-assist", "/Users/a b", "/Users/a b/cfg/p1/agent.log", "")
	for _, part := range []string{
		"<key>Label</key>\n\t<string>genkiai-assist-p1</string>",
		"<array>\n\t\t<string>/Users/a b/genkiai-assist</string>\n\t\t<string>--project</string>\n\t\t<string>p1</string>\n\t\t<string>--service</string>\n\t</array>",
		"<key>WorkingDirectory</key>\n\t<string>/Users/a b</string>",
		"<key>RunAtLoad</key>\n\t<true/>",
		"<key>KeepAlive</key>\n\t<dict>\n\t\t<key>SuccessfulExit</key>\n\t\t<false/>\n\t</dict>",
		"<key>ThrottleInterval</key>\n\t<integer>10</integer>",
		"<key>StandardOutPath</key>\n\t<string>/Users/a b/cfg/p1/agent.log</string>",
		"<key>StandardErrorPath</key>\n\t<string>/Users/a b/cfg/p1/agent.log</string>",
	} {
		if !strings.Contains(got, part) {
			t.Fatalf("missing %q in:\n%s", part, got)
		}
	}
	if !strings.HasPrefix(got, `<?xml version="1.0" encoding="UTF-8"?>`+"\n<!DOCTYPE plist ") || !strings.HasSuffix(got, "</dict>\n</plist>\n") {
		t.Fatalf("frame:\n%s", got)
	}
	// launchd's own PATH stays: no directory that another account may own is put in front of the system's
	if strings.Contains(got, "EnvironmentVariables") || strings.Contains(got, "PATH") || strings.Contains(got, "homebrew") {
		t.Fatalf("the plist sets an environment:\n%s", got)
	}
	withHome := launchAgentPlist("p1", "/x/genkiai-assist", "/Users/a", "/l", "/Users/a/cfg & more")
	if !strings.Contains(withHome, "<key>EnvironmentVariables</key>\n\t<dict>\n\t\t<key>GENKIAI_ASSIST_HOME</key>\n\t\t<string>/Users/a/cfg &amp; more</string>\n\t</dict>\n\t<key>RunAtLoad</key>") || strings.Contains(withHome, "PATH") {
		t.Fatalf("pairing folder:\n%s", withHome)
	}
}

// Text from outside (a path with markup characters, a project id with odd characters) stays text, and the label keeps
// to one safe file name.
func TestLaunchAgentPlistEscapes(t *testing.T) {
	got := launchAgentPlist("a/b <x>&", "/tmp/<b>&\"x\"/genkiai-assist", "/tmp/h&h", "/tmp/l<og", "/tmp/c<fg")
	if strings.Contains(got, "<b>") || strings.Contains(got, "<x>") || strings.Contains(got, "h&h") || strings.Contains(got, "l<og") || strings.Contains(got, "c<fg") {
		t.Fatalf("raw markup in:\n%s", got)
	}
	if !strings.Contains(got, "<string>genkiai-assist-a_b__x__</string>") {
		t.Fatalf("label:\n%s", got)
	}
	if !strings.Contains(got, "<string>a/b &lt;x&gt;&amp;</string>") {
		t.Fatalf("project argument:\n%s", got)
	}
	dec := xml.NewDecoder(strings.NewReader(got))
	dec.Strict = true
	for {
		if _, err := dec.Token(); err == io.EOF {
			break
		} else if err != nil {
			t.Fatalf("not well-formed: %v\n%s", err, got)
		}
	}
}

func TestAgentLabel(t *testing.T) {
	for id, want := range map[string]string{"genkiai-main": "genkiai-assist-genkiai-main", "a b/c": "genkiai-assist-a_b_c", "x.y_z": "genkiai-assist-x.y_z"} {
		if got := agentLabel(id); got != want {
			t.Fatalf("agentLabel(%q) = %q, want %q", id, got, want)
		}
	}
}

func TestLaunchdExit(t *testing.T) {
	for c, want := range map[int]int{0: 0, 1: 1, 2: 0, 3: 0, 4: 0, 5: 0, 6: 6, 130: 130} {
		if got := launchdExit(c); got != want {
			t.Fatalf("launchdExit(%d) = %d, want %d", c, got, want)
		}
	}
}

func TestPsGroupUsage(t *testing.T) {
	out := "    1  22864 Ss  \n" +
		"  700   1024 S   \n" +
		"  700   2048 R+  \n" +
		"  700      0 Z   \n" + // a zombie holds nothing
		"  701   4096 S   \n" +
		" 7000   8192 S   \n" + // another group whose id starts with the same digits
		"garbage line\n" +
		"  700    abc S   \n" + // rss does not parse
		"  700   512\n" // too few fields
	u := psGroupUsage(out, 700)
	if u.procs != 2 || u.mem != (1024+2048)*1024 {
		t.Fatalf("group 700: %+v", u)
	}
	if u := psGroupUsage(out, 42); u.procs != 0 || u.mem != 0 {
		t.Fatalf("an empty group: %+v", u)
	}
	if u := psGroupUsage("", 700); u.procs != 0 || u.mem != 0 {
		t.Fatalf("no output: %+v", u)
	}
}

func TestAvailableFromLevel(t *testing.T) {
	const total = 16 << 30
	if got := availableFromLevel(total, 25); got != total/4 {
		t.Fatalf("25 %%: %d", got)
	}
	if got := availableFromLevel(total, 0); got != 0 {
		t.Fatalf("0 %%: %d", got)
	}
	if got := availableFromLevel(total, 250); got != total { // a level out of range never exceeds the total
		t.Fatalf("clamped: %d", got)
	}
	// floor(total × level / 100) for totals that 100 does not divide: 16 GiB at 5 % is exactly the guard's total/20
	// line, not a few bytes under it (under it, three samples would stop the largest job)
	for _, tot := range []uint64{16 << 30, 8 << 30, 24 << 30, 36 << 30, 17179869183, 1} {
		for _, level := range []uint32{0, 1, 5, 10, 33, 99, 100} {
			if got, want := availableFromLevel(tot, level), tot/100*uint64(level)+tot%100*uint64(level)/100; got != want || got > tot {
				t.Fatalf("total %d level %d: %d, want %d", tot, level, got, want)
			}
		}
		if got := availableFromLevel(tot, 5); got < tot/20 {
			t.Fatalf("total %d at 5 %%: %d is under the guard's line %d", tot, got, tot/20)
		}
		if got := availableFromLevel(tot, 4); tot >= 100 && got >= tot/20 {
			t.Fatalf("total %d at 4 %%: %d is not under the guard's line %d", tot, got, tot/20)
		}
	}
}
