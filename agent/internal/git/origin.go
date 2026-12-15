package git

import (
	"context"
	"net"
	"net/url"
	"strings"
	"unicode"
	"unicode/utf8"
)

// OriginMaxChars bounds the address in code points, as long as a claim's
// repository (docs/CLAIMS.md §1). A longer address is not cut: a cut address
// names a different repository, so it is not sent at all.
const OriginMaxChars = 200

// defaultPorts are the ports a scheme uses when none is written. Writing the
// scheme's own port does not make a different address.
var defaultPorts = map[string]string{
	"ssh":     "22",
	"git+ssh": "22",
	"ssh+git": "22",
	"https":   "443",
	"http":    "80",
	"git":     "9418",
}

// ReadOrigin returns the repository's address as `host/path`, or nil.
//
// ⚠ THE ADDRESS LEAVES THE HOST, SO IT IS MADE HERE. A configured URL can hold a
// user name, a password or a token (`https://user:token@host/…`, `?private_token=…`).
// Only the host, a port that is not the scheme's own and the path survive
// NormalizeOrigin, and nothing else of the raw value is returned, logged or put
// in an error: a failure is nil, never a sentence quoting the URL.
//
// What is read: `git config --local` of the repository, which is its own config
// file only — no global or system file, and with a file option git follows no
// `include.*` either. So `url.<base>.insteadOf` rewrites, which normally live in
// the user's global config, are NOT applied: the address is the one written in
// the repository, the same text on two clones made from the same address. A
// config read starts no hook and contacts no network.
//
// Which remote: `origin`, else the only remote, else none.
func ReadOrigin(ctx context.Context, git Runner) *string {
	out, err := git(ctx, []string{"config", "--local", "--null", "--get-regexp", `^remote\..*\.url$`}, CallOptions{OK: []int{0, 1}})
	if err != nil {
		return nil
	}
	raw, ok := pickOriginURL(out)
	if !ok {
		return nil
	}
	address, ok := NormalizeOrigin(raw)
	if !ok {
		return nil
	}
	return &address
}

// pickOriginURL chooses the remote's first URL from `--null --get-regexp` output
// (`key\nvalue\0` records): `origin`, else the only remote.
func pickOriginURL(out string) (string, bool) {
	first := map[string]string{}
	order := []string{}
	for _, record := range strings.Split(out, "\x00") {
		key, value, found := strings.Cut(record, "\n")
		if !found || !strings.HasPrefix(key, "remote.") || !strings.HasSuffix(key, ".url") {
			continue
		}
		name := strings.TrimSuffix(strings.TrimPrefix(key, "remote."), ".url")
		if name == "" {
			continue
		}
		if _, seen := first[name]; !seen {
			first[name] = value
			order = append(order, name)
		}
	}
	if value, ok := first["origin"]; ok {
		return value, true
	}
	if len(order) == 1 {
		return first[order[0]], true
	}
	return "", false
}

// NormalizeOrigin turns a remote URL into `host/path`: the ssh, scp-like and
// https forms of one repository become the same text. The host is lower-case, a
// port stays only when it is not the scheme's own, and the path loses `.git` and
// trailing slashes. User, password, query and fragment are dropped. A local path,
// a `file:` address, a remote helper (`ext::…`), this machine's own name and
// anything that does not parse give false.
func NormalizeOrigin(raw string) (string, bool) {
	raw = strings.TrimSpace(raw)
	if raw == "" || !utf8.ValidString(raw) || remoteHelper(raw) || strings.HasPrefix(strings.ToLower(raw), "file:") {
		return "", false
	}
	var host, port, path string
	if scheme, _, found := strings.Cut(raw, "://"); found {
		scheme = strings.ToLower(scheme)
		defaultPort, known := defaultPorts[scheme]
		if !known {
			return "", false
		}
		parsed, err := url.Parse(raw)
		if err != nil {
			return "", false
		}
		host, port, path = parsed.Hostname(), parsed.Port(), parsed.Path
		if port == defaultPort {
			port = ""
		}
	} else {
		var ok bool
		if host, path, ok = splitScpLike(raw); !ok {
			return "", false
		}
	}
	host = strings.ToLower(host)
	if !validHost(host) || !validPort(port) || loopback(host) {
		return "", false
	}
	path = strings.Trim(path, "/")
	path = strings.TrimRight(strings.TrimSuffix(path, ".git"), "/")
	if !validRepoPath(path) {
		return "", false
	}
	if port != "" {
		host += ":" + port
	}
	address := host + "/" + path
	if utf8.RuneCountInString(address) > OriginMaxChars {
		return "", false
	}
	return address, true
}

// remoteHelper reports git's `<transport>::<address>` form (`ext::`, `gcrypt::`,
// `persistent-https::`): the address belongs to the helper and can be a command
// line or a local path, so it is no repository address.
func remoteHelper(raw string) bool {
	scheme, _, found := strings.Cut(raw, "::")
	if !found || scheme == "" {
		return false
	}
	for i, r := range scheme {
		letter := r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z'
		if !letter && (i == 0 || !(r >= '0' && r <= '9' || r == '+' || r == '-' || r == '.')) {
			return false
		}
	}
	return true
}

// loopback reports this machine's own names: `localhost:/srv/app` on two hosts is
// two repositories, and its path is a local one.
func loopback(host string) bool {
	if host == "localhost" || strings.HasSuffix(host, ".localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && (ip.IsLoopback() || ip.IsUnspecified())
}

// splitScpLike reads `[user@]host:path`, git's ssh shorthand: a colon before any
// slash. A one-letter host is a Windows drive (`C:/src`), which git reads as a
// local path too.
func splitScpLike(raw string) (string, string, bool) {
	head := raw
	if slash := strings.IndexByte(raw, '/'); slash >= 0 {
		head = raw[:slash]
	}
	rest := raw
	if at := strings.LastIndexByte(head, '@'); at >= 0 {
		rest = raw[at+1:]
	}
	host, path, found := strings.Cut(rest, ":")
	if !found || len(host) < 2 {
		return "", "", false
	}
	return host, path, true
}

func validHost(host string) bool {
	if host == "" || strings.HasPrefix(host, ".") || strings.HasSuffix(host, ".") || strings.Contains(host, "..") {
		return false
	}
	for _, r := range host {
		if !(r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || r == '.' || r == '-') {
			return false
		}
	}
	return true
}

func validPort(port string) bool {
	if len(port) > 5 {
		return false
	}
	for _, r := range port {
		if r < '0' || r > '9' {
			return false
		}
	}
	return true
}

// validRepoPath keeps visible ASCII and non-ASCII letters and digits, which is
// narrower than the claims rule (docs/CLAIMS.md §1): no control, format,
// separator or invisible code point can pass, and the server checks the claims
// rule again. No empty, `.` or `..` segment, no space, no backslash, and no `?`,
// `#` or `@`, which in the scp-like form could carry a query or a user past the
// URL parser.
func validRepoPath(path string) bool {
	if path == "" {
		return false
	}
	for _, segment := range strings.Split(path, "/") {
		if segment == "" || segment == "." || segment == ".." {
			return false
		}
	}
	for _, r := range path {
		switch {
		case r > ' ' && r < 0x7f && !strings.ContainsRune(`\?#@`, r):
		case r >= 0x80 && (unicode.IsLetter(r) || unicode.IsNumber(r)) && !hangulFiller(r):
		default:
			return false
		}
	}
	return true
}

// hangulFiller reports the letters Unicode marks default-ignorable: they draw
// nothing and are refused in claims.
func hangulFiller(r rune) bool {
	return r == 0x115f || r == 0x1160 || r == 0x3164 || r == 0xffa0
}
