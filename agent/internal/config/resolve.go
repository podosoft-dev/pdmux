// Package config resolves the agent's settings: CLI flags > environment > file.
//
// WHY THAT ORDER: the file is what `install` writes and what systemd runs with,
// the environment is how a container overrides it without a rebuild, and a flag
// is a human debugging a live host who must be able to win over both without
// editing a root-owned file first.
//
// Ported from apps/agent/src/config/resolve.ts. Absence is modelled as the empty
// string rather than a pointer: the TypeScript already treated an empty string as
// absent everywhere (`if (flag)`, and a file value had to be non-empty), so the
// Go zero value carries exactly the meaning `null` did there — and no call site
// has to nil-check a string it is about to test for emptiness anyway.
package config

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// Source records which layer a resolved value came from. `doctor` prints it, so
// an operator can see why the agent is dialling what it is dialling.
type Source string

const (
	SourceFlag    Source = "flag"
	SourceEnv     Source = "env"
	SourceFile    Source = "file"
	SourceDefault Source = "default"
)

// Environment variable names. They are part of the agent's public surface: a
// container image or a systemd drop-in sets these, so renaming one is a breaking
// change for every host already running.
const (
	EnvServer   = "PDMUX_SERVER"
	EnvToken    = "PDMUX_TOKEN"
	EnvHostname = "PDMUX_HOSTNAME"
	EnvLogLevel = "PDMUX_LOG_LEVEL"
	EnvConfig   = "PDMUX_CONFIG"
)

// SystemConfigPath is what `install --system` writes and what systemd reads.
const SystemConfigPath = "/etc/pdmux/agent.json"

// FileConfig is the part of a config file the agent understands.
type FileConfig struct {
	Server string `json:"server"`
	Token  string `json:"token"`
	// Hostname overrides the reported hostname (containers report their container id).
	Hostname string `json:"hostname"`
	LogLevel string `json:"logLevel"`
	// Dispatch false refuses automated input into this host's sessions, whatever
	// the server asks. Absent allows it.
	Dispatch *bool `json:"dispatch,omitempty"`
	// TempFiles false stops the file viewer opening the agent user's own files under
	// the system temporary folder. Absent allows it.
	TempFiles *bool `json:"tempFiles,omitempty"`
	// Hooks false keeps the agent from installing AI CLI hooks by itself, whatever
	// the server says. Absent allows it.
	Hooks *bool `json:"hooks,omitempty"`
	// ServiceRepair false keeps the agent from changing its own service definition. Absent
	// allows it.
	ServiceRepair *bool `json:"serviceRepair,omitempty"`
	// SessionRoot is the native session engine root to use instead of the
	// per-config default. Absolute only.
	SessionRoot string `json:"sessionRoot,omitempty"`
	// Role is "link" for the desktop's server link; empty is an ordinary host.
	Role string `json:"role,omitempty"`
	// warning is a problem with one key that did not stop the file being read.
	warning string
}

// RoleLink is the `role` of the second agent a signed-in desktop runs as a
// per-user service: it shares the embedded agent's session engines, never
// updates itself on the server's request, and removes its own service when the
// server says the link was revoked.
const RoleLink = "link"

// Flags are the values a human typed on the command line.
type Flags struct {
	Server   string
	Token    string
	Config   string
	Hostname string
	LogLevel string
}

// ReadFileFunc reads a candidate config file; ok is false when it is absent or
// unreadable. Injected so specs never touch a real /etc.
type ReadFileFunc func(path string) (text string, ok bool)

// Input is everything Resolve needs. Every external dependency is injectable so
// a spec can describe a whole host without owning one.
type Input struct {
	Flags Flags
	// Env is the process environment; nil reads the real one.
	Env map[string]string
	// ReadFile reads a candidate path; nil reads the real filesystem.
	ReadFile ReadFileFunc
	// Candidates are config paths, most specific first; nil calls Candidates.
	Candidates []string
	HomeDir    string
}

// Sources says where each resolved value came from.
type Sources struct {
	Server   Source
	Token    Source
	Hostname Source
	LogLevel Source
}

// Resolved is the merged configuration plus the provenance `doctor` reports.
type Resolved struct {
	Server   string
	Token    string
	Hostname string
	LogLevel string
	// DispatchOff is the config file's `"dispatch": false`: this host takes no
	// automated input, which no server setting overrides.
	DispatchOff bool
	// TempFilesOff is the file's `"tempFiles": false`: the viewer does not open
	// files under the temporary folder, and such a path answers as it did before.
	TempFilesOff bool
	// HooksOff is the file's `"hooks": false`: the agent installs no AI CLI hooks by
	// itself. Read when the agent starts, like the two above.
	HooksOff bool
	// ServiceRepairOff is the file's `"serviceRepair": false`: the agent leaves the
	// service it runs under as it is.
	ServiceRepairOff bool
	// SessionRoot is the file's `sessionRoot`, empty when it named none or an
	// unusable one (a warning says which).
	SessionRoot string
	// Role is the file's `role`: RoleLink or empty.
	Role string
	// ConfigPath is the file that supplied the file layer, empty when none did.
	ConfigPath string
	Sources    Sources
	// NamedError says why the file that --config or PDMUX_CONFIG named cannot be used,
	// with its path; empty when it can, or when neither named one. No other file was
	// read then: each command decides whether it can go on without one.
	NamedError string
	// Warnings are non-fatal problems (unreadable/invalid file) — `doctor` prints them.
	Warnings []string
}

// UserConfigPath is the per-user config file inside a home directory.
func UserConfigPath(homeDir string) string {
	return filepath.Join(homeDir, ".config", "pdmux", "agent.json")
}

// Named is the config path somebody gave: --config, else PDMUX_CONFIG. Empty when
// neither did, and an empty value counts as none.
func Named(in Input) string {
	if in.Flags.Config != "" {
		return in.Flags.Config
	}
	env := in.Env
	if env == nil {
		env = OSEnv()
	}
	return env[EnvConfig]
}

// Candidates lists config paths, most specific first.
//
// ⚠ A NAMED PATH IS THE ONLY ONE. Going on to the default files makes a second agent
// with a wrong path connect with the first one's credential, and the two replace each
// other at the server until one is stopped.
//
// The USER file is consulted before the system one on purpose: a developer on a
// shared box must be able to point their agent somewhere else without sudo.
func Candidates(in Input) []string {
	if named := Named(in); named != "" {
		return []string{named}
	}
	var out []string
	env := in.Env
	if env == nil {
		env = OSEnv()
	}
	home := in.HomeDir
	if home == "" {
		home = env["HOME"]
	}
	if home != "" {
		out = append(out, UserConfigPath(home))
	}
	return append(out, SystemConfigPath)
}

// OSEnv snapshots the process environment as a map, so the rest of the package
// can stay a pure function of its input.
func OSEnv() map[string]string {
	return envMap(runtime.GOOS, os.Environ())
}

// envMap is environ by name. Windows ignores the case of a name and usually spells PATH
// `Path`, while everything that reads this map asks for upper case.
func envMap(goos string, environ []string) map[string]string {
	out := make(map[string]string, len(environ))
	for _, entry := range environ {
		if i := strings.IndexByte(entry, '='); i > 0 {
			name := entry[:i]
			if goos == "windows" {
				name = strings.ToUpper(name)
			}
			out[name] = entry[i+1:]
		}
	}
	return out
}

// ReadFileOrMissing is the default reader: an absent or unreadable candidate is
// "no config here". On the default list that is not an error, since the list exists
// to be walked; for a named path Resolve reports it.
func ReadFileOrMissing(path string) (string, bool) {
	data, err := os.ReadFile(path)
	if err != nil {
		return "", false
	}
	return string(data), true
}

func parseFile(text string) (FileConfig, error) {
	var document any
	if err := json.Unmarshal([]byte(text), &document); err != nil {
		return FileConfig{}, fmt.Errorf("config file is not valid JSON: %w", err)
	}
	record, ok := document.(map[string]any)
	if !ok {
		// A list or a bare scalar is a different mistake from broken syntax, and
		// saying which one it is saves the operator a round trip.
		return FileConfig{}, errors.New("config file is not a JSON object")
	}
	// A non-string (or empty) value is treated as absent rather than coerced: a
	// port number typed as a number should fall through to the next layer, not
	// become the string "5002" in a field that wanted a URL.
	pick := func(key string) string {
		value, _ := record[key].(string)
		return value
	}
	config := FileConfig{
		Server:   pick("server"),
		Token:    pick("token"),
		Hostname: pick("hostname"),
		LogLevel: pick("logLevel"),
	}
	// Only a real boolean counts. Anything else ("false" as a string) turns
	// dispatch off and says so: the operator who wrote the key most likely meant
	// off, and refusing the whole file would take the server and token with it.
	// Both only from the file: they describe what this installed agent IS, which
	// is the desktop's decision written beside the token, not a runtime override.
	// An unusable value is dropped with a warning rather than failing the file,
	// because the token and server beside it still work.
	if root, present := record["sessionRoot"]; present {
		text, _ := root.(string)
		if usableRoot(text) {
			config.SessionRoot = filepath.Clean(text)
		} else {
			config.warning = joinWarning(config.warning, `"sessionRoot" must be an absolute path; using the default engine root`)
		}
	}
	if role, present := record["role"]; present {
		if role == RoleLink {
			config.Role = RoleLink
		} else {
			config.warning = joinWarning(config.warning, `"role" must be "link"; running as an ordinary host agent`)
		}
	}
	if value, ok := record["dispatch"].(bool); ok {
		config.Dispatch = &value
	} else if _, present := record["dispatch"]; present {
		off := false
		config.Dispatch = &off
		config.warning = joinWarning(config.warning, `"dispatch" must be true or false; automated input stays off`)
	}
	// Only a real boolean counts. A value that is not one turns the feature off and says so: the
	// narrower reading is the safe one for something that opens files.
	if value, ok := record["tempFiles"].(bool); ok {
		config.TempFiles = &value
	} else if _, present := record["tempFiles"]; present {
		off := false
		config.TempFiles = &off
		config.warning = joinWarning(config.warning, `"tempFiles" must be true or false; files under the temporary folder stay unreadable`)
	}
	// The same reading again: a value that is not a boolean was most likely meant as "no", and
	// what it decides is written into the person's home directory.
	if value, ok := record["hooks"].(bool); ok {
		config.Hooks = &value
	} else if _, present := record["hooks"]; present {
		off := false
		config.Hooks = &off
		config.warning = joinWarning(config.warning, `"hooks" must be true or false; the agent installs no AI CLI hooks by itself`)
	}
	if value, ok := record["serviceRepair"].(bool); ok {
		config.ServiceRepair = &value
	} else if _, present := record["serviceRepair"]; present {
		off := false
		config.ServiceRepair = &off
		config.warning = joinWarning(config.warning, `"serviceRepair" must be true or false; the agent leaves its service as it is`)
	}
	return config, nil
}

// usableRoot accepts an absolute path that is not on a kernel filesystem
// (the same refusal internal/state applies to a state directory).
func usableRoot(path string) bool {
	if path == "" || !filepath.IsAbs(path) {
		return false
	}
	clean := filepath.ToSlash(filepath.Clean(path))
	return !strings.HasPrefix(clean+"/", "/proc/") && !strings.HasPrefix(clean+"/", "/sys/")
}

func joinWarning(existing, next string) string {
	if existing == "" {
		return next
	}
	return existing + "; " + next
}

func pickValue(flag, env, file string) (string, Source) {
	if flag != "" {
		return flag, SourceFlag
	}
	if env != "" {
		return env, SourceEnv
	}
	if file != "" {
		return file, SourceFile
	}
	return "", SourceDefault
}

// Resolve merges the three layers and reports where each value came from.
func Resolve(in Input) Resolved {
	// A caller that brings its own list (the link's check) has no named path.
	candidates, named := in.Candidates, ""
	if candidates == nil {
		candidates, named = Candidates(in), Named(in)
	}
	readFile := in.ReadFile
	if readFile == nil {
		readFile = ReadFileOrMissing
	}
	env := in.Env
	if env == nil {
		env = OSEnv()
	}

	var (
		file       FileConfig
		configPath string
		warnings   []string
	)
	for _, path := range candidates {
		text, ok := readFile(path)
		if !ok {
			continue
		}
		parsed, err := parseFile(text)
		if err != nil {
			// A broken file must not silently fall through to "no config" — that
			// produces a daemon that dials nothing and says nothing about why.
			warnings = append(warnings, fmt.Sprintf("%s: %v", path, err))
			continue
		}
		file = parsed
		configPath = path
		if parsed.warning != "" {
			warnings = append(warnings, fmt.Sprintf("%s: %s", path, parsed.warning))
		}
		break
	}

	var namedError string
	if named != "" && configPath == "" {
		namedError = "cannot read the config file " + named
		// The one candidate was read and is broken: that says more.
		if len(warnings) > 0 {
			namedError, warnings = warnings[0], nil
		}
	}

	server, serverSource := pickValue(in.Flags.Server, env[EnvServer], file.Server)
	token, tokenSource := pickValue(in.Flags.Token, env[EnvToken], file.Token)
	hostname, hostnameSource := pickValue(in.Flags.Hostname, env[EnvHostname], file.Hostname)
	logLevel, logLevelSource := pickValue(in.Flags.LogLevel, env[EnvLogLevel], file.LogLevel)

	return Resolved{
		Server:     server,
		Token:      token,
		Hostname:   hostname,
		LogLevel:   logLevel,
		ConfigPath: configPath,
		// No flag or environment layer: turning automated input off is a decision
		// recorded in the host's own file, where `doctor` shows it.
		DispatchOff:  file.Dispatch != nil && !*file.Dispatch,
		TempFilesOff: file.TempFiles != nil && !*file.TempFiles,
		HooksOff:     file.Hooks != nil && !*file.Hooks,
		SessionRoot:  file.SessionRoot,
		Role:         file.Role,

		ServiceRepairOff: file.ServiceRepair != nil && !*file.ServiceRepair,
		Sources: Sources{
			Server:   serverSource,
			Token:    tokenSource,
			Hostname: hostnameSource,
			LogLevel: logLevelSource,
		},
		NamedError: namedError,
		Warnings:   warnings,
	}
}

// A scheme is "<letter><letter|digit|+|-|.>*://". Anything else is a bare host,
// which is what people paste when they type the address from memory.
var schemePrefix = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9+.\-]*://`)

// ToWebSocketURL turns whatever the user typed into the WebSocket URL the agent
// dials.
//
// People paste the address they see in the browser (`https://pdmux.example.com`),
// so http(s) is accepted and upgraded here rather than rejected with a lecture.
// A URL that already carries the agent path is left alone so `--server` can also
// take the exact endpoint.
func ToWebSocketURL(server string) (string, error) {
	trimmed := strings.TrimRight(strings.TrimSpace(server), "/")
	withScheme := trimmed
	if !schemePrefix.MatchString(withScheme) {
		withScheme = "https://" + withScheme
	}
	parsed, err := url.Parse(withScheme)
	if err != nil {
		return "", fmt.Errorf("unusable server address %q: %w", server, err)
	}
	switch parsed.Scheme {
	case "http":
		parsed.Scheme = "ws"
	case "https":
		parsed.Scheme = "wss"
	case "ws", "wss":
		// Already dialable.
	default:
		return "", fmt.Errorf("unsupported server scheme: %s", parsed.Scheme)
	}
	if parsed.Host == "" {
		// `new URL('https://')` throws in the TypeScript; Go parses the same input
		// happily and would hand back a URL that dials nothing, so the rejection
		// has to be explicit here.
		return "", fmt.Errorf("server address has no host: %q", server)
	}
	// The endpoint comes from the contract's generated constant rather than a
	// literal here: the path is one of the values a schema cannot express, so a
	// second copy would be free to drift from the route the server actually serves.
	if !strings.HasSuffix(parsed.Path, protocol.AgentWSPath) {
		parsed.Path = strings.TrimRight(parsed.Path, "/") + protocol.AgentWSPath
	}
	return parsed.String(), nil
}
