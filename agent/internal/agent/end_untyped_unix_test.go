//go:build !windows

package agent

import (
	"testing"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

func TestHelloEndUntyped(t *testing.T) {
	t.Run("[TC-PDAUTO-803] the hello says that an end may ask for nobody's typing, where there are native sessions", func(t *testing.T) {
		for _, native := range []bool{true, false} {
			h := start(t, func(options *Options) {
				if native {
					options.NativeSessions, _ = engineAt(t, t.TempDir())
				}
			})
			var hello *protocol.HelloFrame
			waitUntil(t, "the hello", func() bool {
				if frames := framesOf[*protocol.HelloFrame](h); len(frames) > 0 {
					hello = frames[0]
				}
				return hello != nil
			})
			if got := hello.Hello.Terminal.EndUntyped; native != (got != nil && *got) {
				t.Errorf("native sessions %v: endUntyped %v", native, got)
			}
		}
	})
}
