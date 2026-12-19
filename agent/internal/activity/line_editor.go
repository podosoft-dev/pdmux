package activity

// editing are the shells that read their command line with an editor of their own,
// which takes the terminal out of line mode while it waits for a command and puts
// it back before it runs one.
var editing = map[string]bool{"bash": true, "zsh": true, "fish": true}

// LineEditorOpen says whether the shell pid waits at its prompt, read off the mode of
// its terminal: raw while the shell's line editor is open, line mode while the shell
// runs something itself (a start file, a loop, `wait`), which the foreground process
// group does not show. known is false where that cannot be told: a shell that edits
// nothing (dash), or a platform or terminal this agent cannot ask.
func LineEditorOpen(pid int, comm string) (open, known bool) {
	lineMode, ok := terminalLineMode(pid)
	switch {
	case !ok:
		return false, false
	case !lineMode:
		return true, true
	}
	return false, editing[comm]
}

// ShellAtPrompt is the name of the process pid and LineEditorOpen of it.
func (o *Observer) ShellAtPrompt(pid int) (comm string, open, known bool) {
	table, ok := o.snapshot()
	if !ok {
		return "", false, false
	}
	proc, ok := table.Proc(pid)
	if !ok {
		return "", false, false
	}
	open, known = LineEditorOpen(pid, proc.Comm)
	return proc.Comm, open, known
}
