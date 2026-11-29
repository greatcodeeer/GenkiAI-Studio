//go:build windows

package main

import (
	"os"
	"syscall"

	"golang.org/x/sys/windows"
)

// setupConsole turns on VT escape processing (so the redrawn table works in conhost, not only in Windows Terminal)
// and switches the console to UTF-8 so job output and the table's box characters show correctly.
func setupConsole() bool {
	ok := true
	for _, f := range []*os.File{os.Stdout, os.Stderr} {
		h := windows.Handle(f.Fd())
		var mode uint32
		if err := windows.GetConsoleMode(h, &mode); err != nil {
			ok = false
			continue
		}
		if err := windows.SetConsoleMode(h, mode|windows.ENABLE_VIRTUAL_TERMINAL_PROCESSING|windows.ENABLE_PROCESSED_OUTPUT); err != nil {
			ok = false
		}
	}
	k32 := syscall.NewLazyDLL("kernel32.dll")
	for _, name := range []string{"SetConsoleOutputCP", "SetConsoleCP"} {
		if p := k32.NewProc(name); p.Find() == nil {
			_, _, _ = p.Call(65001)
		}
	}
	if p := syscall.NewLazyDLL("user32.dll").NewProc("SetProcessDPIAware"); p.Find() == nil {
		_, _, _ = p.Call() // screenshots at the real pixel size on scaled displays
	}
	return ok
}

func isTerminal(f *os.File) bool {
	var mode uint32
	return windows.GetConsoleMode(windows.Handle(f.Fd()), &mode) == nil
}
