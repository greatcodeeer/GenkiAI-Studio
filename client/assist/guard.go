package main

import (
	"context"
	"fmt"
	"sync"
	"time"
)

// Guard samples job memory, including processes that remain after the shell exits.
// At 90 % machine memory use, it stops a job after two consecutive memory increases that add up to guardGrowthMin.
// Two samples at the job memory limit also stop the job.
// Under 5 % available memory for three samples, it stops the largest job if that job holds at least 20 %.
// Process counts are diagnostic only. Warnings and stops go to Studio and the console.

const guardMemoryPercent = 90

func jobMemoryLimit(total uint64) uint64 {
	return total / 100 * guardMemoryPercent
}

// guardEvery is how often the guard samples. Tests shorten it.
var guardEvery = 2 * time.Second

// guardGrowthMin is how much the last two increases must add up to before the guard counts a job as growing
// (Ethan 2026-10-21: 64 MB). Smaller rises are noise of ordinary jobs. Platform tests lower it.
var guardGrowthMin uint64 = 64 << 20

// treeUse is what a watched tree holds now.
type treeUse struct {
	procs int
	mem   uint64 // bytes: commit (Windows) or resident (Linux) of all its processes together
}

// watch is one job's processes as the guard samples and stops them, independent of the procTree runJob uses: it stays
// valid after the job's shell has exited, for what the shell left running.
type watch interface {
	sample() (treeUse, bool) // false: cannot tell now (skip this round)
	kill()                   // end every process of the tree
	release()                // drop what the watch holds; the tree is empty
}

// guardLimits holds the per-job memory cap, shared with the Windows job object.
type guardLimits struct {
	memory uint64 // per job; 0 = none known
}

func defaultGuardLimits() guardLimits {
	var l guardLimits
	if total, _, ok := machineMemory(); ok {
		l.memory = jobMemoryLimit(total)
	}
	return l
}

// guardLimitsOf gives the limits the guard works with; guardMachine reads the machine's memory. Tests swap them.
var (
	guardLimitsOf = defaultGuardLimits
	guardMachine  = machineMemory
)

type guarded struct {
	job     *Job
	w       watch
	ended   bool // the job's shell has exited: what is still there was left behind
	memHigh int  // samples in a row at the memory limit
	warned  bool
	stopped bool
	last    treeUse
	sampled bool
	fresh   bool      // the current check read the tree successfully
	growing int       // consecutive increases across successful samples
	rise    [2]uint64 // the last two increases, older first
}

// grows tells if the last two samples both rose and together by at least guardGrowthMin.
func (t *guarded) grows() bool {
	return t.growing >= 2 && t.rise[0]+t.rise[1] >= guardGrowthMin
}

// Guard watches the trees of one Runner.
type Guard struct {
	app      *App
	mu       sync.Mutex
	trees    map[string]*guarded
	lowRuns  int  // machine samples in a row under 5 % free
	memWarn  bool // the machine warning went out and the load has not come down below 85 % since
	lastLoad int  // the machine's memory in use, percent (-1 = unknown)
}

func newGuard(app *App) *Guard {
	return &Guard{app: app, trees: map[string]*guarded{}, lastLoad: -1}
}

// add starts watching a job's processes (right after they start).
func (g *Guard) add(job *Job, w watch) {
	if w == nil {
		return
	}
	g.mu.Lock()
	g.trees[job.ID] = &guarded{job: job, w: w}
	g.mu.Unlock()
}

// ended marks the job's shell as exited; the guard keeps watching what it left behind until it is gone.
func (g *Guard) ended(jobID string) {
	g.mu.Lock()
	if t := g.trees[jobID]; t != nil {
		t.ended = true
	}
	g.mu.Unlock()
}

// memLoad is the machine's memory in use at the last sample, percent; -1 when unknown.
func (g *Guard) memLoad() int {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.lastLoad
}

func (g *Guard) loop(ctx context.Context) {
	t := time.NewTicker(guardEvery)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			g.check()
		}
	}
}

// guardEvent is one warning or stop, as the console line and the `guard` frame give it.
type guardEvent struct {
	level  string // "warn" | "stop"
	jobID  string // "" for the machine
	reason string
	u      treeUse
}

// check samples once and acts.
func (g *Guard) check() {
	lim := guardLimitsOf()
	total, avail, memOK := guardMachine()
	var events []guardEvent
	var stops []stopOrder
	g.mu.Lock()
	for id, t := range g.trees {
		u, ok := t.w.sample()
		t.fresh = ok
		if !ok {
			t.sampled = false
			t.growing = 0
			t.rise = [2]uint64{}
			t.memHigh = 0
			continue
		}
		if t.sampled && u.mem > t.last.mem {
			t.growing++
			t.rise = [2]uint64{t.rise[1], u.mem - t.last.mem}
		} else {
			t.growing = 0
			t.rise = [2]uint64{}
		}
		t.sampled = true
		t.last = u
		if u.procs == 0 && t.ended {
			t.w.release()
			delete(g.trees, id)
			continue
		}
		if t.stopped {
			continue
		}
		switch {
		case lim.memory > 0 && u.mem >= lim.memory:
			t.memHigh++
		default:
			t.memHigh = 0
		}
		if t.memHigh >= 2 {
			t.stopped = true
			stops = append(stops, stopOrder{t, guardEvent{"stop", id, fmt.Sprintf("%s of memory (limit %s), %d processes", gib(u.mem), gib(lim.memory), u.procs), u}})
			continue
		}
		if !t.warned && lim.memory > 0 && u.mem >= lim.memory/2 {
			t.warned = true
			events = append(events, guardEvent{"warn", id, fmt.Sprintf("%d processes, %s of memory (limit %s)", u.procs, gib(u.mem), gib(lim.memory)), u})
		}
	}
	if memOK && total > 0 {
		load := int((total - min(avail, total)) * 100 / total)
		g.lastLoad = load
		if load >= guardMemoryPercent {
			for id, t := range g.trees {
				if t.fresh && !t.stopped && t.grows() {
					t.stopped = true
					stops = append(stops, stopOrder{t, guardEvent{"stop", id, fmt.Sprintf("the machine's memory is %d %% in use and this job's memory keeps growing (up %s to %s, %d processes)", load, gib(t.rise[0]+t.rise[1]), gib(t.last.mem), t.last.procs), t.last}})
				}
			}
		}
		if avail < total/20 {
			g.lowRuns++
		} else {
			g.lowRuns = 0
		}
		if g.lowRuns >= 3 {
			var big *guarded
			for _, t := range g.trees {
				if t.fresh && !t.stopped && (big == nil || t.last.mem > big.last.mem) {
					big = t
				}
			}
			if big != nil && big.last.mem >= total/5 {
				big.stopped = true
				stops = append(stops, stopOrder{big, guardEvent{"stop", big.job.ID, fmt.Sprintf("the machine was out of memory (%d %% in use) and this job held %s (%d processes)", load, gib(big.last.mem), big.last.procs), big.last}})
				g.lowRuns = 0
			}
		}
		switch {
		case load >= guardMemoryPercent && !g.memWarn:
			g.memWarn = true
			events = append(events, guardEvent{"warn", "", fmt.Sprintf("the machine's memory is %d %% in use", load), treeUse{}})
		case load < 85:
			g.memWarn = false
		}
	} else {
		g.lastLoad = -1
		g.lowRuns = 0
	}
	g.mu.Unlock()
	for _, s := range stops {
		g.stop(s)
	}
	// Warnings go out before stops: Studio keeps the last event of a host, and a warning from the same sample must
	// not replace the stop.
	for _, e := range events {
		g.report(e)
	}
	for _, s := range stops {
		g.report(s.e)
	}
}

type stopOrder struct {
	t *guarded
	e guardEvent
}

// stop ends a tree. A job that still runs ends as `killed` with the guard's reason: both are on the job before the
// kill, so runJob's exit frame carries them.
func (g *Guard) stop(s stopOrder) {
	j := s.t.job
	j.mu.Lock()
	if j.State == "running" && j.killer == "" {
		j.killer = "guard"
		j.guardWhy = "stopped by genkiai-assist: " + s.e.reason
	}
	j.mu.Unlock()
	s.t.w.kill()
}

// report puts an event on the console and sends it to Studio (a stop is kept for the next connection when offline:
// the machine was likely in trouble, and Studio must still learn why).
func (g *Guard) report(e guardEvent) {
	what := "this machine"
	if e.jobID != "" {
		what = "job " + shortID(e.jobID)
	}
	if e.level == "stop" {
		g.app.ui.log("stopped %s: %s", what, e.reason)
	} else {
		g.app.ui.log("warning — %s: %s", what, e.reason)
	}
	frame := map[string]any{"t": "guard", "level": e.level, "reason": e.reason, "at": time.Now().UnixMilli()}
	if e.jobID != "" {
		frame["jobId"] = e.jobID
		frame["procs"] = e.u.procs
		frame["memBytes"] = e.u.mem
	}
	if load := g.memLoad(); load >= 0 {
		frame["memLoad"] = load
	}
	g.app.send(frame, e.level == "stop")
}

// gib writes bytes for a person: 1.4 GB, 380 MB.
func gib(b uint64) string {
	if b >= 1<<30 {
		return fmt.Sprintf("%.1f GB", float64(b)/(1<<30))
	}
	return fmt.Sprintf("%d MB", b>>20)
}
