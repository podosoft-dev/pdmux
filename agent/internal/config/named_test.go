package config

import (
	"slices"
	"strings"
	"testing"
)

// A host with a user file and a system file, and the files a spec adds. reads says which
// paths were asked for, so "no other file" is observable.
func namedHost(extra map[string]string, reads *[]string) ReadFileFunc {
	files := map[string]string{
		SystemConfigPath:            `{"server":"https://system.example","token":"system-token"}`,
		UserConfigPath("/home/dev"): `{"server":"https://user.example","token":"user-token"}`,
	}
	for path, text := range extra {
		files[path] = text
	}
	return func(path string) (string, bool) {
		*reads = append(*reads, path)
		text, ok := files[path]
		return text, ok
	}
}

func TestNamedConfig(t *testing.T) {
	const flag, env = "/srv/flag.json", "/srv/env.json"
	good := `{"server":"https://named.example","token":"named-token"}`
	byFlag := Input{Flags: Flags{Config: flag}, Env: map[string]string{"HOME": "/home/dev"}}
	byEnv := Input{Env: map[string]string{"HOME": "/home/dev", EnvConfig: env}}

	t.Run("[TC-PDAGENT-609] a named file it cannot use is reported and no other is read", func(t *testing.T) {
		for _, named := range []struct {
			path string
			in   Input
		}{{flag, byFlag}, {env, byEnv}} {
			// "" is a file that is not there or may not be read: the reader says no more.
			for _, text := range []string{"", "{oops", `["a list"]`} {
				var reads []string
				extra := map[string]string{}
				if text != "" {
					extra[named.path] = text
				}
				in := named.in
				in.ReadFile = namedHost(extra, &reads)
				resolved := Resolve(in)
				if !strings.Contains(resolved.NamedError, named.path) {
					t.Fatalf("%q: error = %q, want the path", text, resolved.NamedError)
				}
				if text != "" && !strings.Contains(resolved.NamedError, "JSON") {
					t.Fatalf("%q: error = %q, want what is wrong", text, resolved.NamedError)
				}
				if !slices.Equal(reads, []string{named.path}) {
					t.Fatalf("%q: read %v", text, reads)
				}
				if resolved.Server != "" || resolved.Token != "" || resolved.ConfigPath != "" || len(resolved.Warnings) != 0 {
					t.Fatalf("%q: took something from a file: %+v", text, resolved)
				}
			}
		}
	})

	t.Run("[TC-PDAGENT-611] the flag's file is the named one, whatever the environment names", func(t *testing.T) {
		both := byFlag
		both.Env = map[string]string{"HOME": "/home/dev", EnvConfig: env}

		var reads []string
		both.ReadFile = namedHost(map[string]string{flag: good}, &reads)
		if got := Resolve(both); got.NamedError != "" || got.ConfigPath != flag || got.Token != "named-token" {
			t.Fatalf("a readable --config beside a missing PDMUX_CONFIG: %+v", got)
		}

		reads = nil
		both.ReadFile = namedHost(map[string]string{env: good}, &reads)
		if got := Resolve(both); !strings.Contains(got.NamedError, flag) || got.Token != "" || !slices.Equal(reads, []string{flag}) {
			t.Fatalf("a missing --config went on: read %v, %+v", reads, got)
		}
	})

	t.Run("[TC-PDAGENT-612] without a name, or with an empty one, the search is as it was", func(t *testing.T) {
		in := Input{Flags: Flags{Config: ""}, Env: map[string]string{"HOME": "/home/dev", EnvConfig: ""}}
		var reads []string
		in.ReadFile = namedHost(map[string]string{UserConfigPath("/home/dev"): "{oops"}, &reads)
		got := Resolve(in)
		if got.NamedError != "" || got.ConfigPath != SystemConfigPath || len(got.Warnings) != 1 {
			t.Fatalf("a broken user file: %+v", got)
		}
		in.ReadFile = func(string) (string, bool) { return "", false }
		if got := Resolve(in); got.NamedError != "" || len(got.Warnings) != 0 {
			t.Fatalf("a machine with no config file: %+v", got)
		}
	})
}
