package term

// platformTerminalEnv is the identity: ConPTY has no locale variables to supply.
func platformTerminalEnv(base []string) []string { return base }
