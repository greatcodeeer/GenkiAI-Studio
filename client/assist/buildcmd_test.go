package main

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"unicode/utf8"
)

// job.ps1 is the script as sent (CRLF) behind a UTF-8 BOM and nothing else — `param()` stays the first statement and
// error lines match the script; the command runs that file.
func TestBuildCommandPowerShellWritesTheScriptVerbatimBehindABOM(t *testing.T) {
	dir := t.TempDir()
	cmd, err := buildCommand(&JobSpec{Shell: "powershell", Script: "param($x)\necho 数\n"}, dir)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(filepath.Join(dir, "job.ps1"))
	if err != nil {
		t.Fatal(err)
	}
	if want := utf8BOM + "param($x)\r\necho 数\r\n"; string(raw) != want {
		t.Fatalf("job.ps1 %q", raw)
	}
	if entries, _ := os.ReadDir(dir); len(entries) != 1 {
		t.Fatalf("%d file(s) in the job dir, want job.ps1 alone", len(entries))
	}
	if runtime.GOOS != "windows" {
		if args := strings.Join(cmd.Args, " "); cmd.Args[0] != "pwsh" || !strings.HasSuffix(args, "-File "+filepath.Join(dir, "job.ps1")) {
			t.Fatalf("args %v", cmd.Args)
		}
	}
}

// The last / first line shown for a job never ends in a split UTF-8 sequence (Studio would show U+FFFD).
func TestLineClipsKeepRunesWhole(t *testing.T) {
	got := lastLine([]byte(strings.Repeat("a", 199) + "数值\r\n"))
	if !utf8.ValidString(got) || got != strings.Repeat("a", 199) {
		t.Fatalf("lastLine %q", got)
	}
	if got := lastLine([]byte("x\n数值计算\n")); got != "数值计算" {
		t.Fatalf("lastLine %q", got)
	}
	f := firstLine(strings.Repeat("b", 79) + "数值计算")
	if !utf8.ValidString(f) || f != strings.Repeat("b", 79)+"…" {
		t.Fatalf("firstLine %q", f)
	}
}

// The carry between chunks (tailAfterNewline) never starts inside a multibyte character either: 100 「数」 with no line
// break, then `x` and the break in the next chunk, show as the last 66 「数」 + x.
func TestCarryStartsOnACharacterBoundary(t *testing.T) {
	carry := tailAfterNewline([]byte(strings.Repeat("数", 100)))
	if !utf8.Valid(carry) || len(carry) != 198 {
		t.Fatalf("carry %d bytes, valid %v", len(carry), utf8.Valid(carry))
	}
	if got, want := lastLine(append(carry, []byte("x\r\n")...)), strings.Repeat("数", 66)+"x"; got != want {
		t.Fatalf("lastLine %q", got)
	}
}
