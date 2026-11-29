//go:build windows

package main

import (
	"os"
	"os/exec"
)

// Windows never runs the live helper (liveSupported is false: iphone.py drives the phone through usbmuxd); these keep
// live.go compiling. detach is not used here: it starts the process suspended, for a job object to resume.
func liveDetach(*exec.Cmd) {}

func liveSignal(p *os.Process, _ bool) { _ = p.Kill() }
