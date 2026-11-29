//go:build !windows && !linux && !darwin

package main

import (
	"errors"
	"image"
)

// Not a target (Windows, Linux and macOS are); the binary still builds for development.
func captureScreen(screen int) (image.Image, error) {
	return nil, errors.New("screenshots are only available on Windows, Linux and macOS builds")
}
