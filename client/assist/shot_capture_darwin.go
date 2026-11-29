//go:build darwin

package main

import (
	"context"
	"errors"
	"fmt"
	"image"
	"image/draw"
	"image/png"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"time"
)

// maxDisplays is how many displays one capture asks for; screencapture writes one file per display that exists.
const maxDisplays = 8

// captureScreen returns display `screen` (1-based, 1 = the main display) or all displays side by side in display order
// (0). It runs the system's screencapture: the Go screenshot library needs cgo on macOS, and this binary is built
// without it. macOS gives the picture only to a program that has the Screen Recording permission, and only in a
// desktop session.
func captureScreen(screen int) (image.Image, error) {
	tmp, err := os.MkdirTemp("", "genkiai-shot-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(tmp)
	args := []string{"-x", "-t", "png"}
	var files []string
	if screen >= 1 {
		files = []string{filepath.Join(tmp, "shot.png")}
		args = append(args, "-D", strconv.Itoa(screen))
	} else {
		for i := 1; i <= maxDisplays; i++ {
			files = append(files, filepath.Join(tmp, fmt.Sprintf("shot-%d.png", i)))
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	out, runErr := exec.CommandContext(ctx, "/usr/sbin/screencapture", append(args, files...)...).CombinedOutput()
	var imgs []*image.RGBA
	for _, path := range files {
		img, err := readPNG(path)
		if err != nil {
			break // no file for this display: there are no more
		}
		imgs = append(imgs, img)
	}
	if len(imgs) == 0 {
		const need = "screenshots need a logged-in desktop session and the Screen Recording permission for genkiai-assist (System Settings → Privacy & Security → Screen & System Audio Recording)"
		if screen > 1 {
			return nil, fmt.Errorf("screen %d: no picture — the display may not exist, or %s", screen, need)
		}
		if msg := firstLine(string(out)); msg != "" {
			return nil, fmt.Errorf("screencapture: %s — %s", msg, need)
		}
		if runErr != nil {
			return nil, fmt.Errorf("screencapture: %v — %s", runErr, need)
		}
		return nil, errors.New("screencapture wrote no picture — " + need)
	}
	if len(imgs) == 1 {
		return imgs[0], nil
	}
	rects := make([]image.Rectangle, 0, len(imgs))
	x := 0
	for _, img := range imgs {
		b := img.Bounds()
		rects = append(rects, image.Rect(x, 0, x+b.Dx(), b.Dy()))
		x += b.Dx()
	}
	return stitch(rects, imgs), nil
}

// readPNG decodes one screencapture file into RGBA pixels.
func readPNG(path string) (*image.RGBA, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	src, err := png.Decode(f)
	if err != nil {
		return nil, err
	}
	if rgba, ok := src.(*image.RGBA); ok {
		return rgba, nil
	}
	b := src.Bounds()
	dst := image.NewRGBA(image.Rect(0, 0, b.Dx(), b.Dy()))
	draw.Draw(dst, dst.Bounds(), src, b.Min, draw.Src)
	return dst, nil
}
