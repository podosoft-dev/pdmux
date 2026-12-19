package update

import (
	"slices"
	"testing"
)

func TestEndingBeforeExit(t *testing.T) {
	t.Run("[TC-PDTERM-284] an update ends what must not outlive the old binary, then exits", func(t *testing.T) {
		var order []string
		h := newHarness(t, func(options *Options) {
			options.Exit = func(int) { order = append(order, "exit") }
		})
		h.engine.SetEnding(func() { order = append(order, "ending") })
		h.run()
		if !slices.Equal(order, []string{"ending", "exit"}) {
			t.Fatalf("order = %v, want the ending, then the exit", order)
		}
	})
}
