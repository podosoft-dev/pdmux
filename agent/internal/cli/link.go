// `pdmux-agent link install|remove|status` and what the running link does for
// itself. The plan is link_plan.go; this file applies it.
package cli

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/config"
	agentnet "github.com/podosoft-dev/pdmux/agent/internal/net"
	"github.com/podosoft-dev/pdmux/agent/internal/state"
)

const linkHelp = "Usage: pdmux-agent link install|remove|status --config <file> [--name <instance>] [--json]\n"

// Files the link keeps in its own state directory.
const (
	linkPIDFile     = "link.pid"
	linkSessionFile = "link-session.json"
	linkServiceFile = "service.json"
)

// The server's refusal that means "this link was revoked" (DELETE /desktop/link,
// a newer link for the row, the desktop signing out, the row deleted). Only a
// server that knows about links sends either answer; the API names them in
// apps/api/src/desktop/desktop-links.ts. They are not in the generated protocol
// constants because the hello/close contract is not changed for the link.
const (
	// linkRevokedClose and linkRevokedCloseReason end a live socket.
	linkRevokedClose       = 4005
	linkRevokedCloseReason = "desktop link revoked"
	// linkRevokedStatus and linkRevokedCode answer a reconnect with the revoked
	// token: the upgrade is refused with this status and the error envelope's
	// code. Both are required: a 410 from a proxy says something else.
	linkRevokedStatus = 410
	linkRevokedCode   = "DESKTOP_LINK_REVOKED"
)

// LinkRevoked decides whether the server said this link was revoked.
//
// ⚠ THE ONLY PLACE THAT DECIDES IT, and the only thing that removes the link's
// service. Everything else is retried: a network error, a timeout, a 5xx (503
// while the database starts), a proxy page, a normal close, a server shutting
// down (1001), a slot taken by another connection (4000), a disabled host
// (4002), an ordinary token revoked (4003), a deleted host (4004) and a 401 for
// an unknown token. Those are answers an older server or a restart also gives;
// removing the service on any of them would leave a signed-in desktop silently
// unreachable until the app runs again.
func LinkRevoked(end agentnet.End) bool {
	if end.CloseCode == linkRevokedClose {
		return end.CloseReason == linkRevokedCloseReason
	}
	if end.HTTPStatus != linkRevokedStatus {
		return false
	}
	var envelope struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	if err := json.Unmarshal([]byte(end.HTTPBody), &envelope); err != nil {
		return false
	}
	return envelope.Error.Code == linkRevokedCode
}

// LinkSystem is what applying a plan touches outside the filesystem. Every
// field is injectable so a spec records the sequence instead of running it.
type LinkSystem struct {
	// Run runs one command and returns its combined output.
	Run func(argv []string) (string, error)
	// StartDetached starts a process outside this one's group and returns its pid.
	StartDetached func(argv []string) (int, error)
	// Alive reports whether pid is a running copy of binary.
	Alive func(pid int, binary string) bool
	// Stop ends pid, and only pid.
	Stop  func(pid int) error
	Sleep func(time.Duration)
}

// DefaultLinkSystem acts on this machine.
func DefaultLinkSystem() LinkSystem {
	return LinkSystem{
		Run: func(argv []string) (string, error) {
			command := exec.Command(argv[0], argv[1:]...)
			// `systemctl --user` finds the user manager through XDG_RUNTIME_DIR,
			// which a shell without a login session (ssh with a command, cron)
			// does not have; it then fails with "No medium found".
			if runtime.GOOS == "linux" && os.Getenv("XDG_RUNTIME_DIR") == "" {
				command.Env = append(os.Environ(), "XDG_RUNTIME_DIR=/run/user/"+strconv.Itoa(os.Getuid()))
			}
			output, err := command.CombinedOutput()
			return string(output), err
		},
		StartDetached: startDetached,
		Alive:         linkProcessAlive,
		Stop: func(pid int) error {
			process, err := os.FindProcess(pid)
			if err != nil {
				return err
			}
			return process.Kill()
		},
		Sleep: time.Sleep,
	}
}

// LinkStatus is what `link status --json` prints.
type LinkStatus struct {
	Installed bool `json:"installed"`
	Running   bool `json:"running"`
	Connected bool `json:"connected"`
}

type linkResult struct {
	Installed bool   `json:"installed"`
	Running   bool   `json:"running"`
	Service   string `json:"service"`
	Binary    string `json:"binary"`
}

type linkArgs struct {
	action, config, name string
	json                 bool
}

func parseLinkArgs(argv []string) (linkArgs, bool) {
	var parsed linkArgs
	if len(argv) == 0 {
		return parsed, false
	}
	parsed.action = argv[0]
	for i := 1; i < len(argv); i++ {
		switch argv[i] {
		case "--json":
			parsed.json = true
		case "--config", "--name":
			flag := argv[i]
			i++
			if i >= len(argv) {
				return parsed, false
			}
			if flag == "--config" {
				parsed.config = argv[i]
			} else {
				parsed.name = argv[i]
			}
		default:
			return parsed, false
		}
	}
	switch parsed.action {
	case "install", "remove", "status":
	default:
		return parsed, false
	}
	return parsed, parsed.config != ""
}

func commandLink(argv []string, deps Deps) int {
	parsed, ok := parseLinkArgs(argv)
	if !ok {
		fmt.Fprint(deps.Stderr, linkHelp)
		return exitRefused
	}
	configPath, err := filepath.Abs(parsed.config)
	if err != nil {
		fmt.Fprintf(deps.Stderr, "Refusing the link: %v\n", err)
		return exitRefused
	}
	plan, err := PlanLink(LinkInput{
		ConfigPath: configPath, Name: parsed.name, Home: deps.Home, UID: currentUID(),
		GOOS: linkGOOS(deps), Env: deps.Env,
	})
	if err != nil {
		fmt.Fprintf(deps.Stderr, "Refusing the link: %v\n", err)
		return exitRefused
	}
	system := DefaultLinkSystem()
	if deps.LinkSystem != nil {
		system = *deps.LinkSystem
	}
	switch parsed.action {
	case "install":
		if problem := linkConfigProblem(configPath); problem != "" {
			fmt.Fprintf(deps.Stderr, "Refusing to install the link: %s\n", problem)
			return exitRefused
		}
		result, err := InstallLink(plan, parsed.name, deps.Executable, system)
		writeJSONLine(deps.Stdout, result)
		if err != nil {
			fmt.Fprintf(deps.Stderr, "Link install failed: %v\n", err)
			return exitFailed
		}
		if !result.Running {
			return exitFailed
		}
		return exitOK
	case "remove":
		if err := RemoveLink(plan, system, false); err != nil {
			writeJSONLine(deps.Stdout, linkResult{Installed: true, Service: plan.Service, Binary: plan.Binary})
			fmt.Fprintf(deps.Stderr, "Link remove failed: %v\n", err)
			return exitFailed
		}
		writeJSONLine(deps.Stdout, linkResult{Service: plan.Service, Binary: plan.Binary})
		return exitOK
	default:
		status := ReadLinkStatus(plan, system)
		if parsed.json {
			writeJSONLine(deps.Stdout, status)
		} else {
			fmt.Fprintf(deps.Stdout, "service %s: installed=%t running=%t connected=%t\n", plan.Service, status.Installed, status.Running, status.Connected)
		}
		return exitOK
	}
}

func linkGOOS(deps Deps) string {
	if deps.GOOS != "" {
		return deps.GOOS
	}
	return runtime.GOOS
}

func currentUID() string {
	if account, err := user.Current(); err == nil {
		return account.Uid
	}
	return strconv.Itoa(os.Getuid())
}

func writeJSONLine(out io.Writer, value any) {
	encoded, _ := json.Marshal(value)
	fmt.Fprintln(out, string(encoded))
}

// linkConfigProblem reads the config file alone (no flag or environment layer)
// and says what keeps it from being a link's. It never prints the token.
func linkConfigProblem(configPath string) string {
	resolved := config.Resolve(config.Input{Env: map[string]string{}, Candidates: []string{configPath}})
	switch {
	case resolved.ConfigPath == "":
		return "cannot read " + configPath + " " + strings.Join(resolved.Warnings, "; ")
	case resolved.Server == "" || resolved.Token == "":
		return configPath + " has no server or token"
	case resolved.Role != config.RoleLink:
		return configPath + ` must say "role": "link"`
	}
	return ""
}

// InstallLink copies the binary, writes the service definition and starts it.
// Running it again upgrades in place: the service restarts, the engine and the
// programs in it do not.
func InstallLink(plan LinkPlan, name, source string, system LinkSystem) (linkResult, error) {
	result := linkResult{Service: plan.Service, Binary: plan.Binary}
	if err := runLinkSteps(plan, plan.BeforeInstall, system); err != nil {
		return result, err
	}
	if err := os.MkdirAll(plan.StateDir, state.DirMode); err != nil {
		return result, err
	}
	if err := copyLinkBinary(source, plan.Binary); err != nil {
		return result, fmt.Errorf("copy the binary: %w", err)
	}
	record, _ := json.Marshal(map[string]string{"name": name})
	if err := os.WriteFile(filepath.Join(plan.StateDir, linkServiceFile), record, state.FileMode); err != nil {
		return result, err
	}
	if plan.Platform != LinkWindows {
		if err := os.MkdirAll(filepath.Dir(plan.Definition), unitDirMode); err != nil {
			return result, err
		}
		if err := writeFileAtomic(plan.Definition, []byte(plan.Content), unitMode); err != nil {
			return result, err
		}
	}
	if err := runLinkSteps(plan, plan.Install, system); err != nil {
		return result, err
	}
	result.Installed = true
	for attempt := 0; attempt < 20; attempt++ {
		if linkRunning(plan, system) {
			result.Running = true
			break
		}
		system.Sleep(250 * time.Millisecond)
	}
	return result, nil
}

// RemoveLink stops the service, removes its definition, the binary copy and the
// link's state. Engines that still run programs are not touched. Idempotent.
//
// self is true inside the running link, after the server revoked it: the steps
// that would end this process run last.
func RemoveLink(plan LinkPlan, system LinkSystem, self bool) error {
	before, after := plan.BeforeRemove, plan.AfterRemove
	if self {
		before, after = plan.BeforeSelfRemove, plan.AfterSelfRemove
	}
	if err := runLinkSteps(plan, before, system); err != nil {
		return err
	}
	if plan.Platform != LinkWindows {
		if err := os.Remove(plan.Definition); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	if err := removeLinkBinary(plan.Binary, self && plan.Platform == LinkWindows, system); err != nil {
		return err
	}
	if !self {
		// Inside the running link the directory is still in use (its log store);
		// the next install or remove from outside clears what is left.
		if err := os.RemoveAll(plan.StateDir); err != nil {
			return err
		}
	}
	return runLinkSteps(plan, after, system)
}

func removeLinkBinary(binary string, running bool, system LinkSystem) error {
	_ = os.Remove(binary + ".old")
	if running {
		// Windows cannot delete a running executable, but can rename it.
		if err := os.Rename(binary, binary+".old"); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		return nil
	}
	var err error
	for attempt := 0; attempt < 10; attempt++ {
		err = os.Remove(binary)
		if err == nil || errors.Is(err, os.ErrNotExist) {
			return nil
		}
		// A process that was just stopped can hold the file for a moment.
		system.Sleep(200 * time.Millisecond)
	}
	return err
}

func runLinkSteps(plan LinkPlan, steps []LinkStep, system LinkSystem) error {
	for _, step := range steps {
		var err error
		for attempt := 0; attempt <= step.Retries; attempt++ {
			if attempt > 0 {
				system.Sleep(time.Second)
			}
			err = runLinkStep(plan, step, system)
			if err == nil {
				break
			}
		}
		if err != nil && !step.Ignore {
			return err
		}
	}
	return nil
}

func runLinkStep(plan LinkPlan, step LinkStep, system LinkSystem) error {
	switch step.Kind {
	case StepRun:
		output, err := system.Run(step.Argv)
		if err != nil {
			return fmt.Errorf("%s: %v: %s", strings.Join(step.Argv[:min(len(step.Argv), 3)], " "), err, strings.TrimSpace(output))
		}
		return nil
	case StepStopPID:
		pid := readLinkPID(plan.StateDir)
		if pid == 0 || !system.Alive(pid, plan.Binary) {
			return nil
		}
		if err := system.Stop(pid); err != nil {
			return err
		}
		for attempt := 0; attempt < 20 && system.Alive(pid, plan.Binary); attempt++ {
			system.Sleep(100 * time.Millisecond)
		}
		return nil
	case StepStartDetached:
		_, err := system.StartDetached(step.Argv)
		return err
	default:
		return fmt.Errorf("unknown link step %q", step.Kind)
	}
}

func linkRunning(plan LinkPlan, system LinkSystem) bool {
	switch plan.Platform {
	case LinkWindows:
		pid := readLinkPID(plan.StateDir)
		return pid != 0 && system.Alive(pid, plan.Binary)
	case LinkLaunchd:
		output, err := system.Run(plan.Running)
		return err == nil && strings.Contains(output, "state = running")
	default:
		_, err := system.Run(plan.Running)
		return err == nil
	}
}

// ReadLinkStatus answers `link status`.
//
// connected is "the server accepted this link since it last lost a connection":
// link.json's last welcome is later than the last session end the link wrote.
func ReadLinkStatus(plan LinkPlan, system LinkSystem) LinkStatus {
	var status LinkStatus
	_, binaryErr := os.Stat(plan.Binary)
	if plan.Platform == LinkWindows {
		output, err := system.Run([]string{"reg", "query", linkRunKey, "/v", plan.Service})
		status.Installed = err == nil && strings.Contains(output, plan.Service) && binaryErr == nil
	} else {
		_, err := os.Stat(plan.Definition)
		status.Installed = err == nil && binaryErr == nil
	}
	status.Running = status.Installed && linkRunning(plan, system)
	if status.Running {
		link, ok, _ := state.ReadLink(plan.StateDir)
		ended := readLinkSessionEnd(plan.StateDir)
		// link.json keeps seconds; the marker keeps milliseconds.
		status.Connected = ok && link.LastConnectedAt > 0 && link.LastConnectedAt >= ended/1000
	}
	return status
}

// copyLinkBinary puts source at destination atomically, and not at all when
// the bytes are already there (an app start reconciles every time).
func copyLinkBinary(source, destination string) error {
	data, err := os.ReadFile(source)
	if err != nil {
		return err
	}
	if existing, err := os.ReadFile(destination); err == nil && sha256.Sum256(existing) == sha256.Sum256(data) {
		return nil
	}
	_ = os.Remove(destination + ".old")
	if err := writeFileAtomic(destination, data, 0o755); err != nil && runtime.GOOS == "windows" {
		// A binary a stopped link still holds: move it aside, then retry.
		if renameErr := os.Rename(destination, destination+".old"); renameErr != nil {
			return err
		}
		return writeFileAtomic(destination, data, 0o755)
	} else if err != nil {
		return err
	}
	return nil
}

func writeFileAtomic(destination string, data []byte, mode os.FileMode) error {
	file, err := os.CreateTemp(filepath.Dir(destination), ".pdmux-link-")
	if err != nil {
		return err
	}
	temporary := file.Name()
	defer os.Remove(temporary)
	if _, err := io.Copy(file, bytes.NewReader(data)); err != nil {
		file.Close()
		return err
	}
	if err := file.Chmod(mode); err != nil && runtime.GOOS != "windows" {
		file.Close()
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	return os.Rename(temporary, destination)
}

func readLinkPID(stateDir string) int {
	data, err := os.ReadFile(filepath.Join(stateDir, linkPIDFile))
	if err != nil {
		return 0
	}
	pid, _ := strconv.Atoi(strings.TrimSpace(string(data)))
	return pid
}

func readLinkSessionEnd(stateDir string) int64 {
	data, err := os.ReadFile(filepath.Join(stateDir, linkSessionFile))
	if err != nil {
		return 0
	}
	var record struct {
		EndedAt int64 `json:"endedAt"`
	}
	_ = json.Unmarshal(data, &record)
	return record.EndedAt
}

// LinkRuntime is what a running link does for itself. The daemon builds one
// when its config says `"role": "link"`.
type LinkRuntime struct {
	plan   LinkPlan
	system LinkSystem
}

// PrepareLinkRuntime records this process for `link status` and returns the
// runtime the daemon calls when a session ends.
func PrepareLinkRuntime(configPath string) (*LinkRuntime, error) {
	stateDir := LinkStateDir(configPath)
	if err := os.MkdirAll(stateDir, state.DirMode); err != nil {
		return nil, err
	}
	name := ""
	if data, err := os.ReadFile(filepath.Join(stateDir, linkServiceFile)); err == nil {
		var record struct {
			Name string `json:"name"`
		}
		_ = json.Unmarshal(data, &record)
		name = record.Name
	}
	home, _ := os.UserHomeDir()
	plan, err := PlanLink(LinkInput{ConfigPath: configPath, Name: name, Home: home, UID: currentUID(), GOOS: runtime.GOOS})
	if err != nil {
		return nil, err
	}
	runtimeState := &LinkRuntime{plan: plan, system: DefaultLinkSystem()}
	if err := os.WriteFile(filepath.Join(stateDir, linkPIDFile), []byte(strconv.Itoa(os.Getpid())+"\n"), state.FileMode); err != nil {
		return nil, err
	}
	runtimeState.MarkEnded(time.Now())
	return runtimeState, nil
}

// MarkEnded records that this link has no accepted connection since at.
func (r *LinkRuntime) MarkEnded(at time.Time) {
	record, _ := json.Marshal(map[string]int64{"endedAt": at.UnixMilli()})
	_ = os.WriteFile(filepath.Join(r.plan.StateDir, linkSessionFile), record, state.FileMode)
}

// RemoveSelf removes this link's service from inside it, after the server
// revoked the link. The caller then ends the process.
func (r *LinkRuntime) RemoveSelf() error {
	return RemoveLink(r.plan, r.system, true)
}
