package activity

import "strings"

// envOf is name's value in entries of the form NAME=value, "" for none.
func envOf(entries []string, name string) string {
	for _, entry := range entries {
		if value, ok := strings.CutPrefix(entry, name+"="); ok {
			return value
		}
	}
	return ""
}

// inFront is whether a process has its terminal: not stopped, and of the group that the
// terminal has in front. In no terminal there is no such group.
func inFront(pgid, front int, stopped bool) bool {
	return !stopped && (front <= 0 || front == pgid)
}
