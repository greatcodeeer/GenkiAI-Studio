//go:build windows

package main

import (
	"errors"
	"fmt"
	"strconv"
	"unsafe"

	"golang.org/x/sys/windows"
)

// kuserBootID is BootId in KUSER_SHARED_DATA, the page the kernel maps read-only into every process at 0x7FFE0000
// (offset 0x2C4, Windows 10 and later — the oldest Windows this Go release runs on): the number of boots since the
// system was installed. The loader counts it up in bootstat.dat and the kernel copies it here at start, so it is the
// same for the whole boot and a reboot always changes it. A Fast Startup "shut down" resumes the hibernated kernel:
// it keeps the same BootId and counts as the same boot.
const kuserBootID = 0x7FFE0000 + 0x2C4

// rawBootID reads BootId with ReadProcessMemory on this process (no pointer made from a fixed address).
func rawBootID() (string, error) {
	var id uint32
	var n uintptr
	if err := windows.ReadProcessMemory(windows.CurrentProcess(), kuserBootID, (*byte)(unsafe.Pointer(&id)), unsafe.Sizeof(id), &n); err != nil {
		return "", fmt.Errorf("read the Windows boot id: %w", err)
	}
	if n != unsafe.Sizeof(id) || id == 0 {
		return "", errors.New("Windows gave no boot id")
	}
	return "windows-boot-" + strconv.FormatUint(uint64(id), 10), nil
}
