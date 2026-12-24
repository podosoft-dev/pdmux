package agent

import (
	"context"
	"fmt"
	"reflect"
	"strings"
	"sync"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/log"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// DefaultProgramsInterval is how often the installed AI CLIs are looked at
// again. A look runs a login shell and each CLI's `--version`, and an install
// or an update is not something a minute's delay matters for.
const DefaultProgramsInterval = time.Hour

// programs holds the last look at the installed AI CLIs and what this
// connection has been told of it.
//
// ⚠ A HEARTBEAT CARRIES IT ONLY WHEN IT IS NEWS. `hello` carries the last look
// when there is one; the first heartbeat after a look the connection has not
// seen carries it; every other heartbeat leaves the key out, and the server keeps
// what it was given. Sending it on every beat would put a model list in a frame
// that goes out every few seconds to say the same thing.
type programs struct {
	mu      sync.Mutex
	current *protocol.AiPrograms
	// generation counts looks; told is the generation this connection was given.
	generation uint64
	told       uint64
}

// store records a look and reports whether what it found differs from the
// last one (CheckedAt aside).
func (p *programs) store(found protocol.AiPrograms) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	changed := p.current == nil || !reflect.DeepEqual(p.current.Programs, found.Programs)
	p.current = &found
	p.generation++
	return changed
}

// snapshot is the last look and its generation, for a reader that counts on
// the versions in it. nil before the first look.
func (p *programs) snapshot() (*protocol.AiPrograms, uint64) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.current, p.generation
}

// forHello is the look a new connection's hello carries, nil before the first
// one; whatever it returns is what the connection now knows.
func (p *programs) forHello() *protocol.AiPrograms {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.told = p.generation
	return p.current
}

// forHeartbeat is the look this heartbeat must carry, nil when the connection
// already has it.
func (p *programs) forHeartbeat() *protocol.AiPrograms {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.current == nil || p.told == p.generation {
		return nil
	}
	p.told = p.generation
	return p.current
}

// lookPrograms looks at once, then every interval and when a CLI was installed or removed,
// until ctx ends.
func (a *Agent) lookPrograms(ctx context.Context, find func(context.Context) protocol.AiPrograms, interval time.Duration) {
	if find == nil {
		return
	}
	if interval <= 0 {
		interval = DefaultProgramsInterval
	}
	for {
		found := find(ctx)
		if ctx.Err() != nil {
			return
		}
		if a.programs.store(found) {
			a.logger.Info("AI programs found", log.F("programs", describePrograms(found)))
		}
		select {
		case <-ctx.Done():
			return
		case <-a.lookAgain:
		case <-time.After(interval):
		}
	}
}

// describePrograms is a look as one log value: `claude 2.1.340, opencode 1.19.6
// (14 models)`. Names and versions only — never a path or an environment.
func describePrograms(found protocol.AiPrograms) string {
	if len(found.Programs) == 0 {
		return "none"
	}
	parts := make([]string, 0, len(found.Programs))
	for _, program := range found.Programs {
		part := program.ID
		if program.Version != nil {
			part += " " + *program.Version
		} else {
			part += " (no version)"
		}
		if program.Models != nil {
			part += fmt.Sprintf(" (%d models)", len(*program.Models))
		}
		parts = append(parts, part)
	}
	return strings.Join(parts, ", ")
}
