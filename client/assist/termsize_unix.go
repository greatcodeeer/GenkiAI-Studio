//go:build !windows

package main

import (
	"os"

	"golang.org/x/sys/unix"
)

// termSize is the terminal in cells (0, 0 when stdout is not a terminal).
func termSize() (cols, rows int) {
	ws, err := unix.IoctlGetWinsize(int(os.Stdout.Fd()), unix.TIOCGWINSZ)
	if err != nil || ws.Col == 0 {
		return 0, 0
	}
	return int(ws.Col), int(ws.Row)
}
