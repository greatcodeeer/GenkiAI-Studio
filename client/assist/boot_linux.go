//go:build linux

package main

import (
	"errors"
	"os"
	"strings"
)

// rawBootID: the kernel makes a new random id at every boot.
func rawBootID() (string, error) {
	raw, err := os.ReadFile("/proc/sys/kernel/random/boot_id")
	if err != nil {
		return "", err
	}
	id := strings.TrimSpace(string(raw))
	if id == "" {
		return "", errors.New("/proc/sys/kernel/random/boot_id is empty")
	}
	return id, nil
}
