//go:build windows

package main

import (
	"bytes"
	"context"
	"fmt"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// The real loop on Windows: cmd → chcp 65001 → powershell -File job.ps1 → out / err pumps → exit frame → done frame.

func runOne(t *testing.T, fs *fakeStudio, spec *JobSpec) (*App, []map[string]any) {
	t.Helper()
	srv := httptest.NewServer(fs.handler())
	t.Cleanup(srv.Close)
	app := testApp(t, srv, 16)
	app.runner.enqueue(spec)
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	done := make(chan struct{})
	go func() {
		job := <-app.runner.queue
		app.runner.runJob(ctx, job)
		close(done)
	}()
	select {
	case <-done:
	case <-ctx.Done():
		t.Fatal("job did not finish")
	}
	return app, frames(app)
}

// job.ps1 is the script as sent: `param()` on line 1 works, a non-ASCII literal survives (BOM), $PSCommandPath is the
// script, `exit 3` is the job's exit code, and nothing reaches stderr (the 2026-10-20 outage: a head line pushed
// `param` to line 2, every child saw an empty parameter and started another child).
func TestPowerShellJobKeepsParamAndUTF8(t *testing.T) {
	fs := newFakeStudio()
	script := "param([string]$One = 'dflt')\nWrite-Output \"ONE=[$One]\"\nWrite-Output '数值计算 … ok'\nWrite-Output \"path=$PSCommandPath\"\nexit 3\n"
	_, fr := runOne(t, fs, &JobSpec{ID: "w1", Script: script, TimeoutMs: 60000})
	if got := frameTypes(fr); got != "start,exit,done" {
		t.Fatalf("frames %s", got)
	}
	if fr[1]["code"] != float64(3) || fr[1]["signal"] != nil || fr[1]["error"] != nil {
		t.Fatalf("exit frame %+v", fr[1])
	}
	out := fs.outOf("w1/out")
	for _, want := range []string{"ONE=[dflt]\r\n", "数值计算 … ok\r\n", `\w1\job.ps1` + "\r\n"} {
		if !strings.Contains(out, want) {
			t.Fatalf("stdout %q lacks %q", out, want)
		}
	}
	if errOut := fs.outOf("w1/err"); errOut != "" {
		t.Fatalf("stderr %q", errOut)
	}
}

// A timeout ends what the script started, not only the shell: the job object takes the ping with it.
func TestTimeoutEndsWhatTheScriptStarted(t *testing.T) {
	fs := newFakeStudio()
	script := "$p = Start-Process ping -ArgumentList '-n','90','127.0.0.1' -PassThru -WindowStyle Hidden\nWrite-Output \"PID=$($p.Id)\"\nStart-Sleep 90\n"
	_, fr := runOne(t, fs, &JobSpec{ID: "w2", Script: script, TimeoutMs: 5000})
	if got := frameTypes(fr); got != "start,exit,done" || fr[1]["signal"] != "timeout" {
		t.Fatalf("frames %s %+v", got, fr)
	}
	m := regexp.MustCompile(`PID=(\d+)`).FindStringSubmatch(fs.outOf("w2/out"))
	if m == nil {
		t.Fatalf("no pid in %q", fs.outOf("w2/out"))
	}
	pid, _ := strconv.Atoi(m[1])
	if !processGone(uint32(pid), 3*time.Second) {
		t.Fatalf("ping %d outlived the timeout", pid)
	}
}

// processGone: no process with this pid runs any more (within d).
func processGone(pid uint32, d time.Duration) bool {
	deadline := time.Now().Add(d)
	for {
		h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
		if err != nil {
			return true
		}
		var code uint32
		err = windows.GetExitCodeProcess(h, &code)
		_ = windows.CloseHandle(h)
		if err != nil || code != 259 { // STILL_ACTIVE
			return true
		}
		if time.Now().After(deadline) {
			return false
		}
		time.Sleep(100 * time.Millisecond)
	}
}

// buildCommand on Windows: `-File` semantics through cmd (exit N → N, a terminating error → 1, a failed native command
// at the end → 0, as -File gives), UTF-8 in and out, param() alive, a job dir with a space quoted right.
func TestPowerShellCommandExitCodesAndEncoding(t *testing.T) {
	cases := []struct {
		name, script, out string
		code              int
	}{
		{"exit", "param([string]$One = 'x')\nWrite-Output \"ONE=[$One] 数值计算\"\nexit 3\n", "ONE=[x] 数值计算\r\n", 3},
		{"native-last", "Write-Output before\ncmd /c exit 5\n", "before\r\n", 0},
		{"throw", "Write-Output before\nthrow 'boom'\n", "before\r\n", 1},
		{"normal", "Write-Output fine\n", "fine\r\n", 0},
	}
	for _, c := range cases {
		dir := filepath.Join(t.TempDir(), "with space")
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		cmd, err := buildCommand(&JobSpec{Shell: "powershell", Script: c.script}, dir)
		if err != nil {
			t.Fatal(err)
		}
		sys := systemDirectory()
		if line := cmd.SysProcAttr.CmdLine; !strings.HasPrefix(line, `"`+sys+`\cmd.exe" /d /s /c ""`+sys+`\chcp.com" 65001 >nul & "`+sys+`\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "`) || !strings.HasSuffix(line, `-File "`+filepath.Join(dir, "job.ps1")+`""`) || cmd.Path != sys+`\cmd.exe` {
			t.Fatalf("%s: command line %q (path %q)", c.name, line, cmd.Path)
		}
		var out, errb bytes.Buffer
		cmd.Stdout, cmd.Stderr, cmd.Dir = &out, &errb, dir
		detach(cmd)
		if cmd.SysProcAttr.CmdLine == "" || cmd.SysProcAttr.CreationFlags&createNoWindow == 0 {
			t.Fatalf("%s: detach lost the command line or the flags: %+v", c.name, cmd.SysProcAttr)
		}
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		tree, err := newProcTree(cmd) // lets the suspended leader run
		if err != nil {
			t.Fatal(err)
		}
		code, errText := exitOf(cmd.Wait())
		tree.release()
		if code != c.code || errText != "" || out.String() != c.out {
			t.Fatalf("%s: exit %d %q stdout %q stderr %q", c.name, code, errText, out.String(), errb.String())
		}
		if c.name != "throw" && errb.Len() != 0 {
			t.Fatalf("%s: stderr %q", c.name, errb.String())
		}
	}
}

func withLimits(t *testing.T, l treeLimits) {
	t.Helper()
	old := limitsOf
	limitsOf = func() treeLimits { return l }
	t.Cleanup(func() { limitsOf = old })
}

func limitsOfJob(t *testing.T, job windows.Handle) windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
	t.Helper()
	var info windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	if err := windows.QueryInformationJobObject(job, windows.JobObjectExtendedLimitInformation, uintptr(unsafe.Pointer(&info)), uint32(unsafe.Sizeof(info)), nil); err != nil {
		t.Fatal(err)
	}
	return info
}

// The job object carries KILL_ON_JOB_CLOSE and the memory limit of limitsOf, and no process limit (Ethan 2026-10-21:
// the guard watches the memory instead); the default is most of the machine's memory.
func TestJobObjectCarriesTheLimits(t *testing.T) {
	withLimits(t, treeLimits{memory: 256 << 20})
	tree, _ := startTree(t, "ping", "-n", "60", "127.0.0.1")
	info := limitsOfJob(t, tree.sys.job)
	want := uint32(windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | windows.JOB_OBJECT_LIMIT_JOB_MEMORY)
	if info.BasicLimitInformation.LimitFlags&want != want || info.BasicLimitInformation.LimitFlags&windows.JOB_OBJECT_LIMIT_ACTIVE_PROCESS != 0 || info.JobMemoryLimit != 256<<20 {
		t.Fatalf("limits %+v", info)
	}
	d := defaultTreeLimits()
	if phys := physicalMemory(); phys == 0 || d.memory != jobMemoryLimit(phys) {
		t.Fatalf("defaults %+v (physical %d)", d, phys)
	}
}

func TestFinishedWindowsShellHasNoLeftovers(t *testing.T) {
	for i := 0; i < 5; i++ {
		tree, exited := startTree(t, "cmd", "/d", "/c", "echo done")
		<-exited
		n, _ := activeProcesses(tree.sys.job)
		pids, _ := jobPids(tree.sys.job, int(n))
		t.Logf("after Wait: active=%d pids=%v leader=%d", n, pids, tree.pid)
		for _, pid := range pids {
			h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
			if err != nil {
				continue
			}
			var code uint32
			_ = windows.GetExitCodeProcess(h, &code)
			name := make([]uint16, 1024)
			size := uint32(len(name))
			_ = windows.QueryFullProcessImageName(h, 0, &name[0], &size)
			t.Logf("pid=%d exit=%d image=%s", pid, code, windows.UTF16ToString(name[:size]))
			_ = windows.CloseHandle(h)
		}
		if left := leftovers(tree); left != "" {
			t.Errorf("finished shell: %s", left)
		}
	}
}

// Beyond the job's memory limit an allocation fails inside the job (PowerShell: OutOfMemoryException, exit 1) instead
// of taking the machine's memory. Control first: with no limit the same 1 GiB allocation succeeds.
func TestJobMemoryLimitFailsTheAllocation(t *testing.T) {
	run := func(l treeLimits) (int, string) {
		withLimits(t, l)
		cmd := exec.Command("powershell", "-NoProfile", "-NonInteractive", "-Command", "$ErrorActionPreference = 'Stop'; $a = New-Object byte[] (1024*1024*1024); Write-Output allocated")
		var out bytes.Buffer
		cmd.Stdout, cmd.Stderr = &out, &out
		detach(cmd)
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		tree, err := newProcTree(cmd)
		if err != nil {
			t.Fatal(err)
		}
		code, _ := exitOf(cmd.Wait())
		tree.release()
		return code, out.String()
	}
	if code, out := run(treeLimits{}); code != 0 || !strings.Contains(out, "allocated") {
		t.Fatalf("without a limit: exit %d %q", code, out)
	}
	if code, out := run(treeLimits{memory: 512 << 20}); code == 0 || strings.Contains(out, "allocated") || !strings.Contains(out, "OutOfMemoryException") {
		t.Fatalf("with a 512 MiB limit: exit %d %q", code, out)
	}
}

// jobPIDList mirrors JOBOBJECT_BASIC_PROCESS_ID_LIST for up to 256 processes.
type jobPIDList struct {
	NumberOfAssignedProcesses uint32
	NumberOfProcessIdsInList  uint32
	ProcessIdList             [256]uintptr
}

func pidsOfJob(t *testing.T, job windows.Handle) []uint32 {
	t.Helper()
	var list jobPIDList
	if err := windows.QueryInformationJobObject(job, windows.JobObjectBasicProcessIdList, uintptr(unsafe.Pointer(&list)), uint32(unsafe.Sizeof(list)), nil); err != nil {
		t.Fatal(err)
	}
	var pids []uint32
	for i := uint32(0); i < list.NumberOfProcessIdsInList; i++ {
		pids = append(pids, uint32(list.ProcessIdList[i]))
	}
	return pids
}

// imageName is the executable behind a pid, for the log.
func imageName(pid uint32) string {
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil {
		return "?"
	}
	defer windows.CloseHandle(h)
	var buf [windows.MAX_PATH]uint16
	size := uint32(len(buf))
	if err := windows.QueryFullProcessImageName(h, 0, &buf[0], &size); err != nil {
		return "?"
	}
	return windows.UTF16ToString(buf[:size])
}

// The shell exits and leaves a ping behind (`start /b` may keep a helper process with it): leftovers counts them,
// release keeps the job handle open (they go on), and the moment that handle closes — as it does when this program
// exits — KILL_ON_JOB_CLOSE ends every one of them.
func TestLeftoverEndsWhenTheJobHandleCloses(t *testing.T) {
	tree, exited := startTree(t, "cmd", "/d", "/c", "start /b ping -n 60 127.0.0.1")
	select {
	case <-exited:
	case <-time.After(10 * time.Second):
		t.Fatal("cmd did not exit")
	}
	waitActive(t, tree, time.Now().Add(5*time.Second), func(n uint32) bool { return n >= 1 })
	time.Sleep(500 * time.Millisecond) // let a transient helper of `start` go
	n, err := activeProcesses(tree.sys.job)
	if err != nil || n < 1 {
		t.Fatalf("%d live process(es) (%v)", n, err)
	}
	if got, want := leftovers(tree), fmt.Sprintf(", %d process(es) left running — they end when this program exits", n); got != want {
		t.Fatalf("leftovers %q, want %q", got, want)
	}
	pids := pidsOfJob(t, tree.sys.job)
	if len(pids) != int(n) {
		t.Fatalf("pids %v, want %d", pids, n)
	}
	var handles []windows.Handle
	for _, pid := range pids {
		if int(pid) == tree.pid {
			t.Fatalf("the leader %d is still in the job", pid)
		}
		t.Logf("left behind: pid %d %s", pid, imageName(pid))
		h, err := windows.OpenProcess(windows.SYNCHRONIZE|windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
		if err != nil {
			t.Fatal(err)
		}
		defer windows.CloseHandle(h)
		handles = append(handles, h)
	}
	tree.release() // runJob is done with the tree: the pin goes, the job handle stays for what is left
	if !tree.closed {
		t.Fatal("tree still open after release")
	}
	if left, err := activeProcesses(tree.sys.job); err != nil || left != n {
		t.Fatalf("after release: %d live process(es) (%v), want %d", left, err, n)
	}
	for _, h := range handles {
		if ev, _ := windows.WaitForSingleObject(h, 500); ev != uint32(windows.WAIT_TIMEOUT) {
			t.Fatalf("a leftover did not survive the release (wait %#x)", ev)
		}
	}
	if err := windows.CloseHandle(tree.sys.job); err != nil {
		t.Fatal(err)
	}
	for _, h := range handles {
		if ev, _ := windows.WaitForSingleObject(h, 5000); ev != windows.WAIT_OBJECT_0 {
			t.Fatalf("a leftover outlived the job handle (wait %#x)", ev)
		}
	}
}

// A job that ends with nothing left behind: no note, and the handles go with release.
func TestNoLeftoverNoNote(t *testing.T) {
	tree, exited := startTree(t, "cmd", "/d", "/c", "echo done")
	select {
	case <-exited:
	case <-time.After(10 * time.Second):
		t.Fatal("cmd did not exit")
	}
	waitActive(t, tree, time.Now().Add(5*time.Second), func(n uint32) bool { return n == 0 })
	if got := leftovers(tree); got != "" {
		t.Fatalf("leftovers %q", got)
	}
}

// The job's shells come from System32, not from the job's working directory: a powershell.exe and a chcp.com planted in
// `--cwd` (copies of cmd.exe here) are not what runs, so the output is PowerShell's and the exit code is the script's.
func TestShellsComeFromSystem32NotTheJobCwd(t *testing.T) {
	cwd := t.TempDir()
	exe, err := os.ReadFile(systemDirectory() + `\cmd.exe`)
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"powershell.exe", "chcp.com"} {
		if err := os.WriteFile(filepath.Join(cwd, name), exe, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	fs := newFakeStudio()
	_, fr := runOne(t, fs, &JobSpec{ID: "w9", Script: "Write-Output REAL\nexit 7\n", Cwd: cwd, TimeoutMs: 60000})
	if got := frameTypes(fr); got != "start,exit,done" || fr[1]["code"] != float64(7) {
		t.Fatalf("frames %s %+v", got, fr)
	}
	if out := fs.outOf("w9/out"); out != "REAL\r\n" {
		t.Fatalf("stdout %q", out)
	}
}
