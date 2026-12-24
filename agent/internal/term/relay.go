package term

import (
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/log"
)

const (
	// endQuiet is how long the reader of an ended program may bring nothing before its
	// output is taken as over.
	endQuiet = 5 * time.Second
	// endLimit is how long the reader of an ended program is waited for in all, however
	// its output keeps coming.
	endLimit = 15 * time.Second
)

// outputRelay passes a terminal's output from its reader to its consumer, and ends it
// when the reader does not. It is for a terminal whose read cannot be stopped from
// outside, so that an ended program is still told as ended.
type outputRelay struct {
	quiet, limit time.Duration
	// consoleClosed says whether closing the console has returned, for the log.
	consoleClosed func() bool
	logger        *log.Logger
}

// run passes raw on to output and closes output, which nothing else may do.
//
// While the program runs it waits as long as it takes. Once ended is closed, it gives up
// on the reader after quiet without anything new, or after limit of waiting in all. Only
// waiting for the reader counts, never the time the consumer takes to take a chunk. What
// a reader that was given up on still brings is dropped, so it is never blocked.
func (r outputRelay) run(raw <-chan []byte, output chan<- []byte, ended <-chan struct{}) {
	defer close(output)
	left, over := r.limit, false
	for {
		var expired <-chan time.Time
		var since time.Time
		if over {
			since = time.Now()
			expired = time.After(min(r.quiet, left))
		}
		select {
		case <-ended:
			over, ended = true, nil
		case chunk, ok := <-raw:
			if !ok {
				return
			}
			if over {
				left -= time.Since(since)
			}
			output <- chunk
		case <-expired:
			go func() {
				for range raw {
				}
			}()
			r.logger.Warn("Stopped waiting for the output of an ended terminal",
				log.F("consoleClosed", r.consoleClosed()))
			return
		}
	}
}
