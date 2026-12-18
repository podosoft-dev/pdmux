package cli

import (
	"errors"
	"os/user"
	"testing"
)

func TestHookAccount(t *testing.T) {
	t.Run("[TC-PDAGENT-504] the report names the account the agent runs as, and only as text that can be shown", func(t *testing.T) {
		agent := newAutoHost(t).agent()
		for account, sent := range map[string]bool{"someone": true, `DOMAIN\some one`: true, "": false, "a\nb": false, " a": false, "a‮b": false} {
			agent.Account = account
			state := agent.Look(t.Context(), nil)
			if (state.User != nil) != sent || sent && *state.User != account {
				t.Fatalf("%q: %v", account, state.User)
			}
		}
	})

	t.Run("[TC-PDAGENT-504] the account is the system's answer, else USER, else LOGNAME", func(t *testing.T) {
		env := map[string]string{"USER": "from-user", "LOGNAME": "from-logname"}
		getenv := func(name string) string { return env[name] }
		known := func() (*user.User, error) { return &user.User{Username: "from-system"}, nil }
		unknown := func() (*user.User, error) { return nil, errors.New("not in /etc/passwd") }
		if got := accountName(known, getenv); got != "from-system" {
			t.Fatal(got)
		}
		if got := accountName(unknown, getenv); got != "from-user" {
			t.Fatal(got)
		}
		delete(env, "USER")
		if got := accountName(unknown, getenv); got != "from-logname" {
			t.Fatal(got)
		}
		delete(env, "LOGNAME")
		if got := accountName(unknown, getenv); got != "" {
			t.Fatal(got)
		}
	})

	t.Run("[TC-PDAGENT-504] the reporter of this process names this process's account", func(t *testing.T) {
		current, err := user.Current()
		if err != nil {
			t.Skip(err)
		}
		if got := NewHookReporter().Account; got != current.Username {
			t.Fatalf("%q, want %q", got, current.Username)
		}
	})
}
