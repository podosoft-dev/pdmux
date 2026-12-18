//go:build unix

package cli

import (
	"encoding/json"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"syscall"
	"testing"

	"github.com/podosoft-dev/pdmux/agent/internal/config"
)

const oldToken = "old-token-value"

// installedConfig puts an agent.json on the harness's host, as an earlier install left it.
func installedConfig(t *testing.T, h *harness, text string, mode fs.FileMode) string {
	t.Helper()
	path := config.UserConfigPath(h.home)
	writeFileAt(t, path, text, mode)
	return path
}

func settingsOf(t *testing.T, path string) map[string]any {
	t.Helper()
	settings := map[string]any{}
	if err := json.Unmarshal([]byte(readText(t, path)), &settings); err != nil {
		t.Fatal(err)
	}
	return settings
}

func TestInstallAgain(t *testing.T) {
	t.Run("[TC-PDAGENT-447] a new code changes the server and the token, and what was off stays off", func(t *testing.T) {
		h := newHarness(t)
		stub := newEnrollStub(t, func(_ int, w http.ResponseWriter) { succeed(w) })
		path := installedConfig(t, h, `{
  "server": "https://old.example.com",
  "token": "`+oldToken+`",
  "hostname": "dev-box",
  "dispatch": false,
  "tempFiles": false,
  "hooks": false
}
`, 0o600)
		if code := h.run("install", "--server", stub.url, "--code", enrollCode, "--user"); code != exitOK {
			t.Fatalf("exit = %d, stderr = %s", code, h.stderr.String())
		}
		want := map[string]any{"server": stub.url, "token": enrolledToken, "hostname": "dev-box", "dispatch": false, "tempFiles": false, "hooks": false}
		if got := settingsOf(t, path); !reflect.DeepEqual(got, want) || stub.count() != 1 {
			t.Fatalf("asked %d times, config = %v", stub.count(), got)
		}
		resolved := config.Resolve(config.Input{Env: map[string]string{}, Candidates: []string{path}})
		if !resolved.DispatchOff || !resolved.TempFilesOff || !resolved.HooksOff || len(resolved.Warnings) != 0 {
			t.Fatalf("the agent reads it as %+v", resolved)
		}
	})

	t.Run("[TC-PDAGENT-448] the other settings stay byte for byte, the unknown ones as well", func(t *testing.T) {
		h := newHarness(t)
		before := "{\n\t\"sessionRoot\": \"/srv/engine\",\n\t\"token\": \"" + oldToken + "\",\n\t\"role\": \"link\", \"logLevel\": \"debug\",\n\t\"server\": \"https://old.example.com\",\n\t\"later\": {\"a\": [1,  2], \"b\": \"R&D <x>\"}\n}"
		path := installedConfig(t, h, before, 0o600)
		if code := h.run("install", "--server", "https://new.example.com", "--token", commandToken, "--user"); code != exitOK {
			t.Fatalf("exit = %d, stderr = %s", code, h.stderr.String())
		}
		want := strings.NewReplacer(oldToken, commandToken, "https://old.example.com", "https://new.example.com").Replace(before)
		if got := readText(t, path); got != want {
			t.Fatalf("config:\n%s\nwant:\n%s", got, want)
		}
	})

	t.Run("[TC-PDAGENT-449] what the command line says wins over the file, and only that", func(t *testing.T) {
		for _, c := range []struct {
			name, before string
			flags        []string
			want         map[string]any
		}{
			{"said", `{"token": "x", "hostname": "from-file", "hooks": true}`, []string{"--hostname", "from-flag", "--no-hooks"}, map[string]any{"hostname": "from-flag", "hooks": false}},
			{"not said", `{"token": "x", "hostname": "from-file", "hooks": true}`, nil, map[string]any{"hostname": "from-file", "hooks": true}},
			{"a switch that is not a boolean", `{"token": "x", "hooks": "no"}`, []string{"--no-hooks"}, map[string]any{"hooks": false}},
		} {
			h := newHarness(t)
			path := installedConfig(t, h, c.before, 0o600)
			argv := append([]string{"install", "--server", "https://new.example.com", "--token", commandToken, "--user"}, c.flags...)
			if code := h.run(argv...); code != exitOK {
				t.Fatalf("%s: exit = %d, stderr = %s", c.name, code, h.stderr.String())
			}
			c.want["server"], c.want["token"] = "https://new.example.com", commandToken
			if got := settingsOf(t, path); !reflect.DeepEqual(got, c.want) {
				t.Fatalf("%s: %v, want %v", c.name, got, c.want)
			}
		}
	})

	t.Run("[TC-PDAGENT-449] another agent's host name does not replace this one's", func(t *testing.T) {
		h := newHarness(t)
		installedConfig(t, h, `{"server": "https://a.example.com", "token": "a", "hostname": "first"}`, 0o600)
		path := ConfigPathFor(InstallInput{User: true, Home: h.home, Instance: "dev"})
		writeFileAt(t, path, `{"token": "b", "hostname": "second"}`, 0o600)
		if code := h.run("install", "--server", "https://new.example.com", "--token", commandToken, "--user", "--instance", "dev"); code != exitOK {
			t.Fatalf("exit = %d, stderr = %s", code, h.stderr.String())
		}
		if got := settingsOf(t, path); got["hostname"] != "second" {
			t.Fatalf("config = %v", got)
		}
	})

	t.Run("[TC-PDAGENT-450] a config file that cannot be kept stops the install before the code is used", func(t *testing.T) {
		for name, text := range map[string]string{
			"not JSON":     `{"token": "` + oldToken + `", "dispatch": false`,
			"a list":       `["` + oldToken + `"]`,
			"null":         `null`,
			"empty":        "\n",
			"a key twice":  `{"token": "` + oldToken + `", "dispatch": false, "token": "` + oldToken + `"}`,
			"unreadable":   `{"token": "` + oldToken + `"}`,
			"not readable": "",
		} {
			h := newHarness(t)
			stub := newEnrollStub(t, func(_ int, w http.ResponseWriter) { succeed(w) })
			path := config.UserConfigPath(h.home)
			if name == "not readable" {
				if err := os.MkdirAll(path, 0o755); err != nil {
					t.Fatal(err)
				}
			} else {
				installedConfig(t, h, text, 0o600)
			}
			if name == "unreadable" {
				if os.Geteuid() == 0 {
					continue
				}
				if err := os.Chmod(path, 0); err != nil {
					t.Fatal(err)
				}
			}
			code := h.run("install", "--server", stub.url, "--code", enrollCode, "--user")
			if code != exitRefused || stub.count() != 0 {
				t.Fatalf("%s: exit = %d, the code was sent %d times", name, code, stub.count())
			}
			said := h.stdout.String() + h.stderr.String()
			if !strings.Contains(said, "Refusing to install") || !strings.Contains(said, path) || strings.Contains(said, oldToken) {
				t.Fatalf("%s: said %s", name, said)
			}
			if _, err := os.Stat(filepath.Join(h.home, ".config", "systemd")); !os.IsNotExist(err) {
				t.Fatalf("%s: a refused install wrote a unit", name)
			}
			if name == "not readable" {
				continue
			}
			if err := os.Chmod(path, 0o600); err != nil {
				t.Fatal(err)
			}
			if got := readText(t, path); got != text {
				t.Fatalf("%s: the file is now %q", name, got)
			}
		}
	})

	t.Run("[TC-PDAGENT-450] a system install does not follow a link at the config file", func(t *testing.T) {
		dir := t.TempDir()
		secret, link := filepath.Join(dir, "secret.json"), filepath.Join(dir, "agent.json")
		writeFileAt(t, secret, `{"key": "of somebody else"}`, 0o600)
		if err := os.Symlink(secret, link); err != nil {
			t.Skip(err)
		}
		if data, err := readInstalled(link, true); err == nil {
			t.Fatalf("read %q", data)
		}
		if data, err := readInstalled(link, false); err != nil || !strings.Contains(string(data), "somebody") {
			t.Fatalf("the person's own link: %q %v", data, err)
		}
		if data, err := readInstalled(filepath.Join(dir, "none.json"), true); data != nil || err != nil {
			t.Fatalf("no file: %q %v", data, err)
		}
	})

	t.Run("[TC-PDAGENT-450] a write that fails leaves the file that was there", func(t *testing.T) {
		dir := t.TempDir()
		path, other := filepath.Join(dir, "agent.json"), filepath.Join(dir, "same-file")
		writeFileAt(t, path, `{"token": "`+oldToken+`"}`, 0o600)
		if err := os.Link(path, other); err != nil {
			t.Skip(err)
		}
		if err := writeFile(path, "new", 0o600, FileOwner{}); err != nil {
			t.Fatal(err)
		}
		// A write into the file itself would have emptied it first.
		if got := readText(t, other); !strings.Contains(got, oldToken) {
			t.Fatalf("the old file was written into: %q", got)
		}
		// A pipe stands for the device a masked unit links to: a rename would replace it.
		pipe, masked := filepath.Join(dir, "pipe"), filepath.Join(dir, "masked")
		if err := syscall.Mkfifo(pipe, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(pipe, masked); err != nil {
			t.Fatal(err)
		}
		if err := writeFile(masked, "new", 0o644, FileOwner{}); err == nil {
			t.Fatal("replaced something that is not a file")
		}
	})

	t.Run("[TC-PDAGENT-451] the new file is 0600 and the service account's, and the old token is nowhere", func(t *testing.T) {
		h := newHarness(t)
		stub := newEnrollStub(t, func(_ int, w http.ResponseWriter) { succeed(w) })
		path := installedConfig(t, h, `{"token": "`+oldToken+`", "dispatch": false}`, 0o644)
		for _, more := range [][]string{{"--dry-run"}, nil} {
			if code := h.run(append([]string{"install", "--server", stub.url, "--code", enrollCode, "--user"}, more...)...); code != exitOK {
				t.Fatalf("exit = %d, stderr = %s", code, h.stderr.String())
			}
		}
		if info, err := os.Stat(path); err != nil || info.Mode().Perm() != 0o600 {
			t.Fatalf("%v %v", info, err)
		}
		left, err := os.ReadDir(filepath.Dir(path))
		if err != nil || len(left) != 1 || strings.Contains(readText(t, path), oldToken) {
			t.Fatalf("%v %v %s", left, err, readText(t, path))
		}
		if said := h.stdout.String() + h.stderr.String(); strings.Contains(said, oldToken) || strings.Contains(said, enrolledToken) {
			t.Fatalf("a token was printed:\n%s", said)
		}

		in := systemInstall()
		in.Existing = []byte(`{"token": "` + oldToken + `", "dispatch": false}`)
		action := findAction(t, planOrFail(t, in), "/etc/pdmux/agent.json")
		if action.Mode != 0o600 || action.Owner != "dev" || strings.Contains(action.Content, oldToken) || !strings.Contains(action.Content, `"dispatch": false`) {
			t.Fatalf("%+v", action)
		}
	})
}
