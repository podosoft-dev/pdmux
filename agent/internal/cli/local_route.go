// Which agent of this machine a command asks. A default agent and named instances
// (`install --instance`) each listen in their own state folder, while a command computes the
// default's path.
//
// The environment's agent is asked first. When it says the caller is in none of its sessions,
// the other agents installed for this user are asked in the order `instances` lists them. The
// kernel tells each agent who calls, so none can be made to take a caller for another session.
//
// ⚠ A REQUEST THAT CHANGES SOMETHING IS CARRIED OUT BY ONE AGENT AT MOST. Only a refusal
// (LOCAL_NOT_IN_SESSION) or a connection that never opened leads on: after a timeout or a
// broken answer the agent may have done it.
//
// ⚠ A NATIVE SESSION BELONGS TO ONE AGENT, A TMUX SESSION TO EVERY AGENT OF THE USER: they all
// see the same tmux server. So while the default agent restarts, another one would take what a
// tmux session asks and record it with another server. There a default agent that is installed
// and does not answer ends the search.
//
// ⚠ NOTHING IS REMEMBERED BETWEEN TWO QUESTIONS. `note wait` and what stands beside an AI CLI go
// on for days, across restarts and installs.
package cli

import (
	"context"
	"errors"
	"html"
	"path/filepath"
	"regexp"
	"strings"
	"sync"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/config"
	"github.com/podosoft-dev/pdmux/agent/internal/local"
	"github.com/podosoft-dev/pdmux/agent/internal/state"
)

// localSocketPath is local.SocketPath; a test replaces it, since the default agent's folder
// is found on the machine and not only in the environment.
var localSocketPath = local.SocketPath

// agentRoute sends a command's requests to the agent that has its session.
type agentRoute struct {
	deps Deps
	ask  LocalAsk
}

// Ask is a LocalAsk; path is the environment's agent.
func (r *agentRoute) Ask(ctx context.Context, path string, request local.Request) (local.Response, error) {
	switch request.Op {
	case local.OpTyped:
		// A key pressed is told to the environment's agent alone, as before.
		return r.ask(ctx, path, request)
	case local.OpConversationReport:
		if r.native() {
			return r.tellAll(ctx, path, request)
		}
	}
	return r.search(path, func(path string) (local.Response, error) { return r.ask(ctx, path, request) })
}

// openInlet opens the way in for a CLI's prompts at the agent that has its session.
func (r *agentRoute) openInlet(ctx context.Context, path string, hello local.Inlet, each func(local.InletPrompt) error) (local.Response, error) {
	return r.search(path, func(path string) (local.Response, error) { return openInlet(ctx, path, hello, each) })
}

// search asks one agent after the other until one does not send the caller on. When none has
// the session, the answer is the first one's.
func (r *agentRoute) search(first string, ask func(path string) (local.Response, error)) (local.Response, error) {
	response, err := ask(first)
	if r.deps.Env[state.EnvStateDir] != "" || !elsewhere(response, err) {
		return response, err
	}
	native := r.native()
	down, installed := err != nil, false
	for _, row := range localInstances(r.deps) {
		if row.Name == "" {
			// A system install that runs as another user listens in a folder this one cannot use.
			installed = installed || row.User || filepath.Dir(first) == instanceRoots(r.deps).SystemState
		} else if down && installed && !native {
			break
		}
		path := filepath.Join(row.StateDir, local.SocketName)
		if path == first || !ownSocket(path) {
			continue
		}
		next, nextErr := ask(path)
		if !elsewhere(next, nextErr) {
			return next, askedAgent(path, nextErr)
		}
		if row.Name == "" {
			down = nextErr != nil
		}
		if native && err == nil && nextErr != nil {
			// The session may be that agent's, which is only away: "not in a session" would
			// end a wait that its restart does not.
			response, err = next, askedAgent(path, nextErr)
		}
	}
	return response, err
}

// native says the caller is in a native session, which one agent alone has.
func (r *agentRoute) native() bool {
	key, _ := activity.KeyFromEnv(func(name string) string { return r.deps.Env[name] })
	return strings.HasPrefix(key, activity.NativeKey(""))
}

// tellAll hands a message of a native session's conversation to every agent of this user, all
// at once.
//
// ⚠ AN AGENT SAYS "ok" TO IT BEFORE IT LOOKS FOR THE SESSION, and one without the session drops
// it. To ask first who has the session cost the hook its time, and lost the message whenever
// that answer was late.
//
// ⚠ NOT FOR A TMUX SESSION, which every agent has: each would send the text to its own server.
func (r *agentRoute) tellAll(ctx context.Context, first string, request local.Request) (local.Response, error) {
	paths := []string{first}
	if r.deps.Env[state.EnvStateDir] == "" {
		for _, row := range localInstances(r.deps) {
			if path := filepath.Join(row.StateDir, local.SocketName); path != first && ownSocket(path) {
				paths = append(paths, path)
			}
		}
	}
	answers, errs := make([]local.Response, len(paths)), make([]error, len(paths))
	var asked sync.WaitGroup
	for i, path := range paths {
		asked.Go(func() { answers[i], errs[i] = r.ask(ctx, path, request) })
	}
	asked.Wait()
	for i, answer := range answers {
		if errs[i] == nil && answer.Code == local.CodeRequestInvalid {
			return answer, nil // one too old for it: the hook goes on with the older questions
		}
	}
	return answers[0], errs[0]
}

// elsewhere says another agent may be asked: this one did nothing with the request.
func elsewhere(response local.Response, err error) bool {
	if err != nil {
		return errors.Is(err, local.ErrNoListener)
	}
	return response.Code == local.CodeNotInSession
}

// agentError is the error of an agent beside the environment's.
type agentError struct {
	path string
	error
}

func (e agentError) Unwrap() error { return e.error }

func askedAgent(path string, err error) error {
	if err == nil {
		return nil
	}
	return agentError{path, err}
}

// unanswered is the socket that err is about, where the environment's is path.
func unanswered(path string, err error) string {
	var other agentError
	if errors.As(err, &other) {
		return other.path
	}
	return path
}

func instanceRoots(deps Deps) InstanceRoots {
	if deps.InstanceRoots != nil {
		return *deps.InstanceRoots
	}
	return DefaultInstanceRoots(deps.Home)
}

// localInstances are the agents installed for this user and the system, the default one first,
// with the folder each listens in: the one its service names, or the one it finds by itself.
func localInstances(deps Deps) []Instance {
	roots := instanceRoots(deps)
	instances := ScanInstances(InstancesInput{Roots: roots})
	for i, row := range instances {
		root := roots.SystemState
		if row.User {
			root = roots.UserState
		}
		dir := unitStateDir(row.UnitPath)
		switch {
		case dir != "":
		case row.Name == "":
			dir = filepath.Dir(localSocketPath(deps.Env))
		default:
			dir = instanceStateUnder(root, row.Name)
		}
		instances[i].StateDir = dir
	}
	return instances
}

var (
	unitStateLine  = regexp.MustCompile(`(?m)^Environment=(?:.*\s)?["']?` + state.EnvStateDir + `=([^"'\s]+)`)
	plistStateLine = regexp.MustCompile(`<key>` + state.EnvStateDir + `</key>\s*<string>([^<]+)</string>`)
)

// unitStateDir is the state folder a service file sets, "" for none. What `systemctl edit` adds
// stands beside the unit and wins.
func unitStateDir(unit string) string {
	if unit == "" {
		return ""
	}
	added, _ := filepath.Glob(unit + ".d/*.conf")
	dir := ""
	for _, file := range append([]string{unit}, added...) {
		text, _ := config.ReadFileOrMissing(file)
		for _, line := range []*regexp.Regexp{unitStateLine, plistStateLine} {
			for _, found := range line.FindAllStringSubmatch(text, -1) {
				if named := html.UnescapeString(found[1]); filepath.IsAbs(named) {
					dir = named
				}
			}
		}
	}
	return dir
}
