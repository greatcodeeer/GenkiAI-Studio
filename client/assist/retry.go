package main

import (
	"context"
	"errors"
	"io/fs"
	"math/rand/v2"
	"net"
	"sort"
	"strings"
	"time"
)

// Retry schedule (project owner, binding): after a lost connection or a failed transfer try again in about 1 s; once the
// outage has lasted 10 s, about every 5 s; once it has lasted 3 min, about every 30 s for as long as it takes. No growth
// beyond that, no giving up on a transient failure. Each wait is spread ±20 % at random (Ethan 2026-10-20), so hosts that
// lost the same relay or Studio do not all come back in the same second. A wait ends early when the network of this
// machine changes or the machine wakes from sleep: the next try then starts at once. The same schedule serves the
// receiving side (control WS, input file downloads) and the sending side (output, artifacts, screenshots).

// retryDelay is the step of the schedule when the outage has lasted `down` (time since its first failure).
func retryDelay(down time.Duration) time.Duration {
	switch {
	case down < 10*time.Second:
		return time.Second
	case down < 3*time.Minute:
		return 5 * time.Second
	}
	return 30 * time.Second
}

// jitter spreads one wait uniformly over [0.8 d, 1.2 d].
func jitter(d time.Duration) time.Duration {
	return time.Duration(float64(d) * (0.8 + 0.4*rand.Float64()))
}

// Waits between tries go through these hooks so tests can play hours of outage in milliseconds.
var (
	retryNow    = time.Now
	retryJitter = jitter
	retryWait   = waitNet
)

// retrySleep waits d (or less, see waitNet); false when ctx ended first.
func retrySleep(ctx context.Context, d time.Duration) bool {
	ok, _ := retryWait(ctx, d)
	return ok
}

// sleepCtx waits d; false when ctx ended first.
func sleepCtx(ctx context.Context, d time.Duration) bool {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-t.C:
		return true
	case <-ctx.Done():
		return false
	}
}

// netPollEvery is how often a wait between tries, and a live control connection (ws.go), look at the network.
var netPollEvery = time.Second

// waitNet waits d; ok = false when ctx ended first. It ends early when the network of this machine changed or the
// machine slept, and then why says which.
func waitNet(ctx context.Context, d time.Duration) (ok bool, why string) {
	if d <= netPollEvery {
		return sleepCtx(ctx, d), ""
	}
	timer := time.NewTimer(d)
	defer timer.Stop()
	poll := time.NewTicker(netPollEvery)
	defer poll.Stop()
	w := newNetWatch()
	for {
		select {
		case <-ctx.Done():
			return false, ""
		case <-timer.C:
			return true, ""
		case <-poll.C:
			if why := w.changed(); why != "" {
				return true, why
			}
		}
	}
}

// sleepGap is how far the wall clock may run ahead of a poll before it counts as sleep (NTP steps are smaller). Tests
// shorten it.
var sleepGap = 10 * time.Second

// netWatch remembers the network of this machine at the last look.
type netWatch struct {
	addrs string
	wall  time.Time
}

// wallNow is the clock netWatch reads; tests replace it to play a sleep of the machine.
var wallNow = time.Now

func newNetWatch() *netWatch {
	return &netWatch{addrs: netAddrs(), wall: wallNow().Round(0)}
}

// settle restarts the clock of the sleep check: the caller was busy (a ping that took its time), not asleep.
func (w *netWatch) settle() {
	w.wall = wallNow().Round(0)
}

// changed says why the network is not what it was at the last look, "" when it is the same. A machine that slept
// shows it in the wall clock: Round(0) drops the monotonic reading, which can stand still during sleep.
func (w *netWatch) changed() string {
	now := wallNow().Round(0)
	slept := now.Sub(w.wall) > netPollEvery+sleepGap
	w.wall = now
	addrs := netAddrs()
	moved := addrs != w.addrs
	w.addrs = addrs
	switch {
	case slept:
		return "this machine woke from sleep"
	case moved:
		return "the network of this machine changed"
	}
	return ""
}

// netAddrs is the network of this machine as one string: the addresses of every interface that is up and running,
// loopback left out. A new Wi-Fi, a lost link, a VPN or a new DHCP lease each change it. Tests replace it.
var netAddrs = func() string {
	ifs, err := net.Interfaces()
	if err != nil {
		return "?"
	}
	var out []string
	for _, ifi := range ifs {
		if ifi.Flags&net.FlagUp == 0 || ifi.Flags&net.FlagRunning == 0 || ifi.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, err := ifi.Addrs()
		if err != nil {
			continue
		}
		for _, a := range addrs {
			out = append(out, ifi.Name+"="+a.String())
		}
	}
	sort.Strings(out)
	return strings.Join(out, ",")
}

// outage is one stretch of consecutive failures: the first next() starts its clock, reset() ends it on a success.
type outage struct {
	since time.Time
}

// next returns the wait before the next try: the step of the schedule, spread by retryJitter.
func (o *outage) next() time.Duration {
	now := retryNow()
	if o.since.IsZero() {
		o.since = now
	}
	return retryJitter(retryDelay(now.Sub(o.since)))
}

func (o *outage) reset() {
	o.since = time.Time{}
}

// retryable: network trouble, 408 / 429 / 5xx and 409 host_not_admitted (Studio has no admitted control connection
// for this host yet — right after a drop, or while this start waits for approval) are worth another try; any other
// 4xx is an answer that will not change (401 / 404 included, see isGone; other 409s such as out_of_order are handled
// by their callers), and a local file error is ours, not the network's.
func retryable(err error) bool {
	var he *HTTPError
	if errors.As(err, &he) {
		return he.Status == 408 || he.Status == 429 || he.Status >= 500 || he.Status == 409 && he.Code == "host_not_admitted"
	}
	var pe *fs.PathError
	return err != nil && !errors.As(err, &pe)
}
