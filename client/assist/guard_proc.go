package main

import (
	"bufio"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// Linux side of the guard, written against a /proc root so the tests run on any OS (guard_linux.go passes "/proc").

// groupUsage counts the live processes of process group pgid under root (a job runs in its own session and group:
// Setsid, pgid == the leader's pid) and adds up their resident memory. Zombies hold no memory and are not counted.
func groupUsage(root string, pgid int) (treeUse, bool) {
	entries, err := os.ReadDir(root)
	if err != nil {
		return treeUse{}, false
	}
	page := uint64(os.Getpagesize())
	var u treeUse
	for _, e := range entries {
		if _, err := strconv.Atoi(e.Name()); err != nil {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(root, e.Name(), "stat"))
		if err != nil {
			continue // gone since the listing
		}
		state, group, rss, ok := parseStat(string(raw))
		if !ok || group != pgid || state == "Z" || state == "X" {
			continue
		}
		u.procs++
		u.mem += rss * page
	}
	return u, true
}

// parseStat reads state, process group and resident pages from /proc/<pid>/stat. The command name in parentheses can
// hold spaces and parentheses, so the fields are counted from the last ')'.
func parseStat(s string) (state string, pgrp int, rss uint64, ok bool) {
	i := strings.LastIndexByte(s, ')')
	if i < 0 {
		return "", 0, 0, false
	}
	f := strings.Fields(s[i+1:])
	// f[0] = state (field 3), f[2] = pgrp (field 5), f[21] = rss (field 24)
	if len(f) < 22 {
		return "", 0, 0, false
	}
	g, err1 := strconv.Atoi(f[2])
	r, err2 := strconv.ParseUint(f[21], 10, 64)
	if err1 != nil || err2 != nil {
		return "", 0, 0, false
	}
	return f[0], g, r, true
}

// memInfo reads MemTotal and MemAvailable (bytes) from <root>/meminfo.
func memInfo(root string) (total, avail uint64, ok bool) {
	f, err := os.Open(filepath.Join(root, "meminfo"))
	if err != nil {
		return 0, 0, false
	}
	defer f.Close()
	var haveT, haveA bool
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		k, v, found := strings.Cut(sc.Text(), ":")
		if !found {
			continue
		}
		fields := strings.Fields(v)
		if len(fields) == 0 {
			continue
		}
		n, err := strconv.ParseUint(fields[0], 10, 64)
		if err != nil {
			continue
		}
		switch k {
		case "MemTotal":
			total, haveT = n*1024, true
		case "MemAvailable":
			avail, haveA = n*1024, true
		}
	}
	return total, avail, haveT && haveA && total > 0
}
