// genkiai-assist — the program a tenant runs on their own Windows / Linux / macOS machine so the GenkiAI project can run work there.
// Design: research/remote-assist-plan-2026-10-12.md §2 / §3. Studio side: client/server/src/remote-assist/.
//
// One static binary, no installer. It connects OUTBOUND to the project's Studio at the base URL of the pairing link (a Space's
// relay subdomain, or a self-hosted node's own address — the binary never talks to the relay itself), keeps a console
// window open with status, and executes jobs in subprocesses. Pairing is a one-time `--join <url>`; afterwards the saved
// token under the user's config directory is enough. To come back after a reboot it installs a sign-in task (or a Run
// value) on Windows, a systemd --user unit (or crontab @reboot line) on Linux and a LaunchAgent on macOS, and writes
// restart.bat next to itself on Windows (autostart_*.go); the project allows each boot of the machine once (machine.go,
// ws.go).
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	_ "golang.org/x/crypto/x509roots/fallback" // static Linux binaries have no system CA bundle to lean on
)

// version is stamped by build.mjs (`-X main.version=<git sha>`).
var version = "dev"

const usage = `genkiai-assist — run work on this machine for a GenkiAI project (Remote Instance)

  genkiai-assist --join <url>        pair this machine with a project (people in the project get the url), then stay connected
  genkiai-assist                     connect with the saved pairing (when only one project is paired)
  genkiai-assist --project <id>      choose a pairing when several projects are paired
  genkiai-assist --leave             forget the pairing on this machine and free the slot in the project
  genkiai-assist --list              show the pairings saved on this machine
  genkiai-assist --autostart on|off  start this pairing again after a reboot (on by default) or stop doing so

Options:
  --no-ui        print one log line per event instead of redrawing the console
  --service      the same, for the autostart entry (no console)
  --version      print the version and exit

Requirements: Windows 10 / Server 2016 or newer (x64), Linux x86_64 / arm64, or macOS on Apple silicon / Intel.
Nothing is installed system-wide.
Windows: a Task Scheduler task (else a value under HKCU\Software\Microsoft\Windows\CurrentVersion\Run) starts it when
you sign in; restart.bat next to this program starts every saved pairing by hand. --autostart off removes the task.
Linux: a user service (systemd --user, else a crontab @reboot line) starts it at boot; --autostart off removes it.
macOS: a LaunchAgent under ~/Library/LaunchAgents starts it when you sign in; --autostart off removes it.
After a restart of the machine someone in the project allows it once in the project's chat before it runs work.
Started by hand it keeps this console window open while connected; close it (or press Ctrl+C) to disconnect — running
jobs are stopped first. Jobs run as the user who started this program. Screenshots need a desktop session.
macOS: screenshots also need the Screen Recording permission for this program (System Settings → Privacy & Security).
Windows: each job runs in a job object with a memory limit of 90 % of physical memory and no process-count limit.
The guard stops jobs with sustained memory growth when machine memory use reaches 90 %.
Memory limits and critically low available memory also stop jobs. Background processes remain under guard.
On Windows, whatever a job leaves running ends when this program exits.

Exit codes: 0 stopped or replaced by another copy, 2 setup problem, 3 pairing ended or failed, 4 token refused,
5 the project denied this start (it can ask again later). On macOS a copy that the LaunchAgent started leaves with 0
instead of 2 to 5, so launchd does not start it again.
`

func main() {
	fs := flag.NewFlagSet("genkiai-assist", flag.ContinueOnError)
	fs.SetOutput(os.Stderr)
	fs.Usage = func() { fmt.Fprint(os.Stderr, usage) }
	joinURL := fs.String("join", "", "pairing url")
	project := fs.String("project", "", "project id (when several are paired)")
	leave := fs.Bool("leave", false, "forget the pairing")
	list := fs.Bool("list", false, "list pairings")
	autostart := fs.String("autostart", "", "on|off: start again after a reboot")
	noUI := fs.Bool("no-ui", false, "log lines instead of a redrawn console")
	service := fs.Bool("service", false, "started by the autostart entry: log lines, no console")
	showVersion := fs.Bool("version", false, "print version")
	if err := fs.Parse(os.Args[1:]); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			os.Exit(0)
		}
		for _, arg := range os.Args[1:] { // the flags did not parse: read --service straight from the arguments
			if arg == "--service" || arg == "-service" {
				startedByAutostart = true
			}
		}
		os.Exit(exitCode(2))
	}
	startedByAutostart = *service
	if *showVersion {
		fmt.Println("genkiai-assist", version)
		return
	}
	if *list {
		states, err := loadStates()
		if err != nil {
			die(2, "cannot read pairings: %v", err)
		}
		if len(states) == 0 {
			fmt.Println("no pairings on this machine — ask someone in the project for a --join url")
			return
		}
		for _, s := range states {
			fmt.Printf("%s  %s  %s  host %s%s  paired %s\n", s.ProjectID, s.ProjectName, s.Base, s.HostID, labelNote(s.Label), s.EnrolledAt.Local().Format("2006-01-02 15:04"))
		}
		return
	}
	switch *autostart {
	case "", "on", "off":
	default:
		die(2, "--autostart takes on or off")
	}
	if *autostart != "" && !autostartSupported {
		die(2, "--autostart is for Windows, Linux and macOS")
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	var id *Identity // read when needed, so a damaged key file does not stand in the way of --leave
	identity := func() *Identity {
		if id == nil {
			var err error
			if id, err = loadIdentity(); err != nil {
				die(2, "cannot set up this machine's key: %v — if the file is damaged, delete it (the project then sees a new key)", err)
			}
		}
		return id
	}

	var st *HostState
	switch {
	case *joinURL != "":
		base, code, err := parseJoinURL(*joinURL)
		if err != nil {
			die(2, "%v", err)
		}
		fmt.Printf("genkiai-assist %s · pairing with %s …\n", version, base)
		before := pairingKeys() // what is saved now: a pairing another --join saves meanwhile is not replaced
		joined := false         // a new pairing, saved with the autostart preference
		res, err := enroll(ctx, base, code, hostMeta(), identity())
		if err != nil {
			var he *HTTPError
			if errors.As(err, &he) {
				switch he.Code {
				case "bad_code":
					st = usedLinkFallback(base, *project)
				case "machine_denied":
					die(3, "this project permanently denied this machine (key %s) — it cannot pair again unless the Space owner unblocks it", id.FP)
				case "host_limit":
					die(3, "this project already has the maximum number of hosts — the owner must revoke one first")
				}
			}
			if st == nil {
				die(3, "pairing failed: %v", err)
			}
		} else {
			st = &HostState{Base: base, ProjectID: res.Project.ID, ProjectName: res.Project.Name, HostID: res.HostID, Label: res.Label, Token: res.Token, EnrolledAt: time.Now()}
			if *autostart != "" { // `--join <url> --autostart off`: the preference goes into the one locked save
				on := *autostart == "on"
				st.Autostart = &on
			}
			// a pairing that is not saved gives its slot back: it would wait for a host that never comes (an iPhone
			// room takes one host)
			conflict, err := saveJoined(st, before)
			if conflict != nil {
				die(3, "%s", joinRefusal(st, conflict, newAPI(st).Leave(ctx)))
			}
			if err != nil {
				die(3, "paired, but the token could not be saved: %v%s", err, leaveNote(newAPI(st).Leave(ctx)))
			}
			joined = true
			fmt.Printf("paired with project %q as host %s%s · saved under %s\n", st.ProjectName, st.HostID, labelNote(st.Label), stateDir(st.ProjectID))
		}
		if *autostart != "" && !joined { // a used link's fallback: the preference of the saved pairing
			if _, err := saveAutostart(st, *autostart == "on", nil); err != nil {
				die(2, "cannot save the autostart preference: %v", err)
			}
		}
	default:
		states, err := loadStates()
		if err != nil {
			die(2, "cannot read pairings: %v", err)
		}
		st = pickState(states, *project)
		if st == nil {
			if len(states) == 0 {
				die(2, "this machine is not paired with any project — run: genkiai-assist --join <url>  (people in the project get the url from the globe menu → Remote Instance → Create)")
			}
			die(2, "several projects are paired — choose one with --project <id>: %s", pairingList(states))
		}
	}

	if *leave {
		api := newAPI(st)
		if err := api.Leave(ctx); err != nil {
			fmt.Fprintf(os.Stderr, "note: the project did not confirm the removal (%v) — the slot stays taken until the owner revokes it\n", err)
		} else {
			fmt.Printf("left project %q — the slot is free again\n", st.ProjectName)
		}
		notes, err := forgetPairing(st)
		switch {
		case errors.Is(err, errPairingChanged):
			fmt.Printf("%s now holds a newer pairing (another --join) — it stays\n", stateDir(st.ProjectID))
			return
		case err != nil:
			die(3, "cannot remove the saved pairing: %v", err)
		}
		fmt.Printf("removed the pairing saved in %s\n", stateDir(st.ProjectID))
		for _, note := range notes {
			fmt.Println(note)
		}
		return
	}

	if *autostart != "" && *joinURL == "" {
		notes, err := saveAutostart(st, *autostart == "on", setAutostart)
		if err != nil {
			die(2, "cannot save the autostart preference: %v", err)
		}
		for _, note := range notes {
			fmt.Println(note)
		}
		return
	}

	if startedByAutostart && !serviceMayStart(st) {
		fmt.Println("autostart is off for this pairing — this copy was started by the autostart entry and stops here")
		os.Exit(0)
	}
	notes, hint, err := startPrepared(st)
	switch {
	case errors.Is(err, errPairingChanged):
		die(2, "the pairing saved in %s changed while this copy was starting (another --join or --leave) — start genkiai-assist again", stateDir(st.ProjectID))
	case err != nil: // run anyway; only the autostart entry was not looked at
		notes, hint = []string{fmt.Sprintf("autostart: not checked (%v)", err)}, ""
	case startedByAutostart && !serviceMayStart(st): // the preference saved now, which may be newer than the one read above
		fmt.Println("autostart is off for this pairing — this copy was started by the autostart entry and stops here")
		os.Exit(0)
	}
	for _, note := range notes {
		fmt.Println(note)
	}
	app := newApp(st, newUI(!*noUI && !*service, *service))
	app.id, app.startHint = identity(), hint
	code := app.run(ctx)
	os.Exit(exitCode(code))
}

// usedLinkFallback: the pairing link was used up (or expired) — re-running the install command. When this machine is
// already paired with that Studio, connect with the saved pairing instead of giving up.
func usedLinkFallback(base, project string) *HostState {
	states, err := loadStates()
	if err != nil {
		states = nil
	}
	st, same := joinFallback(states, base, project)
	switch {
	case st != nil:
		fmt.Printf("This link was already used. This machine is already paired with %s; connecting with the saved pairing.\n", st.ProjectName)
		return st
	case len(same) > 1:
		die(2, "this link was already used. This machine is paired with several projects on %s — choose one with --project <id>: %s", base, pairingList(same))
	}
	die(3, "this pairing link is not valid any more (links work once and expire after 60 minutes) — ask someone in the project for a new one")
	return nil
}

// leaveNote says whether the slot of a pairing that could not be kept was given back.
func leaveNote(err error) string {
	if err != nil {
		return fmt.Sprintf(" — the project did not confirm releasing its slot (%v)", err)
	}
	return " — its slot in the project was released"
}

func pairingList(states []HostState) string {
	ids := make([]string, 0, len(states))
	for _, s := range states {
		ids = append(ids, fmt.Sprintf("%s (%s)", s.ProjectID, s.ProjectName))
	}
	return strings.Join(ids, ", ")
}

// startedByAutostart is --service: the autostart entry started this copy.
var startedByAutostart bool

// exitCode is the code this copy leaves with: a copy the autostart entry started follows that entry's restart rule
// (serviceExit).
func exitCode(code int) int {
	if startedByAutostart {
		return serviceExit(code)
	}
	return code
}

func die(code int, format string, args ...any) {
	fmt.Fprintf(os.Stderr, "genkiai-assist: "+format+"\n", args...)
	os.Exit(exitCode(code))
}

// parseJoinURL accepts `https://<studio host>/remote-assist/join/<code>` and returns (base, code).
func parseJoinURL(raw string) (string, string, error) {
	raw = strings.TrimSpace(raw)
	const marker = "/remote-assist/join/"
	i := strings.Index(raw, marker)
	if !strings.HasPrefix(raw, "https://") && !strings.HasPrefix(raw, "http://") || i < 0 {
		return "", "", fmt.Errorf("the pairing url must look like https://<host>/remote-assist/join/<code>")
	}
	code := strings.Trim(raw[i+len(marker):], "/ ")
	if j := strings.IndexAny(code, "?#"); j >= 0 {
		code = code[:j]
	}
	if code == "" {
		return "", "", fmt.Errorf("the pairing url has no code at the end")
	}
	return raw[:i], code, nil
}
