package codexown

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"github.com/coder/websocket"
)

// messageMost is the most a server may say at once: a page of a queue holds whole prompts.
const messageMost = 64 << 20

// Dial connects to the server at socket. ⚠ IT SPEAKS WEBSOCKET, one JSON message each, and not
// lines as an app-server does over its standard input.
func Dial(ctx context.Context, socket string) (*websocket.Conn, error) {
	transport := &http.Transport{DisableKeepAlives: true, DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", socket)
	}}
	conn, _, err := websocket.Dial(ctx, "ws://localhost/", &websocket.DialOptions{HTTPClient: &http.Client{Transport: transport}})
	if err != nil {
		return nil, err
	}
	conn.SetReadLimit(messageMost)
	return conn, nil
}

// asksTrust is whether a Codex started in cwd would first ask if the folder is to be trusted.
//
// ⚠ ONE CONNECTED TO A SERVER DOES NOT ASK (0.180.0). It goes on without the folder's settings,
// and nobody is told that the folder has any. So where nothing is recorded of the folder, Codex
// starts without a server and asks. Measured: it asks in a git repository and in a folder with
// settings of its own, unless the config names the folder or the main folder of the repository.
// What cannot be told counts as a question.
func asksTrust(ctx context.Context, socket, cwd string) (bool, error) {
	conn, err := Dial(ctx, socket)
	if err != nil {
		return true, err
	}
	defer func() { _ = conn.CloseNow() }()
	var read struct {
		Config struct {
			Projects map[string]struct {
				TrustLevel string `json:"trust_level"`
			} `json:"projects"`
		} `json:"config"`
		Layers []struct {
			Name struct {
				Type string `json:"type"`
			} `json:"name"`
		} `json:"layers"`
	}
	if err := request(ctx, conn, 1, "initialize", map[string]any{"clientInfo": map[string]any{"name": "pdmux", "version": "1"}}, nil); err != nil {
		return true, err
	}
	if err := conn.Write(ctx, websocket.MessageText, []byte(`{"method":"initialized"}`)); err != nil {
		return true, err
	}
	if err := request(ctx, conn, 2, "config/read", map[string]any{"cwd": cwd, "includeLayers": true}, &read); err != nil {
		return true, err
	}
	folders, repository := trustedBy(cwd)
	for _, folder := range folders {
		if read.Config.Projects[folder].TrustLevel != "" {
			return false, nil
		}
	}
	for _, layer := range read.Layers {
		repository = repository || layer.Name.Type == "project"
	}
	return repository, nil
}

func request(ctx context.Context, conn *websocket.Conn, id int, method string, params, result any) error {
	data, err := json.Marshal(map[string]any{"id": id, "method": method, "params": params})
	if err != nil {
		return err
	}
	if err := conn.Write(ctx, websocket.MessageText, data); err != nil {
		return err
	}
	for {
		_, data, err := conn.Read(ctx)
		if err != nil {
			return err
		}
		var answer struct {
			ID     *int            `json:"id"`
			Method string          `json:"method"`
			Result json.RawMessage `json:"result"`
			Error  json.RawMessage `json:"error"`
		}
		if json.Unmarshal(data, &answer) != nil || answer.Method != "" || answer.ID == nil || *answer.ID != id {
			continue
		}
		if len(answer.Error) > 0 {
			return errors.New("Codex refused " + method)
		}
		if result == nil {
			return nil
		}
		return json.Unmarshal(answer.Result, result)
	}
}

// trustedBy are the folders whose trust is that of cwd: itself, the top of its git repository,
// and the main folder of that one when it is a worktree. repository is whether it is in one.
//
// ⚠ NEVER MORE THAN CODEX LOOKS UP (0.180.0, config/src/loader and git-utils/src/trust.rs), or it
// would be started without its question where it has one. It asks for the folder that the system
// says it is in, never for the links a shell went through, and a config that names such a link
// does not count. Only the main folder also counts as the worktree names it, and only where mainOf
// finds it. A .git folder without a HEAD is none: Codex's sandbox itself leaves an empty one.
func trustedBy(cwd string) (folders []string, repository bool) {
	if real, err := filepath.EvalSymlinks(cwd); err == nil {
		cwd = real
	}
	folders = []string{cwd}
	for dir := cwd; ; dir = filepath.Dir(dir) {
		git := filepath.Join(dir, ".git")
		info, err := os.Stat(git)
		if err == nil && info.IsDir() {
			_, err = os.Stat(filepath.Join(git, "HEAD"))
		}
		if err == nil {
			folders = append(folders, dir)
			if !info.IsDir() {
				if main := mainOf(dir); main != "" {
					folders = append(folders, main)
					if real, err := filepath.EvalSymlinks(main); err == nil {
						folders = append(folders, real)
					}
				}
			}
			return folders, true
		}
		if dir == filepath.Dir(dir) {
			return folders, false
		}
	}
}

// mainOf is the main folder of the repository that the folder checkout is a worktree of, as its
// .git file names it. "" when that is not so.
//
// ⚠ A .git FILE CAN NAME ANY REPOSITORY, a trusted one too. So Codex wants that one to know the
// worktree, and these are the checks of its validate_checkout (0.180.0). One that does not hold,
// or cannot be made, is a no: Codex then asks by itself.
func mainOf(checkout string) string {
	named := gitDirOf(checkout)
	if info, err := os.Lstat(named); err != nil || !info.IsDir() {
		return ""
	}
	gitDir, err := filepath.EvalSymlinks(named)
	if err != nil || filepath.Base(filepath.Dir(gitDir)) != "worktrees" {
		return ""
	}
	common := filepath.Dir(filepath.Dir(gitDir))
	back, shared := namedIn(gitDir, "gitdir", ""), namedIn(gitDir, "commondir", "")
	if filepath.Base(back) != ".git" || !same(filepath.Dir(back), checkout) || !same(shared, common) {
		return ""
	}
	main := filepath.Dir(filepath.Dir(filepath.Dir(named)))
	owned := filepath.Join(main, ".git")
	if info, err := os.Stat(owned); err != nil {
		return ""
	} else if !info.IsDir() {
		// Made with --separate-git-dir.
		owned = gitDirOf(main)
	}
	if !same(owned, common) {
		return ""
	}
	return main
}

// gitDirOf is the folder that the .git file of dir names, "" for none.
func gitDirOf(dir string) string { return namedIn(dir, ".git", "gitdir:") }

// namedIn is the path that the file name in dir holds behind prefix, "" for none. A link is no
// such file, and neither is one larger than Codex reads.
func namedIn(dir, name, prefix string) string {
	const spaces, most = " \t\r\n\f", 64 << 10
	file := filepath.Join(dir, name)
	if info, err := os.Lstat(file); err != nil || !info.Mode().IsRegular() || info.Size() > most {
		return ""
	}
	data, err := os.ReadFile(file)
	path, ok := strings.CutPrefix(strings.Trim(string(data), spaces), prefix)
	path = strings.Trim(path, spaces)
	if err != nil || !ok || path == "" {
		return ""
	}
	if !filepath.IsAbs(path) {
		path = filepath.Join(dir, path)
	}
	return filepath.Clean(path)
}

// same is whether both are there and are one folder.
func same(a, b string) bool {
	one, err := filepath.EvalSymlinks(a)
	other, wrong := filepath.EvalSymlinks(b)
	return err == nil && wrong == nil && one == other
}
