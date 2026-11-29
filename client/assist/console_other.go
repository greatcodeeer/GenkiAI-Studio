//go:build !windows

package main

import (
	"os"

	"golang.org/x/sys/unix"
)

func setupConsole() bool { return isTerminal(os.Stdout) }

func isTerminal(f *os.File) bool {
	_, err := unix.IoctlGetTermios(int(f.Fd()), termiosReq)
	return err == nil
}
