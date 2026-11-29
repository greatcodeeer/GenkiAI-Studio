//go:build darwin

package main

import (
	"strings"
	"testing"
)

// The boot id is the kernel's, so two reads in one boot agree, and it is not the per-process value of an unsupported OS.
func TestRawBootIDOnMac(t *testing.T) {
	a, err := rawBootID()
	if err != nil {
		t.Fatal(err)
	}
	b, err := rawBootID()
	if err != nil {
		t.Fatal(err)
	}
	if a != b {
		t.Fatalf("two reads differ: %q %q", a, b)
	}
	if !strings.HasPrefix(a, "macos-boot-") || len(a) < len("macos-boot-")+8 {
		t.Fatalf("boot id %q", a)
	}
}
