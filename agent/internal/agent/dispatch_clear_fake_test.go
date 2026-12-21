package agent

import "context"

// The sessions the other specs script start with nothing typed at their shell, so their
// line is cleared as they stand. Clearing is read against real shells, and against one
// that does not take the key, in dispatch_clear_test.go and dispatch_clear_unix_test.go.

func (s *scripted) clear(context.Context) (dispatchLook, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.looks[min(max(s.looked-1, 0), len(s.looks)-1)], nil
}

func (s *dialog) clear(ctx context.Context) (dispatchLook, error)      { return s.look(ctx) }
func (s *planDialog) clear(ctx context.Context) (dispatchLook, error)  { return s.look(ctx) }
func (s *inlineShell) clear(ctx context.Context) (dispatchLook, error) { return s.look(ctx) }
func (c *printedCLI) clear(ctx context.Context) (dispatchLook, error)  { return c.look(ctx) }
func (c *dialogsCLI) clear(ctx context.Context) (dispatchLook, error)  { return c.look(ctx) }
func (c *warningCLI) clear(ctx context.Context) (dispatchLook, error)  { return c.look(ctx) }
func (c *queuedCLI) clear(ctx context.Context) (dispatchLook, error)   { return c.look(ctx) }
func (r *raceTarget) clear(ctx context.Context) (dispatchLook, error)  { return r.look(ctx) }
func (c *soonCLI) clear(ctx context.Context) (dispatchLook, error)     { return c.inner.clear(ctx) }
