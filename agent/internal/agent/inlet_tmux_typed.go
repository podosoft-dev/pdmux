package agent

import (
	"path"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

// What a command in tmux's messages typed, and into which sessions.

// tmuxTyping is one command that types. ⚠ NOTHING OF ITS TEXT IS IN HERE.
type tmuxTyping struct {
	// target is its -t, "" without one.
	target string
	// leaves: it holds more than words and an Enter, so it may be what leaves the conversation: a
	// line that starts with `/`, or a key that inletKeys closes for. sideways: a Left or Right.
	leaves, sideways bool
}

// tmuxValued are the flags that take a value, of the commands that type.
var tmuxValued = map[string]string{"send-keys": "cNt", "paste-buffer": "bst", "pipe-pane": "t"}

var (
	tmuxSideways = regexp.MustCompile(`(?i)^(?:left|right)$`)
	// tmuxKeyName is an argument of send-keys that is no text and does not stay in the input box.
	tmuxKeyName = regexp.MustCompile(`(?i)^(?:(?:[CMS]-|\^).+|0x[0-9a-f]+|B?Tab|Escape|Left|Right|Home|End|IC|Insert|[NP]Page|Page(?:Up|Down)|Pg(?:Up|Dn)|F\d+)$`)
	// tmuxLeaving is a text with a command of the CLI's or a control character in it.
	tmuxLeaving = regexp.MustCompile(`(?:^|[\r\n])\s*/|[^\P{Cc}\r\n]`)
)

// typingOf reads a command as tmux prints it, with its flags first. False: it types nothing.
func typingOf(command string) (typing tmuxTyping, typed bool) {
	words := tmuxWords(command)
	if len(words) == 0 {
		return typing, false
	}
	valued, ok := tmuxValued[words[0]]
	if !ok {
		return typing, false
	}
	name, words, flags := words[0], words[1:], ""
	for len(words) > 0 && len(words[0]) > 1 && words[0][0] == '-' {
		group := words[0][1:]
		words = words[1:]
		if group == "-" {
			break
		}
		at := strings.IndexAny(group, valued)
		if at < 0 {
			flags += group
			continue
		}
		flags += group[:at]
		value := group[at+1:]
		if value == "" && len(words) > 0 {
			value, words = words[0], words[1:]
		}
		if group[at] == 't' {
			typing.target = value
		}
	}
	switch name {
	case "pipe-pane":
		// With -I the program's output is typed, whatever it will be.
		typing.leaves = true
		return typing, strings.Contains(flags, "I")
	case "paste-buffer":
		return typing, true
	}
	// A command of copy mode, the mouse report of a client, or a key for a client.
	if len(words) == 0 || strings.ContainsAny(flags, "XMK") {
		return typing, false
	}
	for _, word := range words {
		isKey := !strings.Contains(flags, "l")
		typing.sideways = typing.sideways || isKey && tmuxSideways.MatchString(word)
		typing.leaves = typing.leaves || strings.Contains(flags, "H") || isKey && tmuxKeyName.MatchString(word) || tmuxLeaving.MatchString(word)
	}
	return typing, true
}

// tmuxWords takes apart what tmux prints of a command: words in double quotes where they need
// them, and escapes with a backslash (measured with 3.4).
func tmuxWords(command string) []string {
	// A dollar in quotes comes as `\\$`, or as it is.
	command = strings.ReplaceAll(command, `\\$`, `\$`)
	var words []string
	var word strings.Builder
	quote, open := byte(0), false
	for n := 0; n < len(command); n++ {
		c := command[n]
		switch {
		case c == '\\' && quote != '\'' && n+1 < len(command):
			n++
			open = true
			if n+2 < len(command) {
				if octal, err := strconv.ParseUint(command[n:n+3], 8, 8); err == nil {
					word.WriteByte(byte(octal))
					n += 2
					continue
				}
			}
			if at := strings.IndexByte("nrte", command[n]); at >= 0 {
				word.WriteByte("\n\r\t\x1b"[at])
			} else {
				word.WriteByte(command[n])
			}
		case quote != 0 && c == quote:
			quote = 0
		case quote == 0 && (c == '"' || c == '\''):
			quote, open = c, true
		case quote == 0 && c == ' ':
			if open {
				words = append(words, word.String())
			}
			word.Reset()
			open = false
		default:
			word.WriteByte(c)
			open = true
		}
	}
	if open {
		words = append(words, word.String())
	}
	return words
}

// tmuxLike is whether name is one that a target's text can stand for: the name, its beginning
// or a pattern, and only the name after a `=`.
func tmuxLike(text, name string) bool {
	if only, ok := strings.CutPrefix(text, "="); ok {
		return name == only
	}
	// In tmux's patterns a slash is a letter like any other.
	letters := strings.NewReplacer("/", "\x00", "[!", "[^").Replace(text)
	matches, _ := path.Match(letters, strings.ReplaceAll(name, "/", "\x00"))
	return text != "" && (strings.HasPrefix(name, text) || matches)
}

// named are the sessions a target's session part means, as tmux looks for it: an id, a name,
// the beginning of one name, a pattern of one.
func (s tmuxSight) named(text string) []string {
	if s.sessions[text] != nil {
		return []string{text}
	}
	exact := strings.TrimPrefix(text, "=")
	var like []string
	for id, session := range s.sessions {
		if session.name == exact {
			return []string{id}
		}
		if tmuxLike(text, session.name) {
			like = append(like, id)
		}
	}
	if len(like) != 1 {
		return nil
	}
	return like
}

// means are the sessions a pane target can mean. ⚠ A TARGET THAT NAMES NO SESSION IS LOOKED FOR IN
// THE CURRENT ONE FIRST, as the number of a pane, then as a window, and as a session last
// (measured: `-t 0` is pane 0 there, not the session 0). Which one was current is not told, so
// all that have such a pane or window count. What means nothing here, such as `{last}`, is none.
func (s tmuxSight) means(target string) []string {
	if at := strings.LastIndexAny(target, ":."); at < 0 || strings.HasPrefix(target[at+1:], "%") {
		if sessions := s.panes[target[at+1:]]; sessions != nil {
			return sessions
		}
	}
	session, window, hasSession := strings.Cut(target, ":")
	if !hasSession {
		window = target
	}
	window, _, hasPane := strings.Cut(window, ".")
	among := s.named(session)
	if hasSession && session != "" {
		if window == "" || strings.ContainsAny(window[:1], "!^${+-") {
			return among
		}
	} else {
		among = nil
		for id := range s.sessions {
			among = append(among, id)
		}
	}
	var found []string
	for _, seen := range s.windows {
		has := window != "" && (seen.id == window || seen.index == window || tmuxLike(window, seen.name))
		if !hasSession && !hasPane && seen.active && seen.pane == window {
			has = true
		}
		if has && slices.Contains(among, seen.session) && !slices.Contains(found, seen.session) {
			found = append(found, seen.session)
		}
	}
	if !hasSession {
		for _, id := range s.named(window) {
			if !slices.Contains(found, id) {
				found = append(found, id)
			}
		}
	}
	return found
}
