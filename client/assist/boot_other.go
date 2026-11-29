//go:build !linux && !windows && !darwin

package main

// Not a target (Windows, Linux and macOS are): the boot is unknown here, so every process counts as a new boot.
var processBoot = randomHex(16)

func rawBootID() (string, error) { return processBoot, nil }
