package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
)

// Data plane (plan §3.2): plain HTTPS with the same Bearer token, only under /remote-assist/*.

// HTTPError is a 4xx/5xx answer from Studio (or the relay in front of it).
type HTTPError struct {
	Status   int
	Code     string
	Message  string
	Expected int // 409 out_of_order: the part Studio wants next
}

func (e *HTTPError) Error() string {
	if e.Code != "" {
		return fmt.Sprintf("HTTP %d %s: %s", e.Status, e.Code, e.Message)
	}
	return fmt.Sprintf("HTTP %d", e.Status)
}

// Seen is Studio's confirmed byte count per output stream.
type Seen struct {
	Out int64 `json:"out"`
	Err int64 `json:"err"`
}

type Limits struct {
	Queue             int   `json:"queue"`
	FrameBytes        int   `json:"frameBytes"`
	OutChunkBytes     int   `json:"outChunkBytes"`
	OutBytes          int64 `json:"outBytes"`
	ArtifactPartBytes int   `json:"artifactPartBytes"`
	ArtifactBytes     int64 `json:"artifactBytes"`
}

func defaultLimits() Limits {
	return Limits{Queue: 32, FrameBytes: 256 * 1024, OutChunkBytes: 64 * 1024, OutBytes: 64 << 20, ArtifactPartBytes: 4 << 20, ArtifactBytes: 32 << 20}
}

type EnrollResult struct {
	HostID  string `json:"hostId"`
	Token   string `json:"token"`
	Label   string `json:"label"` // set by the project owner (may be "" — then people see the hostname)
	Project struct {
		ID   string `json:"id"`
		Name string `json:"name"`
	} `json:"project"`
}

type PartResult struct {
	OK       bool   `json:"ok"`
	Received int    `json:"received"`
	Done     bool   `json:"done"`
	Name     string `json:"name,omitempty"` // shots: the name Studio chose when we sent none
}

type API struct {
	base  string
	token string
	hc    *http.Client
}

func newAPI(st *HostState) *API {
	return &API{base: strings.TrimRight(st.Base, "/"), token: st.Token, hc: &http.Client{Timeout: 90 * time.Second}}
}

func (a *API) do(ctx context.Context, method, path string, body io.Reader, size int64, contentType string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, method, a.base+path, body)
	if err != nil {
		return nil, err
	}
	if body != nil {
		req.ContentLength = size
		req.Header.Set("Content-Type", contentType)
	}
	req.Header.Set("Authorization", "Bearer "+a.token)
	req.Header.Set("User-Agent", "genkiai-assist/"+version)
	return a.hc.Do(req)
}

// readJSON decodes a 2xx body into v, or turns a 4xx/5xx into *HTTPError.
func readJSON(res *http.Response, v any) error {
	defer res.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if err != nil {
		return err
	}
	if res.StatusCode >= 400 {
		he := &HTTPError{Status: res.StatusCode}
		var body struct {
			Code     string `json:"code"`
			Message  string `json:"message"`
			Expected int    `json:"expected"`
		}
		if json.Unmarshal(raw, &body) == nil {
			he.Code, he.Message, he.Expected = body.Code, body.Message, body.Expected
		} else if s := strings.TrimSpace(string(raw)); s != "" && len(s) < 200 {
			he.Message = s
		}
		return he
	}
	if v == nil {
		return nil
	}
	return json.Unmarshal(raw, v)
}

// enroll trades a one-time pairing code for a host token. The machine key and boot go along so the first connection
// after pairing needs no approval; a project that permanently denied this key answers 403 machine_denied.
func enroll(ctx context.Context, base, code string, meta HostMeta, id *Identity) (*EnrollResult, error) {
	body := map[string]any{"code": code, "host": meta, "agent": map[string]string{"version": version}}
	if id != nil {
		body["machine"] = map[string]string{"pub": id.Pub}
		body["boot"] = id.Boot
	}
	payload, _ := json.Marshal(body)
	hc := &http.Client{Timeout: 30 * time.Second}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(base, "/")+"/remote-assist/enroll", bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "genkiai-assist/"+version)
	res, err := hc.Do(req)
	if err != nil {
		return nil, err
	}
	var out EnrollResult
	if err := readJSON(res, &out); err != nil {
		return nil, err
	}
	if out.Token == "" || out.HostID == "" {
		return nil, errors.New("Studio answered without a token")
	}
	return &out, nil
}

// PostOut sends one chunk of a job's stdout/stderr starting at byte offset `off`. Studio answers with what it has.
func (a *API) PostOut(ctx context.Context, jobID, fd string, off int64, chunk []byte) (Seen, bool, error) {
	res, err := a.do(ctx, http.MethodPost, "/remote-assist/jobs/"+jobID+"/out?fd="+fd+"&off="+strconv.FormatInt(off, 10), bytes.NewReader(chunk), int64(len(chunk)), "application/octet-stream")
	if err != nil {
		return Seen{}, false, err
	}
	var out struct {
		Seen   Seen `json:"seen"`
		Capped bool `json:"capped"`
	}
	if err := readJSON(res, &out); err != nil {
		return Seen{}, false, err
	}
	return out.Seen, out.Capped, nil
}

// GetFile downloads a job input file into dst (0600).
func (a *API) GetFile(ctx context.Context, jobID, name, dst string) error {
	res, err := a.do(ctx, http.MethodGet, "/remote-assist/jobs/"+jobID+"/files/"+url.PathEscape(name), nil, 0, "")
	if err != nil {
		return err
	}
	if res.StatusCode >= 400 {
		return readJSON(res, nil)
	}
	defer res.Body.Close()
	f, err := os.OpenFile(dst, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	if _, err := io.Copy(f, res.Body); err != nil {
		f.Close()
		return err
	}
	return f.Close()
}

// PutArtifact uploads one part (1-based) of a job artifact.
func (a *API) PutArtifact(ctx context.Context, jobID, name string, part, of int, body []byte) (*PartResult, error) {
	return a.putPart(ctx, "/remote-assist/jobs/"+jobID+"/artifacts/"+url.PathEscape(name)+"?part="+strconv.Itoa(part)+"&of="+strconv.Itoa(of), body)
}

// PutShot uploads one part of a screenshot (`name` may be empty: Studio then names it screen-<ts>.png).
func (a *API) PutShot(ctx context.Context, shotID, name string, part, of int, body []byte) (*PartResult, error) {
	q := "?part=" + strconv.Itoa(part) + "&of=" + strconv.Itoa(of)
	if name != "" {
		q += "&name=" + url.QueryEscape(name)
	}
	return a.putPart(ctx, "/remote-assist/shots/"+shotID+q, body)
}

func (a *API) putPart(ctx context.Context, path string, body []byte) (*PartResult, error) {
	res, err := a.do(ctx, http.MethodPut, path, bytes.NewReader(body), int64(len(body)), "application/octet-stream")
	if err != nil {
		return nil, err
	}
	var out PartResult
	if err := readJSON(res, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// Leave asks Studio to revoke this host (frees the project's slot); the local token is removed by the caller.
func (a *API) Leave(ctx context.Context) error {
	res, err := a.do(ctx, http.MethodPost, "/remote-assist/leave", bytes.NewReader(nil), 0, "application/json")
	if err != nil {
		return err
	}
	return readJSON(res, nil)
}

// isGone tells whether Studio no longer knows the job / host (nothing to retry).
func isGone(err error) bool {
	var he *HTTPError
	return errors.As(err, &he) && (he.Status == 404 || he.Status == 401)
}
