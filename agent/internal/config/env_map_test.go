package config

import "testing"

func TestNativeEnvMap(t *testing.T) {
	t.Run("[TC-PDAGENT-577] a variable is found by its usual name on Windows, however it is written there", func(t *testing.T) {
		environ := []string{"Path=C:\\bin", "pdmux_server=https://pdmux.example.com", "=C:=C:\\work"}
		got := envMap("windows", environ)
		if got["PATH"] != "C:\\bin" || got["PDMUX_SERVER"] != "https://pdmux.example.com" {
			t.Fatalf("windows = %v", got)
		}
		got = envMap("linux", environ)
		if got["PATH"] != "" || got["Path"] != "C:\\bin" {
			t.Fatalf("linux = %v", got)
		}
	})
}
