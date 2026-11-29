//go:build windows

package main

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	createNoWindow  = 0x08000000
	createSuspended = 0x00000004
)

// detach: own process group (our console's Ctrl+C never reaches it), no console window of its own — the job gets a
// hidden console, whose code page powershellCommand sets to UTF-8 — and started suspended: openTreeSys lets it run only
// once it is in its job object, so nothing it starts can come before the job's limits. Keeps a CmdLine buildCommand
// already set. Every caller pairs detach with newProcTree (jobs.go runJob, the tests' startTree).
func detach(cmd *exec.Cmd) {
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	cmd.SysProcAttr.CreationFlags |= syscall.CREATE_NEW_PROCESS_GROUP | createNoWindow | createSuspended
}

// systemDirectory is System32, where cmd.exe, chcp.com and Windows PowerShell live. The job's shells are named by that
// absolute path: a bare name cmd.exe resolves in the job's working directory first (NeedCurrentDirectoryForExePath),
// and `--cwd` is the caller's directory, where a planted powershell.exe would replace the interpreter.
func systemDirectory() string {
	if d, err := windows.GetSystemDirectory(); err == nil && d != "" {
		return d
	}
	if r := os.Getenv("SystemRoot"); r != "" {
		return r + `\System32`
	}
	return `C:\Windows\System32`
}

// cmdCommand runs job.cmd with the System32 cmd.exe; chcpLine is the first line of job.cmd (the console to UTF-8),
// chcp by absolute path for the same reason as systemDirectory.
func cmdCommand(path string) *exec.Cmd {
	return exec.Command(systemDirectory()+`\cmd.exe`, "/d", "/c", path)
}

func chcpLine() string {
	return `@"` + systemDirectory() + `\chcp.com" 65001 >nul` + "\r\n"
}

// powershellCommand runs job.ps1 as `powershell -File` behind a cmd.exe that first sets the job's (hidden) console to
// UTF-8: Windows PowerShell 5.1 writes redirected output in the console code page, and only a statement inside the
// script could change that from within — which would push `param()` off the first line and shift every error line by
// one (the "数值计算" outage of 2026-10-20). cmd's exit code is powershell's, so `exit N`, a terminating error (1) and a
// normal end (0) come through as `-File` gives them. The path is quoted for cmd: a Windows path cannot contain `"`, and
// quotes keep spaces, `&`, `(`, `^` literal. Windows PowerShell 5.1 still starts with $OutputEncoding = ASCII (text
// piped into a native program); a script that needs UTF-8 there sets it itself. cmd.exe, chcp.com and powershell.exe
// are named by absolute path (systemDirectory); `/s` with the whole command in one more pair of quotes is cmd's rule
// for a command line with several quoted parts (it strips that outer pair and keeps the rest).
func powershellCommand(path string) *exec.Cmd {
	sys := systemDirectory()
	cmd := exec.Command(sys + `\cmd.exe`)
	cmd.SysProcAttr = &syscall.SysProcAttr{CmdLine: `"` + sys + `\cmd.exe" /d /s /c ""` + sys + `\chcp.com" 65001 >nul & "` + sys + `\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "` + path + `""`}
	return cmd
}

// treeLimits is what one job may use at most, enforced by its job object: the commit charge of all its processes
// together; an allocation beyond it fails inside the job. Without it, a script that starts itself without end (the
// "数值计算" outage: 436 powershell.exe, 38 GB on a 16 GB machine) takes the whole machine and this program down with
// it. The number of processes is not limited (Ethan 2026-10-21: watch the memory, do not cap the process count): the
// guard (guard.go) stops a job whose memory grows toward the machine's limit, and this cap is the hard backstop.
type treeLimits struct {
	memory uint64 // bytes; 0 = no memory limit
}

// limitsOf gives the limits of a new job: 90 % of the physical memory. A test swaps it.
var limitsOf = defaultTreeLimits

func defaultTreeLimits() treeLimits {
	var l treeLimits
	if total := physicalMemory(); total > 0 {
		l.memory = jobMemoryLimit(total)
	}
	return l
}

// memoryStatusEx mirrors MEMORYSTATUSEX (x/sys/windows has no GlobalMemoryStatusEx).
type memoryStatusEx struct {
	Length               uint32
	MemoryLoad           uint32
	TotalPhys            uint64
	AvailPhys            uint64
	TotalPageFile        uint64
	AvailPageFile        uint64
	TotalVirtual         uint64
	AvailVirtual         uint64
	AvailExtendedVirtual uint64
}

var procGlobalMemoryStatusEx = windows.NewLazySystemDLL("kernel32.dll").NewProc("GlobalMemoryStatusEx")

// physicalMemory is the machine's RAM in bytes, 0 when Windows will not say.
func physicalMemory() uint64 {
	var ms memoryStatusEx
	ms.Length = uint32(unsafe.Sizeof(ms))
	if r, _, _ := procGlobalMemoryStatusEx.Call(uintptr(unsafe.Pointer(&ms))); r == 0 {
		return 0
	}
	return ms.TotalPhys
}

// treeSys: the job object every process of the job lives in (children inherit it, even after the leader is gone) and
// a handle on the leader that keeps its pid from being reused while taskkill may still name it. job == 0: no job
// object (e.g. an old Windows refusing nested jobs) and endProcess falls back to taskkill alone, with no limits.
type treeSys struct {
	job     windows.Handle
	pin     windows.Handle
	watched bool // The guard holds a separate job handle.
}

// openTreeSys puts the leader, still suspended from detach, in its job object (assignJob) and then lets it run. It is
// resumed whether or not the job object came (without one it runs with no limits, as before, and the error says so). A
// leader that cannot be resumed would sit suspended until the timeout, so it is ended at once instead.
func openTreeSys(pid int) (treeSys, error) {
	s, err := assignJob(pid)
	if rerr := resumeProcess(uint32(pid)); rerr != nil {
		terminateLeader(s, pid)
		return s, fmt.Errorf("the job's process could not be started (%v) — ended it", rerr)
	}
	return s, err
}

// resumeProcess resumes every thread of a process started with CREATE_SUSPENDED (a new process has exactly one).
func resumeProcess(pid uint32) error {
	snap, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPTHREAD, 0)
	if err != nil {
		return fmt.Errorf("thread snapshot: %w", err)
	}
	defer windows.CloseHandle(snap)
	var te windows.ThreadEntry32
	te.Size = uint32(unsafe.Sizeof(te))
	resumed := 0
	for err = windows.Thread32First(snap, &te); err == nil; err = windows.Thread32Next(snap, &te) {
		if te.OwnerProcessID != pid {
			continue
		}
		h, oerr := windows.OpenThread(windows.THREAD_SUSPEND_RESUME, false, te.ThreadID)
		if oerr != nil {
			return fmt.Errorf("open thread %d: %w", te.ThreadID, oerr)
		}
		_, rerr := windows.ResumeThread(h)
		_ = windows.CloseHandle(h)
		if rerr != nil {
			return fmt.Errorf("resume thread %d: %w", te.ThreadID, rerr)
		}
		resumed++
	}
	if resumed == 0 {
		return errors.New("no thread of the process in the snapshot")
	}
	return nil
}

// terminateLeader ends a leader that never ran (resumeProcess failed): through the pinned handle, else a fresh one.
func terminateLeader(s treeSys, pid int) {
	h := s.pin
	if h == 0 {
		var err error
		if h, err = windows.OpenProcess(windows.PROCESS_TERMINATE, false, uint32(pid)); err != nil {
			return
		}
		defer windows.CloseHandle(h)
	}
	_ = windows.TerminateProcess(h, 1)
}

// assignJob puts the leader in a new job object, with KILL_ON_JOB_CLOSE and the limits of limitsOf. KILL_ON_JOB_CLOSE
// ends every process of the job when its last handle goes: when this program exits or crashes, the OS closes the handle
// and nothing a job started outlives it. A job whose shell exits and leaves processes behind keeps its handle open
// instead (close): they run on until this program exits (leftovers names them).
func assignJob(pid int) (treeSys, error) {
	var s treeSys
	pin, err := windows.OpenProcess(windows.PROCESS_SET_QUOTA|windows.PROCESS_TERMINATE, false, uint32(pid))
	if err != nil {
		return s, fmt.Errorf("open process %d: %w — a stop reaches the leader only, no memory limit", pid, err)
	}
	s.pin = pin
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return s, fmt.Errorf("no job object (%v) — a stop reaches less of what it starts, no memory limit", err)
	}
	limitErr := setLimits(job, limitsOf()) // the job object still ends the tree without them
	if err := windows.AssignProcessToJobObject(job, pin); err != nil {
		_ = windows.CloseHandle(job)
		return s, fmt.Errorf("no job object (%v) — a stop reaches less of what it starts, no memory limit", err)
	}
	s.job = job
	if limitErr != nil {
		return s, fmt.Errorf("job limits not set (%v) — the job has no memory limit and outlives this program", limitErr)
	}
	return s, nil
}

func setLimits(job windows.Handle, l treeLimits) error {
	var info windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	info.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	if l.memory > 0 {
		info.BasicLimitInformation.LimitFlags |= windows.JOB_OBJECT_LIMIT_JOB_MEMORY
		info.JobMemoryLimit = uintptr(l.memory)
	}
	_, err := windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation, uintptr(unsafe.Pointer(&info)), uint32(unsafe.Sizeof(info)))
	return err
}

// close releases runJob's handles. The guard keeps its own handle until the tree is empty.
// Without a guard handle, live background processes keep this handle until the program exits.
func (s treeSys) close() {
	if s.pin != 0 {
		_ = windows.CloseHandle(s.pin)
	}
	if s.job == 0 {
		return
	}
	if !s.watched {
		if n, err := liveJobProcesses(s.job); err != nil || n > 0 {
			return
		}
	}
	_ = windows.CloseHandle(s.job)
}

// leftovers names what the job leaves running once its shell has exited, for the job's last log line ("" when
// nothing). It runs before release, while the handles are open.
func leftovers(t *procTree) string {
	if t == nil || t.sys.job == 0 {
		return ""
	}
	n, err := liveJobProcesses(t.sys.job)
	// The hidden console can finish just after its shell. Give it a short, bounded exit window.
	for until := time.Now().Add(200 * time.Millisecond); err == nil && n > 0 && time.Now().Before(until); {
		time.Sleep(20 * time.Millisecond)
		n, err = liveJobProcesses(t.sys.job)
	}
	if err != nil || n == 0 {
		return ""
	}
	return fmt.Sprintf(", %d process(es) left running — they end when this program exits", n)
}

// Job accounting can still list an exited conhost.exe after Wait returns.
// A signaled process handle proves exit. Inaccessible processes remain counted.
func liveJobProcesses(job windows.Handle) (uint32, error) {
	n, err := activeProcesses(job)
	if err != nil || n == 0 {
		return n, err
	}
	pids, ok := jobPids(job, int(n))
	if !ok {
		return n, nil
	}
	var live uint32
	for _, pid := range pids {
		h, err := windows.OpenProcess(windows.SYNCHRONIZE, false, pid)
		if err == windows.ERROR_INVALID_PARAMETER {
			continue
		}
		if err != nil {
			live++
			continue
		}
		state, err := windows.WaitForSingleObject(h, 0)
		_ = windows.CloseHandle(h)
		if err != nil || state != windows.WAIT_OBJECT_0 {
			live++
		}
	}
	return live, nil
}

// jobAccounting mirrors JOBOBJECT_BASIC_ACCOUNTING_INFORMATION (x/sys/windows has no type for it).
type jobAccounting struct {
	TotalUserTime             int64
	TotalKernelTime           int64
	ThisPeriodTotalUserTime   int64
	ThisPeriodTotalKernelTime int64
	TotalPageFaultCount       uint32
	TotalProcesses            uint32
	ActiveProcesses           uint32
	TotalTerminatedProcesses  uint32
}

func activeProcesses(job windows.Handle) (uint32, error) {
	var info jobAccounting
	err := windows.QueryInformationJobObject(job, windows.JobObjectBasicAccountingInformation, uintptr(unsafe.Pointer(&info)), uint32(unsafe.Sizeof(info)), nil)
	return info.ActiveProcesses, err
}

// endProcess: Windows has no SIGTERM. term = `taskkill /T` (asks the tree to close), then up to 5 s until the job
// object has no live process — the leader exiting does not end the wait — then TerminateJobObject; kill =
// TerminateJobObject at once. Without a job object: taskkill alone, and `/T /F` always runs at the deadline.
// cmd.ProcessState is never read here (Wait writes it concurrently).
func endProcess(t *procTree, kind string) {
	if !t.acquire() {
		return
	}
	defer t.drop()
	if kind == "kill" {
		t.force()
		return
	}
	t.taskkill(false)
	deadline := time.Now().Add(termGrace)
	for time.Now().Before(deadline) {
		if t.sys.job != 0 {
			if n, err := activeProcesses(t.sys.job); err == nil && n == 0 {
				return
			}
		}
		time.Sleep(100 * time.Millisecond)
	}
	t.force()
}

func (t *procTree) force() {
	if t.sys.job != 0 {
		_ = windows.TerminateJobObject(t.sys.job, 1)
	} else {
		t.taskkill(true)
	}
	_ = t.proc.Kill()
}

// taskkill names the leader by pid, so only while the pin holds that pid for us.
func (t *procTree) taskkill(force bool) {
	if t.sys.pin == 0 {
		return
	}
	args := []string{"/PID", strconv.Itoa(t.pid), "/T"}
	if force {
		args = append(args, "/F")
	}
	k := exec.Command("taskkill", args...)
	k.SysProcAttr = &syscall.SysProcAttr{CreationFlags: createNoWindow}
	_ = k.Run()
}
