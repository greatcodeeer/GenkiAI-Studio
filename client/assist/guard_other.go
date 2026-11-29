//go:build !linux && !windows && !darwin

package main

// Not a target (Windows, Linux and macOS are): no guard sampling; the binary still builds and the guard's rules are
// tested with fake watches.

func watchOf(t *procTree) watch { return nil }

func machineMemory() (total, avail uint64, ok bool) { return 0, 0, false }
