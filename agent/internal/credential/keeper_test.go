package credential

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/log"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

func specID(n int) string { return fmt.Sprintf("00000000-0000-4000-9000-%012d", n) }

func envItem(n int, name, value string) protocol.AgentCredential {
	return protocol.AgentCredential{ID: specID(n), Revision: specID(1000 + n), Kind: protocol.CredentialEnv, Name: &name, Value: &value}
}

func listOf(n int, items ...protocol.AgentCredential) protocol.AgentCredentials {
	return protocol.AgentCredentials{SyncID: specID(n), Items: items}
}

// answers records what a keeper sends, and refuses it while down is set.
type answers struct {
	mu   sync.Mutex
	down bool
	got  []protocol.AgentCredentialState
}

func (a *answers) send(state protocol.AgentCredentialState) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	if !a.down {
		a.got = append(a.got, state)
	}
	return !a.down
}

// said is every answer as "list: state state".
func (a *answers) said() (all []string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	for _, state := range a.got {
		text := state.SyncID[len(state.SyncID)-1:] + ":"
		for _, item := range state.Items {
			text += " " + item.State
		}
		all = append(all, text)
	}
	return all
}

func TestNewestList(t *testing.T) {
	t.Run("[TC-PDAGENT-555] of lists that come together only the newest is applied and answered", func(t *testing.T) {
		sent := &answers{}
		k := New(Options{Send: sent.send})
		k.Receive(listOf(1, envItem(1, "ONE", "value-of-one")))
		k.Receive(listOf(2, envItem(2, "TWO", "value-of-two")))
		if env := k.Environment(); len(env) != 1 || env["TWO"] == "" {
			t.Errorf("in force: %v", env)
		}
		k.settle()
		k.settle()
		if got := sent.said(); !slices.Equal(got, []string{"2: applied removed"}) {
			t.Errorf("answered %q", got)
		}
	})

	t.Run("[TC-PDAGENT-555] a list that comes while another is applied leaves no old answer", func(t *testing.T) {
		sent := &answers{}
		k := New(Options{Send: sent.send})
		k.Receive(listOf(1, envItem(1, "ONE", "value-of-one")))
		older := k.pending
		k.Receive(listOf(2))
		k.answer(older)
		if got := sent.said(); got != nil {
			t.Errorf("answered %q for the older list", got)
		}
		k.settle()
		if got := sent.said(); !slices.Equal(got, []string{"2: removed"}) {
			t.Errorf("answered %q", got)
		}
	})

	t.Run("[TC-PDAGENT-555] a connection that ends takes its answer with it and not the list", func(t *testing.T) {
		sent := &answers{}
		k := New(Options{Send: sent.send})
		k.Receive(listOf(1, envItem(1, "ONE", "value-of-one")))
		k.Disconnected()
		k.settle()
		if sent.said() != nil || k.Environment()["ONE"] == "" {
			t.Errorf("answered %q, in force %v", sent.said(), k.Environment())
		}
	})

	t.Run("[TC-PDAGENT-555] a removal that could not be told is told with the next answer", func(t *testing.T) {
		sent := &answers{}
		k := New(Options{Send: sent.send})
		k.Receive(listOf(1, envItem(1, "ONE", "value-of-one")))
		k.settle()
		sent.down = true
		k.Receive(listOf(2))
		k.settle()
		sent.down = false
		for n := 3; n < 5; n++ {
			k.Receive(listOf(n))
			k.settle()
		}
		if got := sent.said(); !slices.Equal(got, []string{"1: applied", "3: removed", "4:"}) {
			t.Errorf("answered %q", got)
		}
	})
}

func TestLoggedValues(t *testing.T) {
	t.Run("[TC-PDAGENT-551] a log line never has a value, whole where one holds another", func(t *testing.T) {
		var lines []string
		logger := log.New(log.Options{Level: log.LevelDebug, Sink: func(line string) { lines = append(lines, line) }})
		k := New(Options{Logger: logger, Send: (&answers{}).send})
		k.Receive(listOf(1, envItem(1, "SHORT", "short-value"), envItem(2, "LONG", "x-short-value-y\nsecond line")))
		logger.Info("a", log.F("text", "x-short-value-y\nsecond line"))
		logger.Info("b", log.F("text", "short-value"))
		held := k.Lease(context.Background())
		k.Receive(listOf(2))
		logger.Info("c", log.F("text", "short-value"))
		for _, part := range []string{"short-value", "x-", "-y", "second"} {
			if strings.Contains(strings.Join(lines, "\n"), part) {
				t.Errorf("%q was logged: %q", part, lines)
			}
		}
		held.Release()
		logger.Info("d", log.F("text", "short-value"))
		if !strings.Contains(lines[len(lines)-1], "short-value") {
			t.Error("it is hidden for good, after nothing holds it")
		}
	})
}

func TestFirstWait(t *testing.T) {
	t.Run("[TC-PDAGENT-554] the wait ends with the list, with the time and with the command", func(t *testing.T) {
		lease := func(k *Keeper, ctx context.Context) time.Duration {
			began := time.Now()
			k.Lease(ctx).Release()
			return time.Since(began)
		}
		const wait = 300 * time.Millisecond
		k := New(Options{Wait: wait})
		k.Welcomed("")
		if took := lease(k, context.Background()); took < wait*9/10 {
			t.Errorf("waited %v", took)
		}
		k.Welcomed("")
		if took := lease(k, context.Background()); took > wait/2 {
			t.Errorf("waited again, %v", took)
		}
		k = New(Options{Wait: time.Hour})
		k.Welcomed("")
		ended, cancel := context.WithCancel(context.Background())
		cancel()
		lease(k, ended)
		k.Receive(listOf(1))
		lease(k, context.Background())
	})
}

func TestHostDeleted(t *testing.T) {
	t.Run("[TC-PDAGENT-555] a deleted host's variables are gone at once", func(t *testing.T) {
		k := New(Options{Send: (&answers{}).send})
		k.Receive(listOf(1, envItem(1, "ONE", "value-of-one")))
		k.HostDeleted()
		k.settle()
		if env := k.Environment(); env != nil {
			t.Errorf("still in force: %v", env)
		}
	})
}

func TestVariableWithoutValue(t *testing.T) {
	t.Run("[TC-PDAGENT-554] a variable that got no value stays, under its old name if that is free", func(t *testing.T) {
		k := New(Options{Send: (&answers{}).send})
		yes := true
		unreadable := func(n int, name string) protocol.AgentCredential {
			item := envItem(n, name, "")
			item.Value, item.Unreadable = nil, &yes
			return item
		}
		k.Receive(listOf(1, envItem(1, "OLD", "the-value")))
		k.Receive(listOf(2, unreadable(1, "NEW")))
		if got := k.Environment(); got["OLD"] != "the-value" || len(got) != 1 {
			t.Errorf("the environment is %v", got)
		}
		if state := k.pending.states[0]; state.State != StateFailed || *state.Code != CodeUnreadable {
			t.Errorf("answered %+v", state)
		}
		k.Receive(listOf(3, unreadable(1, "NEW"), envItem(2, "OLD", "another-value")))
		if got := k.Environment(); got["OLD"] != "another-value" || len(got) != 1 {
			t.Errorf("the environment is %v", got)
		}
		if state := k.pending.states[0]; state.State != StateRemoved || *state.Code != CodeUnreadable {
			t.Errorf("answered %+v", state)
		}
	})
}
