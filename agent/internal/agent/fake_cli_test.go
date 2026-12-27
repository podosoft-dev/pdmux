package agent

import (
	"runtime"
	"strings"
)

// fakeCLI is the sh script of a program that stands for a CLI, named by its file.
// On macOS the process of a script is named after its shell (comm `bash`, argv[0]
// `/bin/sh`), unlike on Linux, so there the script starts bash again under its own path.
func fakeCLI(script string) string {
	if runtime.GOOS != "darwin" {
		return script
	}
	return "#!/bin/bash\n[ \"$PDMUX_FAKE_CLI\" = $$ ] || PDMUX_FAKE_CLI=$$ exec -a \"$0\" /bin/bash \"$0\" \"$@\"\n" +
		strings.TrimPrefix(script, "#!/bin/sh\n")
}
