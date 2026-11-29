//go:build windows

package main

import (
	"strings"
	"testing"
)

// The boot id comes from the kernel: present, a number, the same on every read in this boot.
func TestRawBootIDWindows(t *testing.T) {
	a, err := rawBootID()
	if err != nil || !strings.HasPrefix(a, "windows-boot-") || len(a) <= len("windows-boot-") {
		t.Fatalf("rawBootID %q %v", a, err)
	}
	if b, err := rawBootID(); err != nil || b != a {
		t.Fatalf("second read %q %v, first %q", b, err, a)
	}
}
