package main

import (
	"bytes"
	"context"
	"fmt"
	"image"
	"image/png"
	"os"
	"path/filepath"
	"time"
)

// Screenshots (plan §2.4): `shot{id,screen}` → capture → PUT /remote-assist/shots/<id> in parts → exit 0 → done.
// A capture failure is reported as a failed job with the reason in `error`.

func (r *Runner) runShot(job *Job) {
	spec := job.shot
	ctx := context.Background()
	r.app.send(map[string]any{"t": "start", "jobId": job.ID, "at": time.Now().UnixMilli()}, true)
	r.app.ui.detail("shot %s: capturing screen %d", shortID(job.ID), spec.Screen)
	fail := func(why string) {
		now := time.Now()
		job.mu.Lock()
		job.State = "failed"
		job.Err = why
		job.EndedAt = now
		job.mu.Unlock()
		r.app.send(map[string]any{"t": "exit", "jobId": job.ID, "code": nil, "signal": nil, "error": why, "at": now.UnixMilli()}, true)
		r.app.send(map[string]any{"t": "done", "jobId": job.ID, "artifacts": []string{}}, true)
		r.app.ui.log("shot %s failed — %s", shortID(job.ID), why)
	}
	img, err := captureScreen(spec.Screen)
	if err != nil {
		fail(err.Error())
		return
	}
	var buf bytes.Buffer
	enc := png.Encoder{CompressionLevel: png.BestSpeed}
	if err := enc.Encode(&buf, img); err != nil {
		fail("png: " + err.Error())
		return
	}
	if int64(buf.Len()) > r.app.limits.ArtifactBytes {
		fail(fmt.Sprintf("screenshot is %d bytes, above the %d limit", buf.Len(), r.app.limits.ArtifactBytes))
		return
	}
	_ = os.MkdirAll(job.dir, 0o700)
	path := filepath.Join(job.dir, "shot.png")
	if err := os.WriteFile(path, buf.Bytes(), 0o600); err != nil {
		fail(err.Error())
		return
	}
	defer os.RemoveAll(job.dir)
	job.setState("uploading")
	name := ""
	err = uploadParts(ctx, path, int64(buf.Len()), r.app.limits.ArtifactPartBytes, func(part, of int, body []byte) (*PartResult, error) {
		res, err := r.app.api.PutShot(ctx, job.ID, name, part, of, body)
		if err == nil && res.Name != "" {
			name = res.Name // keep Studio's chosen name for the next parts
		}
		return res, err
	})
	if err != nil {
		fail("upload: " + err.Error())
		return
	}
	zero := 0
	now := time.Now()
	job.mu.Lock()
	job.State = "done"
	job.Exit = &zero
	job.EndedAt = now
	job.Artifacts = []string{name}
	job.LastLine = fmt.Sprintf("%s (%dx%d, %d bytes)", name, img.Bounds().Dx(), img.Bounds().Dy(), buf.Len())
	job.mu.Unlock()
	r.app.send(map[string]any{"t": "exit", "jobId": job.ID, "code": 0, "signal": nil, "at": now.UnixMilli()}, true)
	r.app.send(map[string]any{"t": "done", "jobId": job.ID, "artifacts": []string{name}}, true)
	r.app.ui.detail("shot %s done — %s %dx%d", shortID(job.ID), name, img.Bounds().Dx(), img.Bounds().Dy())
}

// stitch lays several display images side by side on one canvas (screen 0 = all displays).
func stitch(rects []image.Rectangle, imgs []*image.RGBA) *image.RGBA {
	var all image.Rectangle
	for i, rc := range rects {
		if i == 0 {
			all = rc
		} else {
			all = all.Union(rc)
		}
	}
	canvas := image.NewRGBA(image.Rect(0, 0, all.Dx(), all.Dy()))
	for i, img := range imgs {
		rc := rects[i]
		off := image.Pt(rc.Min.X-all.Min.X, rc.Min.Y-all.Min.Y)
		b := img.Bounds()
		for y := 0; y < b.Dy(); y++ {
			src := img.Pix[y*img.Stride : y*img.Stride+b.Dx()*4]
			dstRow := (off.Y+y)*canvas.Stride + off.X*4
			copy(canvas.Pix[dstRow:dstRow+len(src)], src)
		}
	}
	return canvas
}
