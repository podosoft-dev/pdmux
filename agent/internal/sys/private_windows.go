package sys

import (
	"os"

	"golang.org/x/sys/windows"
)

// PrivateDescriptor allows this account and SYSTEM, and nobody else. inherit makes what is
// created in a folder the same.
func PrivateDescriptor(inherit bool) (string, error) {
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return "", err
	}
	flags := ""
	if inherit {
		flags = "OICI"
	}
	return "D:P(A;" + flags + ";GA;;;SY)(A;" + flags + ";GA;;;" + user.User.Sid.String() + ")", nil
}

// KeepPrivate lets only this account and SYSTEM at path. A mode does not do that here:
// Windows has none, and a new file has the rights of the folder it is in.
func KeepPrivate(path string) error {
	info, err := os.Stat(path)
	if err != nil {
		return err
	}
	sddl, err := PrivateDescriptor(info.IsDir())
	if err != nil {
		return err
	}
	descriptor, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		return err
	}
	acl, _, err := descriptor.DACL()
	if err != nil {
		return err
	}
	return windows.SetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION, nil, nil, acl, nil)
}
