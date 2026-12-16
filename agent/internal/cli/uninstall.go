package cli

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/podosoft-dev/pdmux/agent/internal/config"
)

// uninstallTarget is one installed agent and what `pdmux-agent uninstall` deletes of it.
type uninstallTarget struct {
	Instance
	// account is who the service runs as, home their home directory.
	account, home string
}

// commandUninstall takes an installed agent off this machine: its hooks first, because
// they call the binary, then its config file and service files. It prints the commands
// that stop the running service instead of running them, as install prints the ones that
// start it.
//
// ⚠ NOTHING IS DELETED UNTIL THE HOOKS ARE OUT. If they cannot be taken out, the config
// and the service stay, so the command can be run again.
func commandUninstall(args Args, deps Deps) int {
	roots := DefaultInstanceRoots(deps.Home)
	if deps.InstanceRoots != nil {
		roots = *deps.InstanceRoots
	}
	all := ScanInstances(InstancesInput{Roots: roots})
	var installed, chosen []Instance
	for _, row := range all {
		if row.ConfigPath == "" && row.UnitPath == "" {
			continue
		}
		installed = append(installed, row)
		if (args.Instance == "" || row.Name == args.Instance) && (!args.User || row.User) {
			chosen = append(chosen, row)
		}
	}
	if len(chosen) != 1 {
		if len(chosen) == 0 {
			fmt.Fprintln(deps.Stderr, "No such agent is installed here.")
		} else {
			fmt.Fprintln(deps.Stderr, "More than one agent is installed here; say which with --user or --instance <name>.")
		}
		if len(installed) > 0 {
			fmt.Fprintf(deps.Stderr, "\n%s\n", FormatInstances(installed))
		}
		return exitRefused
	}
	target := uninstallTarget{Instance: chosen[0], account: deps.Username, home: deps.Home}
	if !target.User {
		target.account = unitAccount(target.UnitPath)
		if target.account == "" {
			target.account = "root"
		}
		if home, ok := deps.AccountHome(target.account); ok {
			target.home = home
		} else {
			target.home = ""
		}
	}
	files := target.files()
	for _, file := range files {
		if !mayWrite(filepath.Dir(file)) {
			fmt.Fprintf(deps.Stderr, "Cannot delete %s as this user, so nothing was changed. Run it again with sudo.\n", file)
			return exitFailed
		}
	}
	// The hooks are the account's: another agent of it goes on using them.
	var shares []string
	for _, row := range installed {
		if row.ConfigPath == target.ConfigPath && row.UnitPath == target.UnitPath {
			continue
		}
		account := deps.Username
		if !row.User {
			account = unitAccount(row.UnitPath)
		}
		if account == target.account {
			shares = append(shares, row.Label())
		}
	}
	would := ""
	if args.DryRun {
		would = "[dry-run] would have: "
	}
	switch {
	case len(shares) > 0:
		fmt.Fprintf(deps.Stdout, "%sleft the AI CLI hooks: another agent of this account uses them (%s)\n", would, strings.Join(shares, ", "))
	case target.home == "":
		fmt.Fprintf(deps.Stderr, "Cannot find the home directory of %s, so its hooks cannot be taken out and nothing was changed.\n", target.account)
		return exitFailed
	default:
		argv := []string{"uninstall", "--with-agent"}
		if args.DryRun {
			argv = append(argv, "--dry-run")
		}
		code := exitFailed
		if target.account == deps.Username {
			code = commandHooks(argv, deps)
		} else {
			code = deps.RunAs(target.account, target.home, append([]string{"hooks"}, argv...))
		}
		if code != exitOK {
			fmt.Fprintln(deps.Stderr, "The hooks could not be taken out, so the agent's own files are still there. Fix what is said above and run this again.")
			return exitFailed
		}
	}
	for _, file := range files {
		if !args.DryRun {
			if err := os.Remove(file); err != nil && !errors.Is(err, os.ErrNotExist) {
				fmt.Fprintf(deps.Stderr, "Cannot delete %s: %v\n", file, err)
				return exitFailed
			}
		}
		fmt.Fprintf(deps.Stdout, "%sdeleted %s\n", would, file)
	}
	if target.Platform == PlatformSystemd && !args.DryRun {
		// Goes only when nothing else is in it: an operator's own drop-ins stay.
		_ = os.Remove(target.UnitPath + ".d")
	}
	fmt.Fprintf(deps.Stdout, "\nThe service may still be running. Stop it with:\n")
	for _, line := range target.stopCommands() {
		fmt.Fprintf(deps.Stdout, "  %s\n", line)
	}
	fmt.Fprintf(deps.Stdout, "\nLeft in place: the program itself (%s) and its state (%s).\nDelete the host in the dashboard too.\n", deps.Executable, target.StateDir)
	return exitOK
}

// files are what install wrote, the links `systemctl enable` made to it, and the drop-in
// the running agent may have added.
func (t uninstallTarget) files() []string {
	var files []string
	if t.UnitPath != "" {
		files = append(files, t.UnitPath)
		if t.Platform == PlatformSystemd {
			for _, target := range []string{"default.target.wants", "multi-user.target.wants"} {
				link := filepath.Join(filepath.Dir(t.UnitPath), target, filepath.Base(t.UnitPath))
				if info, err := os.Lstat(link); err == nil && info.Mode()&fs.ModeSymlink != 0 {
					files = append(files, link)
				}
			}
			dropIn := filepath.Join(t.UnitPath+".d", serviceDropIn)
			if _, err := os.Lstat(dropIn); err == nil {
				files = append(files, dropIn)
			}
		}
	}
	if t.ConfigPath != "" {
		files = append(files, t.ConfigPath)
	}
	return files
}

func (t uninstallTarget) stopCommands() []string {
	in := InstallInput{User: t.User, Instance: t.Name}
	if t.Platform == PlatformLaunchd {
		if t.User {
			return []string{"launchctl bootout gui/$(id -u)/" + LaunchdLabelFor(in)}
		}
		return []string{"sudo launchctl bootout system/" + LaunchdLabelFor(in)}
	}
	systemctl := "sudo systemctl"
	if t.User {
		systemctl = "systemctl --user"
	}
	return []string{systemctl + " stop " + UnitNameFor(in), systemctl + " daemon-reload"}
}

var (
	unitUserLine  = regexp.MustCompile(`(?m)^User=(\S+)\s*$`)
	plistUserLine = regexp.MustCompile(`<key>UserName</key>\s*<string>([^<]+)</string>`)
)

// unitAccount is the account a service file runs its agent as, "" when it names none.
func unitAccount(path string) string {
	text, _ := config.ReadFileOrMissing(path)
	for _, line := range []*regexp.Regexp{unitUserLine, plistUserLine} {
		if found := line.FindStringSubmatch(text); found != nil {
			return found[1]
		}
	}
	return ""
}
