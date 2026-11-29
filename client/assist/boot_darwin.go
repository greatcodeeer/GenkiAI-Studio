//go:build darwin

package main

import (
	"errors"
	"fmt"
	"strings"

	"golang.org/x/sys/unix"
)

// rawBootID: the kernel makes a new session uuid at every boot (kern.bootsessionuuid). The boot time is the fallback:
// it is the same for the whole boot unless someone sets the clock, and a changed id only asks the project to allow this
// machine once more.
func rawBootID() (string, error) {
	if id, err := unix.Sysctl("kern.bootsessionuuid"); err == nil {
		if id = strings.TrimSpace(id); id != "" {
			return "macos-boot-" + id, nil
		}
	}
	tv, err := unix.SysctlTimeval("kern.boottime")
	if err != nil {
		return "", fmt.Errorf("read the macOS boot time: %w", err)
	}
	if tv.Sec == 0 {
		return "", errors.New("macOS gave no boot time")
	}
	return fmt.Sprintf("macos-boottime-%d.%06d", tv.Sec, tv.Usec), nil
}
