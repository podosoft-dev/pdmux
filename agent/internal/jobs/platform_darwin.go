package jobs

// becomeReaper: macOS has no such thing. A process that left the job's session before its
// parent ended, and was never seen, is not found again (tree).
func becomeReaper() {}

// childless: without becomeReaper, to have no child says nothing about the job.
func childless() (none, sure bool) { return false, false }
