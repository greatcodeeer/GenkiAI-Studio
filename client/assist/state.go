package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/user"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"time"
)

// HostState is the saved pairing: `<UserConfigDir>/genkiai-assist/<projectId>/host.json` (0600).
type HostState struct {
	Base        string    `json:"base"` // the Studio base URL from the pairing link (https://<space>.rsi.am, or a self-hosted node's address)
	ProjectID   string    `json:"projectId"`
	ProjectName string    `json:"projectName"`
	HostID      string    `json:"hostId"`
	Label       string    `json:"label,omitempty"` // the name people in the project use for this machine; Studio pushes changes
	Token       string    `json:"token"`
	EnrolledAt  time.Time `json:"enrolledAt"`
	Autostart   *bool     `json:"autostart,omitempty"` // start again after a reboot (absent = on); `--autostart on|off` sets it
}

// labelNote is ` ("label")` for the one-line listings, or "" when the owner gave no label.
func labelNote(label string) string {
	if label == "" {
		return ""
	}
	return fmt.Sprintf(" (%q)", label)
}

// HostMeta is what we tell Studio about this machine (hello + enroll).
type HostMeta struct {
	Hostname string `json:"hostname"`
	OS       string `json:"os"`
	Arch     string `json:"arch"`
	User     string `json:"user"`
}

func hostMeta() HostMeta {
	name, _ := os.Hostname()
	u := ""
	if cu, err := user.Current(); err == nil {
		u = cu.Username
	}
	if u == "" {
		u = os.Getenv("USER")
	}
	if u == "" {
		u = os.Getenv("USERNAME")
	}
	return HostMeta{Hostname: name, OS: runtime.GOOS, Arch: runtime.GOARCH, User: u}
}

func configRoot() (string, error) {
	if v := os.Getenv("GENKIAI_ASSIST_HOME"); v != "" { // tests / several copies on one machine
		return v, nil
	}
	dir, err := os.UserConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "genkiai-assist"), nil
}

func stateDir(projectID string) string {
	root, err := configRoot()
	if err != nil {
		return filepath.Join("?", projectID)
	}
	return filepath.Join(root, safeSegment(projectID))
}

// safeSegment keeps a project id usable as one directory name.
func safeSegment(s string) string {
	var b strings.Builder
	for _, r := range s {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9', r == '-', r == '_', r == '.':
			b.WriteRune(r)
		default:
			b.WriteRune('_')
		}
	}
	if b.Len() == 0 {
		return "_"
	}
	return b.String()
}

func saveState(st *HostState) error {
	dir := stateDir(st.ProjectID)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return err
	}
	tmp := filepath.Join(dir, "host.json.tmp")
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, filepath.Join(dir, "host.json"))
}

// saveLiveState is how the running program writes its pairing (a rename, a new project name). `--autostart on|off` is
// another process that may have changed the preference on disk since this one started, so the saved preference wins
// over the copy in memory — otherwise a rename writes the old one back and the next start reinstalls autostart. A
// pairing a newer --join saved in its place, or one that was removed, is left alone (errPairingChanged).
func saveLiveState(st *HostState) error {
	return withPairing(st, func(disk *HostState) error {
		st.Autostart = disk.Autostart
		return saveState(st)
	})
}

// saveAutostart saves `--autostart on|off` with the pairing and, unless apply is nil, applies it (the autostart entry)
// under the same lock, so a --leave at the same time cannot leave an entry for a removed pairing.
func saveAutostart(st *HostState, on bool, apply func(*HostState, bool) []string) (notes []string, err error) {
	err = withPairing(st, func(*HostState) error {
		st.Autostart = &on
		if err := saveState(st); err != nil {
			return err
		}
		if apply != nil {
			notes = apply(st, on)
		}
		return nil
	})
	return notes, err
}

// prepareStartOf installs or removes the pairing's autostart entry at start (autostart_<os>.go); tests replace it so
// they never touch the machine.
var prepareStartOf = prepareStart

// startPrepared reconciles the autostart entry at start under the directory's lock, with the preference saved now: a
// `--autostart off` another process saved after this one read the pairing is applied, not undone by the copy read
// earlier. When the saved pairing is not this one any more (a newer --join, a --leave) it changes nothing and answers
// errPairingChanged.
func startPrepared(st *HostState) (notes []string, hint string, err error) {
	err = withPairing(st, func(disk *HostState) error {
		st.Autostart = disk.Autostart
		notes, hint = prepareStartOf(st)
		return nil
	})
	return notes, hint, err
}

// forgetPairing removes the saved pairing st (host.json, the live helper's script copy) and its autostart entry, under
// the directory's lock and only while the saved one is still st: a newer --join's pairing in the same directory stays,
// with its autostart (errPairingChanged). join.lock stays too (see joinLockName), and with it the directory.
func forgetPairing(st *HostState) (notes []string, err error) {
	dir := stateDir(st.ProjectID)
	err = withPairing(st, func(*HostState) error {
		if err := os.Remove(filepath.Join(dir, "host.json")); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		_ = os.RemoveAll(filepath.Join(dir, "live"))
		notes = onPairingGone(st.ProjectID)
		return nil
	})
	return notes, err
}

// errPairingChanged: the pairing saved in the directory is not the one this copy holds any more — a newer --join
// replaced it, or it was removed.
var errPairingChanged = errors.New("the pairing saved on this machine is not this one any more")

// withPairing runs f under the directory's lock while the saved pairing is still st (same host and token), with the
// copy read from disk; otherwise f does not run and the answer is errPairingChanged. f must not take the lock again.
func withPairing(st *HostState, f func(disk *HostState) error) error {
	dir := stateDir(st.ProjectID)
	unlock, err := lockStateDir(dir)
	if err != nil {
		return err
	}
	defer unlock()
	disk := savedPairing(dir)
	if disk == nil || pairingKey(disk) != pairingKey(st) {
		return errPairingChanged
	}
	return f(disk)
}

func loadStates() ([]HostState, error) {
	root, err := configRoot()
	if err != nil {
		return nil, err
	}
	entries, err := os.ReadDir(root)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var out []HostState
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(root, e.Name(), "host.json"))
		if err != nil {
			continue
		}
		var st HostState
		if json.Unmarshal(raw, &st) != nil || st.Token == "" || st.Base == "" || st.ProjectID == "" {
			continue
		}
		out = append(out, st)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].EnrolledAt.After(out[j].EnrolledAt) })
	return out, nil
}

func pickState(states []HostState, projectID string) *HostState {
	if projectID != "" {
		for i := range states {
			if states[i].ProjectID == projectID {
				return &states[i]
			}
		}
		return nil
	}
	if len(states) == 1 {
		return &states[0]
	}
	return nil
}

// joinFallback: a used-up --join link from a Studio this machine is already paired with falls back to that saved
// pairing (re-running the install command must not strand a working pairing). One pairing with that base ⇒ it; several
// ⇒ the one --project names, else nil and the candidates to choose from.
func joinFallback(states []HostState, base, projectID string) (*HostState, []HostState) {
	var same []HostState
	for _, s := range states {
		if sameStudio(s.Base, base) {
			same = append(same, s)
		}
	}
	if projectID != "" {
		for i := range same {
			if same[i].ProjectID == projectID {
				return &same[i], same
			}
		}
		return nil, same
	}
	if len(same) == 1 {
		return &same[0], same
	}
	return nil, same
}

func sameStudio(a, b string) bool {
	return strings.EqualFold(strings.TrimRight(a, "/"), strings.TrimRight(b, "/"))
}

// savedPairing is the usable pairing saved in dir (host.json with a project, Studio and token), or nil.
func savedPairing(dir string) *HostState {
	raw, err := os.ReadFile(filepath.Join(dir, "host.json"))
	if err != nil {
		return nil
	}
	var st HostState
	if json.Unmarshal(raw, &st) != nil || st.ProjectID == "" || st.Base == "" || st.Token == "" {
		return nil
	}
	return &st
}

// pairingKey tells two saved pairings apart: the host and token Studio issued ("" for none).
func pairingKey(st *HostState) string {
	if st == nil {
		return ""
	}
	return st.HostID + "\x00" + st.Token
}

// pairingKeys notes the pairing saved in each directory when --join starts, so that saveJoined can tell one another
// --join saved there while this one was enrolling.
func pairingKeys() map[string]string {
	keys := map[string]string{}
	root, err := configRoot()
	if err != nil {
		return keys
	}
	entries, _ := os.ReadDir(root)
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		if p := savedPairing(filepath.Join(root, e.Name())); p != nil {
			keys[e.Name()] = pairingKey(p)
		}
	}
	return keys
}

// joinConflict is why a new pairing may not be saved where it would go.
type joinConflict struct {
	old   *HostState // the pairing saved there
	raced bool       // the same project on the same Studio, saved by another --join while this one was enrolling
}

// joinConflictOf: the directory is the project id made safe for a file name, so an iPhone room `staff:<id>` and an old
// project named `staff_<id>` share it — and so does the same id on another Studio (AUDIT.md, review #2 of 「连接你的
// iPhone」). A pairing there for another project or Studio is in the way. The same project on the same Studio is a
// re-join and may be replaced, but only the pairing that was there when this --join started (`before`, from
// pairingKeys): one another --join saved meanwhile stays.
func joinConflictOf(st *HostState, before map[string]string) *joinConflict {
	dir := stateDir(st.ProjectID)
	cur := savedPairing(dir)
	switch {
	case cur == nil:
		return nil
	case cur.ProjectID != st.ProjectID || !sameStudio(cur.Base, st.Base):
		return &joinConflict{old: cur}
	case pairingKey(cur) != before[filepath.Base(dir)]:
		return &joinConflict{old: cur, raced: true}
	}
	return nil
}

// saveJoined saves a new pairing unless joinConflictOf finds one in the way. The check and the save hold the
// directory's lock, so of two --join runs at once the second sees what the first saved.
func saveJoined(st *HostState, before map[string]string) (*joinConflict, error) {
	unlock, err := lockStateDir(stateDir(st.ProjectID))
	if err != nil {
		return nil, err
	}
	defer unlock()
	if c := joinConflictOf(st, before); c != nil {
		return c, nil
	}
	return nil, saveState(st)
}

// joinLockName is the lock file of a state directory: every write and removal of the pairing holds it. It is never
// removed: a process waiting for it holds the file open, and once it is unlinked a new file at the same path would let
// a third process lock at the same time. The OS drops a lock when its holder dies, so nothing goes stale.
const joinLockName = "join.lock"

// stateLockWait is how long a pairing write or removal waits for another genkiai-assist that holds the lock (a read
// and a write, or a removal with its autostart entry).
var stateLockWait = 15 * time.Second

func lockStateDir(dir string) (unlock func(), err error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	path := filepath.Join(dir, joinLockName)
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	deadline := time.Now().Add(stateLockWait)
	for {
		ok, err := tryLockFile(f)
		switch {
		case err != nil:
			f.Close()
			return nil, fmt.Errorf("cannot lock %s: %w", path, err)
		case ok:
			return func() { unlockFile(f); f.Close() }, nil
		case time.Now().After(deadline):
			f.Close()
			return nil, fmt.Errorf("another genkiai-assist kept %s locked for %s", path, stateLockWait)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// joinRefusal is what --join says when the new pairing may not be saved (released: the new slot was given back to the
// project, else why not).
func joinRefusal(st *HostState, c *joinConflict, released error) string {
	note := "the new pairing was not saved and its slot in the project was released"
	if released != nil {
		note = fmt.Sprintf("the new pairing was not saved; the project did not confirm releasing its slot (%v) — the owner can revoke host %s there", released, st.HostID)
	}
	old := c.old
	if c.raced {
		return fmt.Sprintf("another genkiai-assist --join paired this machine with project %q (%s) on %s in %s while this one was pairing — %s.\n"+
			"That pairing stays; connect with it: genkiai-assist --project %s",
			old.ProjectName, old.ProjectID, old.Base, stateDir(st.ProjectID), note, old.ProjectID)
	}
	return fmt.Sprintf("%s already holds the pairing with project %q (%s) on %s; the pairing with %q (%s) on %s would overwrite it — %s.\n"+
		"To pair this machine with %q, first remove the old pairing (genkiai-assist --project %s --leave), then pair with a new link: this one is used up",
		stateDir(st.ProjectID), old.ProjectName, old.ProjectID, old.Base, st.ProjectName, st.ProjectID, st.Base, note, st.ProjectName, old.ProjectID)
}

func (s *HostState) String() string {
	return fmt.Sprintf("%s (%s) @ %s", s.ProjectName, s.ProjectID, s.Base)
}
