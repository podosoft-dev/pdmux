//go:build unix

package cli

import "syscall"

// oNoFollow has an open refuse a link at the path itself (readNoFollow).
const oNoFollow = syscall.O_NOFOLLOW
