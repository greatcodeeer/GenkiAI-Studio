//go:build windows

package main

import (
	"os"

	"golang.org/x/sys/windows"
)

// termSize is the visible console window in cells (0, 0 when stdout is not a console).
func termSize() (cols, rows int) {
	var info windows.ConsoleScreenBufferInfo
	if err := windows.GetConsoleScreenBufferInfo(windows.Handle(os.Stdout.Fd()), &info); err != nil {
		return 0, 0
	}
	return int(info.Window.Right-info.Window.Left) + 1, int(info.Window.Bottom-info.Window.Top) + 1
}
