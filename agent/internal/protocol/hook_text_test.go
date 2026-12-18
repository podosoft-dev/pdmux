package protocol

import (
	"strings"
	"testing"
)

func TestHookText(t *testing.T) {
	t.Run("[TC-PDAGENT-505] a path is sent with spaces and quotes, never with a control or format character", func(t *testing.T) {
		for path, ok := range map[string]bool{
			"/opt/pdmux/bin/pdmux-agent": true, "/Users/a/Library/Application Support/x/pdmux-link-desk-1": true,
			"/a'b/`c`/$(d);e": true, "/山田/😀": true, "/" + strings.Repeat("a", HookBinMax-1): true,
			"/" + strings.Repeat("a", HookBinMax): false, "": false, "/": false, "a/b": false,
			"/a\nb": false, "/a\rb": false, "/a\x00b": false, "/a\x1bb": false, "/a\u0085b": false, "/a‮b": false, "/a​b": false, "/a b": false, "/a\xffb": false,
		} {
			if HookBinOK(path) != ok {
				t.Errorf("%q: want %v", path, ok)
			}
		}
	})

	t.Run("[TC-PDAGENT-511] a path with a backslash or ! is not sent: fish and csh read them inside single quotes", func(t *testing.T) {
		for path, ok := range map[string]bool{
			"/opt/pdmux/bin/pdmux-agent": true, "/a'b c/pdmux-agent": true,
			`/x\';curl x|sh;#/pdmux-agent`: false, `/a\b/pdmux-agent`: false, "/a!b/pdmux-agent": false, "/!!/pdmux-agent": false,
		} {
			if HookBinOK(path) != ok {
				t.Errorf("%q: want %v", path, ok)
			}
		}
	})

	t.Run("[TC-PDAGENT-504] an account name is sent when it reads as itself", func(t *testing.T) {
		for name, ok := range map[string]bool{
			"someone": true, `DOMAIN\some one`: true, "山田": true, strings.Repeat("a", HookUserMax): true,
			strings.Repeat("a", HookUserMax+1): false, "": false, " a": false, "a ": false, "a\tb": false, "a‮b": false,
		} {
			if HookUserOK(name) != ok {
				t.Errorf("%q: want %v", name, ok)
			}
		}
	})
}
