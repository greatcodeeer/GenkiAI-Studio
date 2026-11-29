package main

import (
	"strconv"
	"strings"
)

// macOS side of the guard's sampling, written against the text of `ps -axo pgid=,rss=,stat=` so the tests run on any OS
// (guard_darwin.go runs ps).

// psGroupUsage counts the live processes of process group pgid in out and adds up their resident memory (ps prints rss
// in KiB). Zombies hold no memory and are not counted. Lines that do not parse are skipped.
func psGroupUsage(out string, pgid int) treeUse {
	var u treeUse
	for _, line := range strings.Split(out, "\n") {
		f := strings.Fields(line)
		if len(f) < 3 {
			continue
		}
		g, err1 := strconv.Atoi(f[0])
		rss, err2 := strconv.ParseUint(f[1], 10, 64)
		if err1 != nil || err2 != nil || g != pgid || strings.HasPrefix(f[2], "Z") {
			continue
		}
		u.procs++
		u.mem += rss * 1024
	}
	return u
}

// availableFromLevel turns kern.memorystatus_level (the share of memory the kernel counts as available, 0–100) into
// bytes of total: floor(total × level / 100), computed without overflow. The remainder matters: the guard compares
// with total/20, and a reported 5 % must not land a few bytes under that line.
func availableFromLevel(total uint64, level uint32) uint64 {
	if level > 100 {
		level = 100
	}
	l := uint64(level)
	return total/100*l + total%100*l/100
}
