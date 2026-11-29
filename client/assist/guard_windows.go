//go:build windows

package main

import (
	"unsafe"

	"golang.org/x/sys/windows"
)

// The guard on Windows reads the job's job object: how many processes are in it, and their private bytes (the commit
// charge the job object's memory limit counts).

// winWatch holds its own handle on the job object, a duplicate of runJob's. The job object — and with
// KILL_ON_JOB_CLOSE everything in it — lives while one handle is open, so the guard still sees and can stop what the
// shell left running after runJob is done; once it is empty, release drops the handle.
type winWatch struct{ job windows.Handle }

func watchOf(t *procTree) watch {
	if t == nil || t.sys.job == 0 {
		return nil
	}
	cur := windows.CurrentProcess()
	var dup windows.Handle
	if err := windows.DuplicateHandle(cur, t.sys.job, cur, &dup, 0, false, windows.DUPLICATE_SAME_ACCESS); err != nil {
		return nil
	}
	t.sys.watched = true // watchOf runs before runJob exposes the tree to cancellation.
	return &winWatch{job: dup}
}

func (w *winWatch) sample() (treeUse, bool) {
	n, err := activeProcesses(w.job)
	if err != nil {
		return treeUse{}, false
	}
	u := treeUse{procs: int(n)}
	pids, ok := jobPids(w.job, int(n))
	if !ok {
		return treeUse{}, false
	}
	for _, pid := range pids {
		u.mem += privateBytes(pid)
	}
	return u, true
}

func (w *winWatch) kill() { _ = windows.TerminateJobObject(w.job, 1) }

func (w *winWatch) release() { _ = windows.CloseHandle(w.job) }

// jobPids lists the processes in the job (JOBOBJECT_BASIC_PROCESS_ID_LIST: two counts, then the ids).
func jobPids(job windows.Handle, hint int) ([]uint32, bool) {
	n := hint + 64
	ptr := int(unsafe.Sizeof(uintptr(0)))
	for attempt := 0; attempt < 3; attempt++ {
		buf := make([]byte, 8+n*ptr)
		err := windows.QueryInformationJobObject(job, windows.JobObjectBasicProcessIdList, uintptr(unsafe.Pointer(&buf[0])), uint32(len(buf)), nil)
		if err == windows.ERROR_MORE_DATA {
			n = max(n*2, int(*(*uint32)(unsafe.Pointer(&buf[0])))+64)
			continue
		}
		if err != nil {
			return nil, false
		}
		listed := int(*(*uint32)(unsafe.Pointer(&buf[4])))
		out := make([]uint32, 0, listed)
		for i := 0; i < listed && i < n; i++ {
			out = append(out, uint32(*(*uintptr)(unsafe.Pointer(&buf[8+i*ptr]))))
		}
		return out, true
	}
	return nil, false // Do not turn an incomplete sample into zero memory.
}

// processMemoryCountersEx mirrors PROCESS_MEMORY_COUNTERS_EX.
type processMemoryCountersEx struct {
	Cb                         uint32
	PageFaultCount             uint32
	PeakWorkingSetSize         uintptr
	WorkingSetSize             uintptr
	QuotaPeakPagedPoolUsage    uintptr
	QuotaPagedPoolUsage        uintptr
	QuotaPeakNonPagedPoolUsage uintptr
	QuotaNonPagedPoolUsage     uintptr
	PagefileUsage              uintptr
	PeakPagefileUsage          uintptr
	PrivateUsage               uintptr
}

var procGetProcessMemoryInfo = windows.NewLazySystemDLL("kernel32.dll").NewProc("K32GetProcessMemoryInfo")

// privateBytes is a process's commit charge, 0 when it is gone or will not say.
func privateBytes(pid uint32) uint64 {
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil {
		return 0
	}
	defer windows.CloseHandle(h)
	var c processMemoryCountersEx
	c.Cb = uint32(unsafe.Sizeof(c))
	if r, _, _ := procGetProcessMemoryInfo.Call(uintptr(h), uintptr(unsafe.Pointer(&c)), uintptr(c.Cb)); r == 0 {
		return 0
	}
	return uint64(c.PrivateUsage)
}

// machineMemory is the machine's physical memory and how much of it is free.
func machineMemory() (total, avail uint64, ok bool) {
	var ms memoryStatusEx
	ms.Length = uint32(unsafe.Sizeof(ms))
	if r, _, _ := procGlobalMemoryStatusEx.Call(uintptr(unsafe.Pointer(&ms))); r == 0 || ms.TotalPhys == 0 {
		return 0, 0, false
	}
	return ms.TotalPhys, ms.AvailPhys, true
}
