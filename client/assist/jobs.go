package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

// Jobs (plan §2.2): each job is a subprocess in its own process group (Windows: a job object with a process and memory
// limit that also ends the tree when this program goes, proc_windows.go); stdout / stderr go to local files; a pump
// posts new bytes to Studio every 500 ms and resumes from Studio's confirmed offset after any gap. Jobs run one at a
// time in the order they arrived; screenshots run at once. Order of the terminal frames: output drained → artifacts
// uploaded → `exit` (Studio's final state, readers stop here) → `done` (nothing more will arrive).

type JobSpec struct {
	ID        string            `json:"id"`
	Shell     string            `json:"shell"`
	Script    string            `json:"script"`
	Cwd       string            `json:"cwd"`
	Env       map[string]string `json:"env"`
	TimeoutMs int64             `json:"timeoutMs"`
	Files     []string          `json:"files"`
	Artifacts []string          `json:"artifacts"`
}

type ShotSpec struct {
	ID     string `json:"id"`
	Screen int    `json:"screen"`
	Format string `json:"format"`
}

type Job struct {
	ID   string
	Kind string // run | shot
	spec *JobSpec
	shot *ShotSpec

	mu        sync.Mutex
	State     string // queued | running | uploading | done | failed | killed | timeout | cancelled
	Exit      *int
	Signal    string
	Err       string
	LastLine  string
	CreatedAt time.Time
	StartedAt time.Time
	EndedAt   time.Time
	Artifacts []string

	dir      string
	workdir  string
	tree     *procTree          // the started processes, for endProcess (cmd.ProcessState stays Wait's to write)
	killer   string             // "term" | "kill" | "timeout" | "guard" once we start ending the process ourselves
	guardWhy string             // why the guard stopped it (killer "guard"): the exit frame's error
	cancel   bool               // stopped before its process existed: it must never start
	abort    context.CancelFunc // cancels the job's preparation (downloads) once runJob has picked it up
}

func (j *Job) snapshot() (state string, exit *int, started, ended time.Time, last string) {
	j.mu.Lock()
	defer j.mu.Unlock()
	return j.State, j.Exit, j.StartedAt, j.EndedAt, j.LastLine
}

func (j *Job) setState(s string) {
	j.mu.Lock()
	j.State = s
	j.mu.Unlock()
}

func (j *Job) cancelled() bool {
	j.mu.Lock()
	defer j.mu.Unlock()
	return j.cancel
}

// exitInfo repeats what the job's `exit` frame carried (caller holds j.mu; terminal states only).
func (j *Job) exitInfo() map[string]any {
	e := map[string]any{"code": j.Exit, "signal": nilIfEmpty(j.Signal), "at": j.EndedAt.UnixMilli()}
	if j.Err != "" {
		e["error"] = clipBytes(j.Err, helloErrBytes)
	}
	return e
}

var finished = map[string]bool{"done": true, "failed": true, "killed": true, "timeout": true, "cancelled": true}

// hello stays far below the 256 KiB frame limit: newest 200 jobs, each error clipped.
const (
	helloJobsMax  = 200
	helloErrBytes = 500
)

type Runner struct {
	app   *App
	mu    sync.Mutex
	jobs  map[string]*Job
	order []string
	queue chan *Job
	root  string
}

func newRunner(app *App) *Runner {
	root := filepath.Join(os.TempDir(), "genkiai-assist", safeSegment(app.st.HostID))
	_ = os.MkdirAll(root, 0o700)
	return &Runner{app: app, jobs: map[string]*Job{}, queue: make(chan *Job, 256), root: root}
}

func (r *Runner) loop(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case job := <-r.queue:
			job.mu.Lock()
			skip := job.cancel
			job.mu.Unlock()
			if skip {
				continue
			}
			r.runJob(ctx, job)
		}
	}
}

func (r *Runner) enqueue(spec *JobSpec) {
	r.mu.Lock()
	if _, dup := r.jobs[spec.ID]; dup {
		r.mu.Unlock()
		return
	}
	job := &Job{ID: spec.ID, Kind: "run", spec: spec, State: "queued", CreatedAt: time.Now(), dir: filepath.Join(r.root, safeSegment(spec.ID))}
	r.jobs[spec.ID] = job
	r.order = append(r.order, spec.ID)
	r.mu.Unlock()
	r.app.ui.detail("job %s queued: %s", shortID(spec.ID), firstLine(spec.Script))
	select {
	case r.queue <- job:
	default:
		r.finish(job, "failed", nil, "", "local queue is full")
	}
}

func (r *Runner) shot(spec *ShotSpec) {
	r.mu.Lock()
	if _, dup := r.jobs[spec.ID]; dup {
		r.mu.Unlock()
		return
	}
	job := &Job{ID: spec.ID, Kind: "shot", shot: spec, State: "running", CreatedAt: time.Now(), StartedAt: time.Now(), dir: filepath.Join(r.root, safeSegment(spec.ID))}
	r.jobs[spec.ID] = job
	r.order = append(r.order, spec.ID)
	r.mu.Unlock()
	go r.runShot(job)
}

func (r *Runner) get(id string) *Job {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.jobs[id]
}

// helloJobs lists every job this program still remembers, newest last (Studio marks anything it sent that is missing
// here as lost). A finished job carries its `exit`, so one that ended while we were offline is settled from hello
// alone, whatever happens to the queued exit frame; `uploading` is still `running` and has no exit yet.
func (r *Runner) helloJobs() []map[string]any {
	r.mu.Lock()
	defer r.mu.Unlock()
	ids := r.order
	if len(ids) > helloJobsMax {
		ids = ids[len(ids)-helloJobsMax:]
	}
	out := make([]map[string]any, 0, len(ids))
	for _, id := range ids {
		j := r.jobs[id]
		j.mu.Lock()
		entry := map[string]any{"id": j.ID, "state": wireState(j.State)}
		if finished[j.State] {
			entry["exit"] = j.exitInfo()
		}
		j.mu.Unlock()
		out = append(out, entry)
	}
	return out
}

// statusJobs is the heartbeat payload: open jobs only.
func (r *Runner) statusJobs() []map[string]any {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := []map[string]any{}
	for _, id := range r.order {
		j := r.jobs[id]
		j.mu.Lock()
		if !finished[j.State] {
			out = append(out, map[string]any{"id": j.ID, "state": wireState(j.State)})
		}
		j.mu.Unlock()
	}
	return out
}

func wireState(s string) string {
	switch s {
	case "queued":
		return "queued"
	case "running", "uploading":
		return "running"
	}
	return s
}

// table is the UI's view: newest first, at most n.
func (r *Runner) table(n int) []*Job {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := make([]*Job, 0, len(r.order))
	for i := len(r.order) - 1; i >= 0 && len(out) < n; i-- {
		out = append(out, r.jobs[r.order[i]])
	}
	return out
}

func (r *Runner) signal(id, kind string) {
	job := r.get(id)
	if job == nil {
		return
	}
	if kind != "kill" {
		kind = "term"
	}
	// runJob flips queued → running under job.mu together with cmd.Start, so `queued` here means no process exists and,
	// with cancel set, none ever will
	job.mu.Lock()
	state := job.State
	tree := job.tree
	abort := job.abort
	if state == "queued" {
		job.cancel = true
	}
	if (state == "running") && job.killer == "" {
		job.killer = kind
	}
	job.mu.Unlock()
	switch {
	case state == "queued":
		// report first, then abort the preparation: runJob's own "killed" is then a no-op, never a "failed"
		r.finish(job, "killed", nil, sigName(kind), "cancelled before it started")
		if abort != nil {
			abort()
		}
	case state == "running" && tree != nil:
		r.app.ui.detail("job %s: %s requested", shortID(id), kind)
		go endProcess(tree, kind)
	}
}

// stopAll terminates running jobs (program exit / revoke): term, 5 s grace, kill. It picks jobs by their process tree,
// not their state: after `signal term` the shell may already have exited (the job is uploading or finished) while a
// child that ignores SIGTERM waits for the SIGKILL at the end of the grace; the program must not exit before that.
func (r *Runner) stopAll(why string) {
	r.mu.Lock()
	var running []*Job
	var aborts []context.CancelFunc
	for _, j := range r.jobs {
		j.mu.Lock()
		if j.tree.open() {
			if j.State == "running" && j.killer == "" {
				j.killer = "term"
			}
			running = append(running, j)
		} else if j.State == "queued" {
			j.cancel = true
			if j.abort != nil {
				aborts = append(aborts, j.abort)
			}
		}
		j.mu.Unlock()
	}
	r.mu.Unlock()
	for _, abort := range aborts {
		abort()
	}
	if len(running) == 0 {
		return
	}
	r.app.ui.log("stopping %d running job(s): %s", len(running), why)
	var wg sync.WaitGroup
	for _, j := range running {
		wg.Add(1)
		go func(j *Job) {
			defer wg.Done()
			endProcess(j.tree, "term")
		}(j)
	}
	wg.Wait()
	deadline := time.Now().Add(6 * time.Second)
	for time.Now().Before(deadline) {
		left := 0
		for _, j := range running {
			if s, _, _, _, _ := j.snapshot(); s == "running" || s == "uploading" {
				left++
			}
		}
		if left == 0 {
			return
		}
		time.Sleep(200 * time.Millisecond)
	}
}

// ─── running one job ───────────────────────────────────────────────────

func (r *Runner) runJob(ctx context.Context, job *Job) {
	spec := job.spec
	// the job's own context: a stop while it is still queued cuts its downloads short
	jctx, abort := context.WithCancel(ctx)
	defer abort()
	job.mu.Lock()
	job.abort = abort
	job.mu.Unlock()
	// fail ends the preparation; a stop that came first wins, so "failed" never overwrites "killed"
	fail := func(why string) {
		if job.cancelled() || jctx.Err() != nil {
			r.dropUnstarted(job)
			return
		}
		r.finish(job, "failed", nil, "", why)
	}
	if job.cancelled() {
		r.dropUnstarted(job)
		return
	}
	if err := os.MkdirAll(job.dir, 0o700); err != nil {
		fail("cannot create the job directory: " + err.Error())
		return
	}
	job.workdir = job.dir
	if spec.Cwd != "" {
		job.workdir = spec.Cwd
		if err := os.MkdirAll(job.workdir, 0o755); err != nil {
			fail("cwd: " + err.Error())
			return
		}
	}
	// 1. input files
	for _, name := range spec.Files {
		if !remoteNameRe.MatchString(name) {
			fail("bad file name " + name)
			return
		}
		if err := r.download(jctx, job.ID, name, filepath.Join(job.workdir, name)); err != nil {
			fail("download " + name + ": " + err.Error())
			return
		}
	}
	// 2. script + command line
	cmd, err := buildCommand(spec, job.dir)
	if err != nil {
		fail(err.Error())
		return
	}
	cmd.Dir = job.workdir
	env := os.Environ()
	keys := make([]string, 0, len(spec.Env))
	for k := range spec.Env {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		env = append(env, k+"="+spec.Env[k])
	}
	env = append(env, "GENKIAI_JOB_ID="+job.ID)
	env = append(env, pairingEnv(r.app.st)...)
	cmd.Env = env
	outPath := filepath.Join(job.dir, "out.log")
	errPath := filepath.Join(job.dir, "err.log")
	outF, err := os.OpenFile(outPath, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		fail(err.Error())
		return
	}
	errF, err := os.OpenFile(errPath, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		outF.Close()
		fail(err.Error())
		return
	}
	cmd.Stdout = outF
	cmd.Stderr = errF
	cmd.Stdin = nil
	detach(cmd)
	exited := make(chan struct{}) // closed once Wait has returned: the pumps stop on it
	// 3. start — the last cancel check, Start and queued → running happen under one hold of job.mu, so a stop either
	//    lands before (nothing runs) or finds a running process it can signal
	job.mu.Lock()
	if job.cancel {
		job.mu.Unlock()
		outF.Close()
		errF.Close()
		r.dropUnstarted(job)
		return
	}
	if err := cmd.Start(); err != nil {
		job.mu.Unlock()
		outF.Close()
		errF.Close()
		fail("cannot start " + spec.Shell + ": " + err.Error())
		return
	}
	tree, treeErr := newProcTree(cmd)
	job.tree = tree
	r.app.guard.add(job, watchOf(tree))
	job.State = "running"
	job.StartedAt = time.Now()
	job.mu.Unlock()
	r.app.send(map[string]any{"t": "start", "jobId": job.ID, "at": time.Now().UnixMilli()}, true)
	r.app.ui.detail("job %s started (pid %d)", shortID(job.ID), cmd.Process.Pid)
	if treeErr != nil {
		r.app.ui.log("job %s: %v", shortID(job.ID), treeErr)
	}

	// 4. pumps + timeout
	var pumps sync.WaitGroup
	for _, p := range []struct{ fd, path string }{{"out", outPath}, {"err", errPath}} {
		pumps.Add(1)
		go func(fd, path string) {
			defer pumps.Done()
			r.pump(ctx, job, fd, path, exited)
		}(p.fd, p.path)
	}
	timeout := time.Duration(spec.TimeoutMs) * time.Millisecond
	if timeout <= 0 {
		timeout = 10 * time.Minute
	}
	timer := time.AfterFunc(timeout, func() {
		job.mu.Lock()
		if job.killer == "" {
			job.killer = "timeout"
		}
		job.mu.Unlock()
		r.app.ui.detail("job %s: timeout after %s — killing", shortID(job.ID), timeout)
		endProcess(tree, "kill")
	})
	waitErr := cmd.Wait()
	timer.Stop()
	left := leftovers(tree) // what the shell left running (the handles are still open here)
	tree.release()          // a stop already under way still finishes on the rest of the tree
	r.app.guard.ended(job.ID)
	outF.Close()
	errF.Close()
	close(exited)
	endedAt := time.Now()
	// 5. drain output (bounded) before the terminal frame, so a reader that stops at `exit` has everything
	drained := make(chan struct{})
	go func() {
		pumps.Wait()
		close(drained)
	}()
	select {
	case <-drained:
	case <-time.After(2 * time.Minute):
		r.app.ui.detail("job %s: output upload still behind after 2 min — reporting the exit now", shortID(job.ID))
	}
	// 6. exit frame
	job.mu.Lock()
	killer := job.killer
	job.mu.Unlock()
	code, errText := exitOf(waitErr)
	var state, signal string
	var codePtr *int
	switch {
	case killer == "timeout":
		state, signal = "timeout", "timeout"
	case killer != "":
		state, signal = "killed", sigName(killer)
	case errText != "" && code < 0:
		state = "failed"
	case code == 0:
		state, codePtr = "done", &code
	default:
		state, codePtr = "failed", &code
	}
	if signal != "" {
		codePtr = nil
		errText = ""
	}
	if killer == "guard" {
		job.mu.Lock()
		errText = job.guardWhy
		job.mu.Unlock()
	}
	job.mu.Lock()
	job.State = "uploading"
	job.Exit = codePtr
	job.Signal = signal
	job.Err = errText
	job.EndedAt = endedAt
	job.mu.Unlock()
	// 7. artifacts BEFORE the exit frame: Studio treats `exit` as the final state and readers (CLI / web) stop waiting
	//    there, so everything they may fetch must already be in place. `exit.at` still carries the real end time.
	names := r.uploadArtifacts(ctx, job)
	frame := map[string]any{"t": "exit", "jobId": job.ID, "code": codePtr, "signal": nilIfEmpty(signal), "at": endedAt.UnixMilli()}
	if errText != "" {
		frame["error"] = errText
	}
	job.mu.Lock()
	job.Artifacts = names
	job.State = state
	job.mu.Unlock()
	r.app.send(frame, true)
	r.app.send(map[string]any{"t": "done", "jobId": job.ID, "artifacts": names}, true)
	// the table shows how a job ended; the screen gets a line only for processes the job left behind (they run on)
	end := r.app.ui.detail
	if left != "" {
		end = r.app.ui.log
	}
	end("job %s %s%s%s in %s%s", shortID(job.ID), state, exitSuffix(codePtr), artifactSuffix(names), endedAt.Sub(job.StartedAt).Round(time.Second), left)
	if job.workdir == job.dir {
		_ = os.RemoveAll(job.dir)
	} else {
		_ = os.RemoveAll(job.dir) // scripts + logs; user-chosen cwd is left alone
	}
}

// finish ends a job that never ran (or ran and failed locally): one exit frame, one done frame.
func (r *Runner) finish(job *Job, state string, code *int, signal, errText string) {
	job.mu.Lock()
	if finished[job.State] {
		job.mu.Unlock()
		return
	}
	now := time.Now()
	job.State = state
	job.Exit = code
	job.Signal = signal
	job.Err = errText
	if job.StartedAt.IsZero() {
		job.StartedAt = now
	}
	job.EndedAt = now // hello repeats this as exit.at
	job.mu.Unlock()
	frame := map[string]any{"t": "exit", "jobId": job.ID, "code": code, "signal": nilIfEmpty(signal), "at": now.UnixMilli()}
	if errText != "" {
		frame["error"] = errText
	}
	r.app.send(frame, true)
	r.app.send(map[string]any{"t": "done", "jobId": job.ID, "artifacts": []string{}}, true)
	r.app.ui.log("job %s %s%s", shortID(job.ID), state, errSuffix(errText))
}

// download fetches one input file; a transient failure is tried again on the outage schedule (each try starts the
// file over), anything else or a stop (ctx) ends it.
func (r *Runner) download(ctx context.Context, jobID, name, dst string) error {
	var down outage
	for {
		err := r.app.api.GetFile(ctx, jobID, name, dst)
		if err == nil || !retryable(err) || ctx.Err() != nil {
			return err
		}
		wait := down.next()
		r.app.ui.detail("job %s: download %s: %v — retrying in %s", shortID(jobID), name, err, wait)
		if !retrySleep(ctx, wait) {
			return ctx.Err()
		}
	}
}

// dropUnstarted ends a job stopped before its process existed (a no-op report when the stop already sent one);
// a user-chosen cwd and the inputs downloaded into it are left alone.
func (r *Runner) dropUnstarted(job *Job) {
	r.finish(job, "killed", nil, "", "cancelled before it started")
	_ = os.RemoveAll(job.dir)
}

// pump posts new bytes of one stream until the process has exited and everything is confirmed.
func (r *Runner) pump(ctx context.Context, job *Job, fd, path string, exited <-chan struct{}) {
	f, err := os.Open(path)
	if err != nil {
		return
	}
	defer f.Close()
	var cursor int64
	var carry []byte // the unfinished line at the end of the previous chunk (display only)
	buf := make([]byte, r.app.limits.OutChunkBytes)
	var down outage
	for {
		n, rerr := f.ReadAt(buf, cursor)
		if n > 0 {
			seen, capped, perr := r.app.api.PostOut(ctx, job.ID, fd, cursor, buf[:n])
			if perr != nil {
				if !retryable(perr) || ctx.Err() != nil { // gone (401 / 404) or an answer that will not change
					return
				}
				if !retrySleep(ctx, down.next()) {
					return
				}
				continue
			}
			down.reset()
			joined := append(carry, buf[:n]...)
			if line := lastLine(joined); line != "" {
				job.mu.Lock()
				job.LastLine = line
				job.mu.Unlock()
			}
			carry = tailAfterNewline(joined)
			if fd == "out" {
				cursor = seen.Out
			} else {
				cursor = seen.Err
			}
			if capped {
				return
			}
			if n == len(buf) {
				continue // more waiting; no sleep
			}
		}
		if n == 0 || rerr == io.EOF {
			select {
			case <-exited:
				// one last look: the process may have written between our read and its exit
				if st, serr := f.Stat(); serr == nil && st.Size() > cursor {
					continue
				}
				return
			case <-ctx.Done():
				return
			case <-time.After(500 * time.Millisecond):
			}
		}
	}
}

// uploadArtifacts matches the job's globs under the workdir and uploads each regular file in parts.
func (r *Runner) uploadArtifacts(ctx context.Context, job *Job) []string {
	spec := job.spec
	limits := r.app.limits
	var names []string
	seen := map[string]bool{}
	for _, pattern := range spec.Artifacts {
		matches, _ := filepath.Glob(filepath.Join(job.workdir, filepath.FromSlash(pattern)))
		sort.Strings(matches)
		for _, m := range matches {
			st, err := os.Stat(m)
			if err != nil || !st.Mode().IsRegular() {
				continue
			}
			name := artifactName(filepath.Base(m))
			if seen[name] || len(names) >= 32 {
				continue
			}
			if st.Size() > limits.ArtifactBytes {
				r.app.ui.log("job %s: artifact %s skipped (%d bytes > %d limit)", shortID(job.ID), name, st.Size(), limits.ArtifactBytes)
				continue
			}
			if err := uploadParts(ctx, m, st.Size(), limits.ArtifactPartBytes, func(part, of int, body []byte) (*PartResult, error) {
				return r.app.api.PutArtifact(ctx, job.ID, name, part, of, body)
			}); err != nil {
				r.app.ui.log("job %s: artifact %s failed: %v", shortID(job.ID), name, err)
				continue
			}
			seen[name] = true
			names = append(names, name)
		}
	}
	if names == nil {
		names = []string{}
	}
	return names
}

// uploadParts sends a file in `partBytes` pieces, strictly in order, following Studio's `expected` after a 409. A
// transient failure is tried again on the outage schedule for as long as it takes; any other 4xx ends it at once.
func uploadParts(ctx context.Context, path string, size int64, partBytes int, put func(part, of int, body []byte) (*PartResult, error)) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	of := int((size + int64(partBytes) - 1) / int64(partBytes))
	if of == 0 {
		of = 1 // empty file: one empty part
	}
	part := 1
	resyncs := 0
	var down outage
	for part <= of {
		off := int64(part-1) * int64(partBytes)
		n := int64(partBytes)
		if off+n > size {
			n = size - off
		}
		body := make([]byte, n)
		if n > 0 {
			if _, err := f.ReadAt(body, off); err != nil && err != io.EOF {
				return err
			}
		}
		res, err := put(part, of, body)
		if err != nil {
			var he *HTTPError
			if errors.As(err, &he) && he.Status == 409 && he.Code == "out_of_order" && he.Expected >= 1 && he.Expected <= of {
				down.reset() // Studio answered: the link is fine
				part = he.Expected
				resyncs++
				if resyncs > of+3 {
					return err
				}
				continue
			}
			if !retryable(err) || ctx.Err() != nil {
				return err
			}
			if !retrySleep(ctx, down.next()) {
				return ctx.Err()
			}
			continue
		}
		down.reset()
		if res.Done || part == of {
			return nil
		}
		part++
	}
	return nil
}

// ─── shell / process helpers ───────────────────────────────────────────

func buildCommand(spec *JobSpec, dir string) (*exec.Cmd, error) {
	shell := spec.Shell
	if shell == "" {
		if runtime.GOOS == "windows" {
			shell = "powershell"
		} else if _, err := exec.LookPath("bash"); err == nil {
			shell = "bash"
		} else {
			shell = "sh"
		}
	}
	script := spec.Script
	if !strings.HasSuffix(script, "\n") {
		script += "\n"
	}
	switch shell {
	case "powershell":
		path := filepath.Join(dir, "job.ps1")
		// The script as sent, behind a UTF-8 BOM (Windows PowerShell 5.1 reads a file without one in the ANSI code page).
		// Nothing goes in front of it: `param()` must be the first statement, and error lines must match the script.
		// powershellCommand: Windows sets the console to UTF-8 before `powershell -File`; elsewhere pwsh is UTF-8 already.
		if err := os.WriteFile(path, []byte(utf8BOM+crlf(script)), 0o600); err != nil {
			return nil, err
		}
		return powershellCommand(path), nil
	case "cmd":
		path := filepath.Join(dir, "job.cmd")
		if err := os.WriteFile(path, []byte(chcpLine()+crlf(script)), 0o600); err != nil {
			return nil, err
		}
		return cmdCommand(path), nil
	case "bash", "sh":
		path := filepath.Join(dir, "job.sh")
		if err := os.WriteFile(path, []byte(script), 0o700); err != nil {
			return nil, err
		}
		return exec.Command(shell, path), nil
	}
	return nil, fmt.Errorf("unknown shell %q", shell)
}

func crlf(s string) string {
	s = strings.ReplaceAll(s, "\r\n", "\n")
	return strings.ReplaceAll(s, "\n", "\r\n")
}

// utf8BOM marks job.ps1 as UTF-8 for Windows PowerShell 5.1.
const utf8BOM = "\xEF\xBB\xBF"

// exitOf maps cmd.Wait's error to (code, errText); code -1 with text means the process could not be waited on.
func exitOf(err error) (int, string) {
	if err == nil {
		return 0, ""
	}
	var ee *exec.ExitError
	if errors.As(err, &ee) {
		code := ee.ExitCode()
		if code < 0 { // ended by a signal we did not send
			return -1, "ended by signal: " + ee.String()
		}
		return code, ""
	}
	return -1, err.Error()
}

func sigName(kind string) string {
	if kind == "kill" || kind == "guard" {
		return "SIGKILL"
	}
	return "SIGTERM"
}

var remoteNameRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._ -]{0,118}[A-Za-z0-9]$|^[A-Za-z0-9]$`)

// artifactName makes a file name acceptable to Studio (REMOTE_NAME_RE: one segment, safe characters, alnum ends, ≤ 120).
func artifactName(base string) string {
	if remoteNameRe.MatchString(base) {
		return base
	}
	var b strings.Builder
	gap := false
	for _, r := range base {
		if isSafeNameRune(r) {
			b.WriteRune(r)
			gap = false
		} else if !gap {
			b.WriteRune('_')
			gap = true
		}
	}
	s := b.String()
	if len(s) > 118 {
		s = s[:118]
	}
	if s == "" || !isAlnum(s[0]) {
		s = "x" + s
	}
	if !isAlnum(s[len(s)-1]) {
		s += "x"
	}
	return s
}

func isAlnum(c byte) bool {
	return c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9'
}

func isSafeNameRune(r rune) bool {
	return r < 0x80 && (isAlnum(byte(r)) || r == '.' || r == '_' || r == '-' || r == ' ')
}

func lastLine(chunk []byte) string {
	trimmed := bytes.TrimRight(chunk, "\r\n")
	if len(trimmed) == 0 {
		return ""
	}
	i := bytes.LastIndexAny(trimmed, "\r\n")
	return clipBytes(strings.TrimSpace(string(trimmed[i+1:])), 200)
}

// tailAfterNewline keeps what follows the last line break (at most 200 bytes, from a character boundary) so a line
// split across chunks is shown whole.
func tailAfterNewline(b []byte) []byte {
	i := bytes.LastIndexAny(b, "\r\n")
	tail := b[i+1:]
	if len(tail) > 200 {
		tail = tail[len(tail)-200:]
		for len(tail) > 0 && !utf8.RuneStart(tail[0]) { // never start inside a multibyte character
			tail = tail[1:]
		}
	}
	return append([]byte(nil), tail...)
}

func firstLine(script string) string {
	for _, l := range strings.Split(script, "\n") {
		if t := strings.TrimSpace(l); t != "" {
			if len(t) > 80 {
				return clipBytes(t, 80) + "…"
			}
			return t
		}
	}
	return "(empty)"
}

func shortID(id string) string {
	if len(id) > 8 {
		return id[len(id)-6:]
	}
	return id
}

func nilIfEmpty(s string) any {
	if s == "" {
		return nil
	}
	return s
}

func exitSuffix(code *int) string {
	if code == nil {
		return ""
	}
	return fmt.Sprintf(" exit %d", *code)
}

// clipBytes cuts s to at most n bytes without splitting a UTF-8 sequence.
func clipBytes(s string, n int) string {
	if len(s) <= n {
		return s
	}
	for n > 0 && !utf8.RuneStart(s[n]) {
		n--
	}
	return s[:n]
}

func errSuffix(s string) string {
	if s == "" {
		return ""
	}
	return " — " + s
}

func artifactSuffix(names []string) string {
	if len(names) == 0 {
		return ""
	}
	return fmt.Sprintf(", %d artifact(s)", len(names))
}

// pairingEnv is what a job (and the live helper, live.go) learns about this pairing. GENKIAI_ASSIST_BASE: the Studio
// this pairing belongs to. A project id is unique inside one Studio only, so a job that keeps something per project
// on this machine (skills/remote-iphone) needs both.
func pairingEnv(st *HostState) []string {
	return []string{"GENKIAI_PROJECT_ID=" + st.ProjectID, "GENKIAI_ASSIST_BASE=" + studioOrigin(st.Base), "GENKIAI_ASSIST_VERSION=" + version}
}

// studioOrigin is the Studio's address for a job's environment: the pairing base without a user name or password
// (a pairing link may carry them, and a job has no use for them), without query or fragment. A base that does not
// parse gives "".
func studioOrigin(base string) string {
	u, err := url.Parse(strings.TrimSpace(base))
	if err != nil || u.Scheme == "" || u.Host == "" {
		return ""
	}
	u.User, u.RawQuery, u.Fragment = nil, "", ""
	return strings.TrimRight(u.String(), "/")
}
