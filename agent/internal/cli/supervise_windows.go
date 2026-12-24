package cli

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// lockSupervisor keeps the pid file open for writing, which no second supervisor can then
// do. The system lets go of it however this process ends.
func lockSupervisor(path string) (release func(), err error) {
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return nil, err
	}
	handle, err := windows.CreateFile(name, windows.GENERIC_WRITE, windows.FILE_SHARE_READ, nil, windows.CREATE_ALWAYS, windows.FILE_ATTRIBUTE_NORMAL, 0)
	if err != nil {
		return nil, err
	}
	file := os.NewFile(uintptr(handle), path)
	if _, err := fmt.Fprintln(file, os.Getpid()); err != nil {
		file.Close()
		return nil, err
	}
	return func() { file.Close() }, nil
}

// agentStarter starts the agent and waits for it to end.
//
// ⚠ THE AGENT ENDS WITH THE SUPERVISOR, AND THE SESSIONS DO NOT. The agent is put in a job
// that ends it when the supervisor is gone, however that happened: an agent left behind
// would compete with the next one for the host's connection. What the agent starts is let
// out of the job (silent breakaway), so the session engine and its shells stay.
func agentStarter(args superviseArgs, output io.Writer) (func(context.Context) error, error) {
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return nil, fmt.Errorf("cannot create a job: %w", err)
	}
	limits := windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION{}
	limits.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | windows.JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK
	if _, err := windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation, uintptr(unsafe.Pointer(&limits)), uint32(unsafe.Sizeof(limits))); err != nil {
		return nil, fmt.Errorf("cannot set up the job: %w", err)
	}
	return func(ctx context.Context) error {
		command := exec.CommandContext(ctx, args.exec, "run", "--config", args.config)
		command.Env = superviseEnv(os.Environ(), args.state)
		command.Stdout, command.Stderr = output, output
		// A console of its own that nobody sees: without one, each program the agent starts
		// would open a window.
		command.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: windows.CREATE_NO_WINDOW | windows.CREATE_NEW_PROCESS_GROUP}
		command.WaitDelay = 5 * time.Second
		if err := command.Start(); err != nil {
			return err
		}
		if err := assignToJob(job, command.Process.Pid); err != nil {
			_ = command.Process.Kill()
			_ = command.Wait()
			return err
		}
		return command.Wait()
	}, nil
}

func assignToJob(job windows.Handle, pid int) error {
	process, err := windows.OpenProcess(windows.PROCESS_SET_QUOTA|windows.PROCESS_TERMINATE, false, uint32(pid))
	if err != nil {
		return err
	}
	defer windows.CloseHandle(process)
	return windows.AssignProcessToJobObject(job, process)
}

// defaultWindowsSystem acts on this machine.
func defaultWindowsSystem() WindowsSystem {
	return WindowsSystem{
		Elevated: func() bool { return windows.GetCurrentProcessToken().IsElevated() },
		AccountSID: func() (string, error) {
			account, err := windows.GetCurrentProcessToken().GetTokenUser()
			if err != nil {
				return "", err
			}
			return account.User.Sid.String(), nil
		},
		Tasks: func(argv ...string) (string, error) {
			// By its full path: a program of that name on PATH would run with the rights
			// this install has.
			command := exec.Command(filepath.Join(systemDirectory(), "schtasks.exe"), argv...)
			command.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
			out, err := command.CombinedOutput()
			return string(out), err
		},
		TaskExists: func(name string) bool {
			// The definitions are files. One this account may not open is still there.
			_, err := os.Lstat(filepath.Join(systemDirectory(), "Tasks", name))
			return !errors.Is(err, os.ErrNotExist)
		},
		CanChangeTask: func(name string) bool {
			// The file of a definition has the rights of the task. Nothing is written.
			file, err := os.OpenFile(filepath.Join(systemDirectory(), "Tasks", name), os.O_WRONLY, 0)
			if err != nil {
				return false
			}
			file.Close()
			return true
		},
		Alive: linkProcessAlive,
		CanStop: func(pid int) bool {
			handle, err := windows.OpenProcess(windows.PROCESS_TERMINATE, false, uint32(pid))
			if err != nil {
				return false
			}
			windows.CloseHandle(handle)
			return true
		},
		Stop: func(pid int) error {
			process, err := os.FindProcess(pid)
			if err != nil {
				return err
			}
			defer process.Release()
			return process.Kill()
		},
		RunsFrom:    processRunsFrom,
		RemoveLater: removeLater,
		Sleep:       time.Sleep,
	}
}

func systemDirectory() string {
	directory, err := windows.GetSystemDirectory()
	if err != nil {
		return `C:\Windows\System32`
	}
	return directory
}

// processRunsFrom reports whether a process runs a program that is somewhere in dir.
func processRunsFrom(dir string) bool {
	snapshot, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return true
	}
	defer windows.CloseHandle(snapshot)
	prefix := strings.ToLower(filepath.Clean(dir)) + `\`
	var entry windows.ProcessEntry32
	entry.Size = uint32(unsafe.Sizeof(entry))
	for err = windows.Process32First(snapshot, &entry); err == nil; err = windows.Process32Next(snapshot, &entry) {
		if image, ok := processImage(entry.ProcessID); ok && strings.HasPrefix(strings.ToLower(image), prefix) {
			return true
		}
	}
	return false
}

func processImage(pid uint32) (string, bool) {
	handle, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil {
		return "", false
	}
	defer windows.CloseHandle(handle)
	buffer := make([]uint16, windows.MAX_LONG_PATH)
	size := uint32(len(buffer))
	if windows.QueryFullProcessImageName(handle, 0, &buffer[0], &size) != nil {
		return "", false
	}
	return windows.UTF16ToString(buffer[:size]), true
}

// removeLater deletes this running program once it has ended, which Windows does not let it
// do itself: a hidden shell waits for the pid to go and deletes the file.
func removeLater(path string) error {
	command := exec.Command(filepath.Join(systemDirectory(), "WindowsPowerShell", "v1.0", "powershell.exe"), "-NoProfile", "-NonInteractive", "-Command",
		"Wait-Process -Id $env:PDMUX_REMOVE_PID -Timeout 60 -ErrorAction SilentlyContinue; Remove-Item -LiteralPath $env:PDMUX_REMOVE_PATH -Force")
	// In the environment and not in the command, where a quote in the path would be read.
	command.Env = append(os.Environ(), "PDMUX_REMOVE_PID="+strconv.Itoa(os.Getpid()), "PDMUX_REMOVE_PATH="+path)
	command.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: windows.CREATE_NO_WINDOW | windows.CREATE_NEW_PROCESS_GROUP}
	if err := command.Start(); err != nil {
		return err
	}
	return command.Process.Release()
}
