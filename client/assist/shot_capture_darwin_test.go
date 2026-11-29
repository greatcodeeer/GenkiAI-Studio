//go:build darwin

package main

import (
	"image"
	"image/color"
	"image/png"
	"os"
	"path/filepath"
	"testing"
)

// readPNG gives RGBA pixels at origin 0,0 for whatever pixel format the file has (stitch copies RGBA rows).
func TestReadPNG(t *testing.T) {
	src := image.NewNRGBA(image.Rect(5, 7, 9, 10)) // 4 x 3, not at the origin
	src.Set(5, 7, color.NRGBA{R: 200, G: 10, B: 20, A: 255})
	src.Set(8, 9, color.NRGBA{R: 1, G: 2, B: 3, A: 255})
	path := filepath.Join(t.TempDir(), "shot.png")
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := png.Encode(f, src); err != nil {
		t.Fatal(err)
	}
	f.Close()
	got, err := readPNG(path)
	if err != nil {
		t.Fatal(err)
	}
	if b := got.Bounds(); b.Min != (image.Point{}) || b.Dx() != 4 || b.Dy() != 3 {
		t.Fatalf("bounds %v", b)
	}
	if c := got.RGBAAt(0, 0); c != (color.RGBA{R: 200, G: 10, B: 20, A: 255}) {
		t.Fatalf("top left %v", c)
	}
	if c := got.RGBAAt(3, 2); c != (color.RGBA{R: 1, G: 2, B: 3, A: 255}) {
		t.Fatalf("bottom right %v", c)
	}
	if _, err := readPNG(filepath.Join(t.TempDir(), "missing.png")); err == nil {
		t.Fatal("a missing file gave no error")
	}
}
