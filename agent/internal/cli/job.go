package cli

import (
	"fmt"
	"os"

	"github.com/podosoft-dev/pdmux/agent/internal/jobs"
)

// commandJob is the process beside one detached job (internal/jobs). The agent starts it
// and hands it the job through its standard input; nobody types it, so the help does not
// name it. ⚠ NOT BOUND TO MAIN'S CONTEXT: that one ends with the first SIGTERM, and the
// supervisor has to end the job's processes before it goes.
func commandJob(argv []string, deps Deps) int {
	if !jobs.Supported || len(argv) != 1 {
		fmt.Fprintln(deps.Stderr, "job is started by the agent itself")
		return exitRefused
	}
	return jobs.Supervise(argv[0], os.Stdin, os.Stdout)
}
