//go:build windows

package activity

import (
	"errors"
	"os"
)

// lockRecord refuses on Windows, where this agent keeps no tool records.
func lockRecord(string) (*os.File, func(), error) {
	return nil, nil, errors.New("tool records are not kept on Windows")
}
