package git

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

func TestNormalizeOrigin(t *testing.T) {
	t.Run("[TC-PDAGENT-353] ssh, scp-like and https forms become one text, credentials never survive", func(t *testing.T) {
		same := []string{
			"git@github.com:Owner/Repo.git",
			"ssh://git@github.com/Owner/Repo.git",
			"ssh://git@GitHub.com:22/Owner/Repo",
			"git+ssh://git@github.com/Owner/Repo.git/",
			"https://github.com/Owner/Repo.git",
			"https://user:s3cret-token@GITHUB.COM:443/Owner/Repo/",
			"https://oauth2:glpat-abc@github.com/Owner/Repo.git?private_token=xyz#frag",
			"http://github.com:80/Owner/Repo",
			"user:tok@github.com:Owner/Repo.git",
			// A password with `@`, `:` or an escape in it.
			"https://user:p@ss:w%40rd@github.com/Owner/Repo.git",
			"ssh://user:p@ss@github.com/Owner/Repo",
			"user:p@ss@github.com:Owner/Repo.git",
			"  git@github.com:/Owner/Repo.git  ",
		}
		for _, raw := range same {
			got, ok := NormalizeOrigin(raw)
			if !ok || got != "github.com/Owner/Repo" {
				t.Errorf("NormalizeOrigin(%q) = %q, %v; want github.com/Owner/Repo", raw, got, ok)
			}
			for _, secret := range []string{"s3cret", "glpat", "private_token", "xyz", "frag", "oauth2", "tok@", "user"} {
				if strings.Contains(got, secret) {
					t.Errorf("NormalizeOrigin(%q) kept %q: %q", raw, secret, got)
				}
			}
		}
		kept := map[string]string{
			"ssh://git@git.example.org:2222/team/app.git": "git.example.org:2222/team/app",
			"https://git.example.org:8443/a/b":            "git.example.org:8443/a/b",
			"git@git.example.org:group/sub/dépôt.git":     "git.example.org/group/sub/dépôt",
		}
		for raw, want := range kept {
			if got, ok := NormalizeOrigin(raw); !ok || got != want {
				t.Errorf("NormalizeOrigin(%q) = %q, %v; want %q", raw, got, ok, want)
			}
		}
		refused := []string{
			"", "/srv/git/app.git", "../app", "./app", "~/app.git", "file:///srv/git/app.git", "C:/src/app", `C:\src\app`,
			"ftp://host/a/b", "https://host", "https://host/", "https://host/a/../b", "https://host/a%2f..%2f..%2fb",
			"git@host:a/b?token=x", "git@host:a/b#x", "https://host/a b", "https://ho_st/a/b", "git@host:a/b\u202e",
			"git@host:a/b\u200b", "git@host:a/\u3164", "git@host:a/b\x1b[31m", "https://host:99999999/a/b",
			"git@host:" + strings.Repeat("x", OriginMaxChars),
			// The cap counts code points, and an emoji is one; it is refused as a symbol, not cut.
			"git@host:a/b\U0001F600",
			// git reads `file:/path` as no URL, and a remote helper's address is the helper's own: neither may
			// carry a local path or a command off the host.
			"file:/home/alice/private/app.git", "FILE:srv/app", "ext::ssh-wrapper/home/alice/key",
			"ext::git-remote-x:a/b", "gcrypt::git@host:a/b", "persistent-https::https://u:p@host/a/b",
			// Loopback is this machine: `localhost:/srv/app` on two hosts is two repositories, and its path is local.
			"localhost:/home/alice/app.git", "ssh://git@localhost/srv/app", "https://127.0.0.1/a/b", "git@127.0.0.1:a/b",
			"ssh://user:pw@[::1]/a/b", "git@[::1]:a/b", "user:p/w@host:a/b", `\\server\share\app`,
		}
		for _, raw := range refused {
			if got, ok := NormalizeOrigin(raw); ok {
				t.Errorf("NormalizeOrigin(%q) = %q, want refused", raw, got)
			}
		}
	})
}

func TestReadOrigin(t *testing.T) {
	ctx := context.Background()
	stub := func(out string, err error) (Runner, *[]string) {
		seen := &[]string{}
		return func(_ context.Context, args []string, _ CallOptions) (string, error) {
			*seen = append(*seen, strings.Join(args, " "))
			return out, err
		}, seen
	}
	record := func(key, value string) string { return key + "\n" + value + "\x00" }

	t.Run("[TC-PDAGENT-354] origin, else the only remote, else nothing; read from the repository's own config", func(t *testing.T) {
		run, seen := stub(record("remote.upstream.url", "git@github.com:up/app.git")+record("remote.origin.url", "https://u:p@github.com/me/app.git")+record("remote.origin.url", "git@mirror.example:me/app"), nil)
		if got := ReadOrigin(ctx, run); got == nil || *got != "github.com/me/app" {
			t.Fatalf("origin: got %v", got)
		}
		if len(*seen) != 1 || !strings.HasPrefix((*seen)[0], "config --local ") {
			t.Fatalf("argv %v: want one `config --local` read, nothing that follows includes or the global config", *seen)
		}
		run, _ = stub(record("remote.Fork.url", "git@github.com:me/app.git"), nil)
		if got := ReadOrigin(ctx, run); got == nil || *got != "github.com/me/app" {
			t.Fatalf("only remote: got %v", got)
		}
		for name, out := range map[string]string{
			"two remotes, none origin": record("remote.a.url", "git@h.io:x/y") + record("remote.b.url", "git@h.io:x/z"),
			"no remote":                "",
			"origin is a local path":   record("remote.origin.url", "/srv/git/app.git"),
		} {
			run, _ = stub(out, nil)
			if got := ReadOrigin(ctx, run); got != nil {
				t.Errorf("%s: got %q, want nil", name, *got)
			}
		}
		run, _ = stub("", errors.New("git call failed"))
		if got := ReadOrigin(ctx, run); got != nil {
			t.Errorf("failed read: got %q", *got)
		}
	})

	t.Run("[TC-PDAGENT-354] the snapshot carries it, and omits the field when there is none", func(t *testing.T) {
		with, _ := json.Marshal(protocol.RepoSnapshot{Origin: ptr("github.com/me/app")})
		without, _ := json.Marshal(protocol.RepoSnapshot{})
		if !strings.Contains(string(with), `"origin":"github.com/me/app"`) || strings.Contains(string(without), `"origin"`) {
			t.Fatalf("with=%s without=%s", with, without)
		}
	})
}
