//go:build windows || linux

package main

import (
	"errors"
	"fmt"
	"image"
	"image/png"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"

	"github.com/kbinani/screenshot"
)

// captureScreen returns display `screen` (1-based) or all displays stitched (0).
// Linux: X11 through kbinani; under Wayland the X path sees nothing, so we fall back to a portal-aware tool.
func captureScreen(screen int) (image.Image, error) {
	n := screenshot.NumActiveDisplays()
	if n == 0 {
		if runtime.GOOS == "linux" {
			return captureWayland(screen)
		}
		return nil, errors.New("no display found — screenshots need a logged-in desktop session")
	}
	if screen > n {
		return nil, fmt.Errorf("screen %d does not exist (this machine has %d)", screen, n)
	}
	if screen >= 1 {
		img, err := screenshot.CaptureRect(screenshot.GetDisplayBounds(screen - 1))
		if err != nil {
			return nil, fmt.Errorf("capture screen %d: %w", screen, err)
		}
		return img, nil
	}
	rects := make([]image.Rectangle, 0, n)
	imgs := make([]*image.RGBA, 0, n)
	for i := 0; i < n; i++ {
		rc := screenshot.GetDisplayBounds(i)
		img, err := screenshot.CaptureRect(rc)
		if err != nil {
			return nil, fmt.Errorf("capture screen %d: %w", i+1, err)
		}
		rects = append(rects, rc)
		imgs = append(imgs, img)
	}
	if len(imgs) == 1 {
		return imgs[0], nil
	}
	return stitch(rects, imgs), nil
}

// captureWayland tries the common desktop tools; each writes a PNG we read back.
func captureWayland(screen int) (image.Image, error) {
	if os.Getenv("WAYLAND_DISPLAY") == "" && os.Getenv("DISPLAY") == "" {
		return nil, errors.New("no display found — screenshots need a logged-in desktop session (DISPLAY / WAYLAND_DISPLAY are unset)")
	}
	tmp, err := os.MkdirTemp("", "genkiai-shot-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(tmp)
	out := filepath.Join(tmp, "shot.png")
	candidates := [][]string{
		{"grim", out},
		{"gnome-screenshot", "-f", out},
		{"spectacle", "-b", "-n", "-f", "-o", out},
		{"import", "-window", "root", out},
	}
	var tried []string
	for _, c := range candidates {
		if _, err := exec.LookPath(c[0]); err != nil {
			continue
		}
		tried = append(tried, c[0])
		cmd := exec.Command(c[0], c[1:]...)
		if err := cmd.Run(); err != nil {
			continue
		}
		f, err := os.Open(out)
		if err != nil {
			continue
		}
		img, err := png.Decode(f)
		f.Close()
		if err == nil {
			if screen > 1 {
				return nil, fmt.Errorf("screen %d: on Wayland only the whole desktop can be captured (screen 0)", screen)
			}
			return img, nil
		}
	}
	if len(tried) == 0 {
		return nil, errors.New("no screenshot tool found — install grim (wlroots), gnome-screenshot or spectacle, or run an X11 session")
	}
	return nil, fmt.Errorf("screenshot tools failed: %v", tried)
}
