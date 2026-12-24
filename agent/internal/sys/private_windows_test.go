package sys

import (
	"os"
	"path/filepath"
	"testing"
	"unsafe"

	"golang.org/x/sys/windows"
)

// FILE_ALL_ACCESS, which x/sys does not name.
const fileAllAccess = 0x1F01FF

func TestNativeKeepPrivate(t *testing.T) {
	t.Run("[TC-PDAGENT-582] only this account and SYSTEM may open the file, and what is made in the folder", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "pdmux")
		if err := os.Mkdir(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := KeepPrivate(dir); err != nil {
			t.Fatal(err)
		}
		path := filepath.Join(dir, "agent.json")
		if err := os.WriteFile(path, []byte("{}"), 0o600); err != nil {
			t.Fatal(err)
		}
		check := func(when string) {
			descriptor, err := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
			if err != nil {
				t.Fatal(err)
			}
			acl, _, err := descriptor.DACL()
			if err != nil {
				t.Fatal(err)
			}
			user, err := windows.GetCurrentProcessToken().GetTokenUser()
			if err != nil {
				t.Fatal(err)
			}
			system, err := windows.CreateWellKnownSid(windows.WinLocalSystemSid)
			if err != nil {
				t.Fatal(err)
			}
			// Compare the SIDs, not the text: a built-in account is written as an alias there.
			full := map[string]bool{}
			for i := range uint32(acl.AceCount) {
				var ace *windows.ACCESS_ALLOWED_ACE
				if err := windows.GetAce(acl, i, &ace); err != nil {
					t.Fatal(err)
				}
				if ace.Header.AceType == windows.ACCESS_ALLOWED_ACE_TYPE && ace.Mask == fileAllAccess {
					full[(*windows.SID)(unsafe.Pointer(&ace.SidStart)).String()] = true
				}
			}
			if acl.AceCount != 2 || !full[system.String()] || !full[user.User.Sid.String()] {
				t.Fatalf("%s: %s, want everything for this account and SYSTEM, and nothing for others", when, descriptor)
			}
		}
		check("a new file in the folder")
		if err := KeepPrivate(path); err != nil {
			t.Fatal(err)
		}
		check("the file itself")
	})
}
