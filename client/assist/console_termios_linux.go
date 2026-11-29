//go:build linux

package main

import "golang.org/x/sys/unix"

const termiosReq = unix.TCGETS
