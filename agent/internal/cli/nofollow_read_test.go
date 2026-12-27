//go:build unix

package cli

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

// As root, `install` and `doctor` read files in folders that belong to the service's
// account. A link that account plants there must be refused before anything is opened
// through it: what it points to would be read as root.
func TestRootReadsFollowNoLink(t *testing.T) {
	t.Run("[TC-PDAGENT-516] a system install refuses a link at the config file before it opens what the link points to", func(t *testing.T) {
		dir := t.TempDir()
		// A FIFO opens without blocking here (O_NONBLOCK) and is then refused as not a regular file:
		// that answer says the read went through the link, the link answer says it did not.
		fifo, link := filepath.Join(dir, "fifo"), filepath.Join(dir, "agent.json")
		if err := syscall.Mkfifo(fifo, 0o600); err != nil {
			t.Skip(err)
		}
		if err := os.Symlink(fifo, link); err != nil {
			t.Skip(err)
		}
		data, err := readInstalled(link, true)
		if err == nil || !strings.Contains(err.Error(), "is a link") {
			t.Fatalf("read %q, %v", data, err)
		}
		// A person's own install still follows their link.
		secret := filepath.Join(dir, "mine.json")
		writeFileAt(t, secret, `{"server": "mine"}`, 0o600)
		mine := filepath.Join(dir, "mine-link.json")
		if err := os.Symlink(secret, mine); err != nil {
			t.Skip(err)
		}
		if data, err := readInstalled(mine, false); err != nil || !strings.Contains(string(data), "mine") {
			t.Fatalf("the person's own link: %q %v", data, err)
		}
		// A plain file is read as before.
		if data, err := readInstalled(secret, true); err != nil || !strings.Contains(string(data), "mine") {
			t.Fatalf("a plain file: %q %v", data, err)
		}
	})

	t.Run("[TC-PDAGENT-516] doctor does not read the service record through a link in the state folder", func(t *testing.T) {
		lab := newServiceLab(t, systemAgent, 1000)
		state := filepath.Join(lab.home, "var")
		record := `{"` + systemAgent.recordKey() + `": {"version": "` + AgentVersion + `", "keys": [], "reason": "` + repairNoSudo + `"}}`
		// The record as the agent writes it is read: the doctor line says its reason.
		writeFileAt(t, serviceRecordPath(state), record, 0o600)
		if check := lab.doctor(false); !strings.Contains(check.Detail, repairReasons[repairNoSudo]) {
			t.Fatalf("the plain record is not read: %+v", check)
		}
		// The same record behind a link the service's account put there is not.
		elsewhere := filepath.Join(lab.home, "elsewhere.json")
		writeFileAt(t, elsewhere, record, 0o600)
		if err := os.Remove(serviceRecordPath(state)); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(elsewhere, serviceRecordPath(state)); err != nil {
			t.Skip(err)
		}
		if check := lab.doctor(false); strings.Contains(check.Detail, repairReasons[repairNoSudo]) {
			t.Fatalf("doctor read the record through the link: %+v", check)
		}
		if records := readServiceRecords(state); len(records) != 0 {
			t.Fatalf("read through the link: %+v", records)
		}
	})
}

func TestRootReadRefusesSwapAndHardLink(t *testing.T) {
	t.Run("[TC-PDAGENT-517] a file swapped for a link between the check and the open is refused by the open itself", func(t *testing.T) {
		dir := t.TempDir()
		record, secret := filepath.Join(dir, "service.json"), filepath.Join(dir, "secret.json")
		writeFileAt(t, record, `{"plain": true}`, 0o600)
		writeFileAt(t, secret, `{"secret": true}`, 0o600)
		betweenCheckAndOpen = func(path string) {
			// The folder's account puts a link where the checked file was.
			if err := os.Remove(path); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(secret, path); err != nil {
				t.Fatal(err)
			}
		}
		t.Cleanup(func() { betweenCheckAndOpen = nil })
		data, _, err := readNoFollow(record)
		if !errors.Is(err, errIsLink) {
			t.Fatalf("read %q, %v: the open followed the link it was not to follow", data, err)
		}
	})

	t.Run("[TC-PDAGENT-517] as root, a file reached through a folder another account replaced with a link is not read", func(t *testing.T) {
		// A path with no link on it: the read before the last one takes macOS's /var for another account's link.
		dir, err := filepath.EvalSymlinks(t.TempDir())
		if err != nil {
			t.Fatal(err)
		}
		// The account's state folder sits in a folder it owns; it puts a link there to a folder of root's.
		roots := filepath.Join(dir, "root-owned")
		if err := os.MkdirAll(filepath.Join(roots, "state"), 0o700); err != nil {
			t.Fatal(err)
		}
		writeFileAt(t, filepath.Join(roots, "state", "service.json"), `{"secret": true}`, 0o600)
		home := filepath.Join(dir, "home")
		if err := os.Symlink(roots, home); err != nil {
			t.Skip(err)
		}
		asRoot = func() bool { return true }
		t.Cleanup(func() { asRoot = func() bool { return os.Geteuid() == 0 } })
		through := filepath.Join(home, "state", "service.json")
		if data, _, err := readNoFollow(through); !errors.Is(err, errLinkedPath) {
			t.Fatalf("read %q, %v: a folder on the path was another account's link", data, err)
		}
		// The same file by a path with no link on it: read.
		if data, _, err := readNoFollow(filepath.Join(roots, "state", "service.json")); err != nil || !strings.Contains(string(data), "secret") {
			t.Fatalf("the file by its own path: %q %v", data, err)
		}
		// A link root made (macOS's /var) is part of the system: followed. This test's uid stands for root's.
		systemUID = uint32(os.Getuid())
		t.Cleanup(func() { systemUID = 0 })
		if data, _, err := readNoFollow(through); err != nil || !strings.Contains(string(data), "secret") {
			t.Fatalf("through root's own link: %q %v", data, err)
		}
	})

	t.Run("[TC-PDAGENT-517] as root, a file with another name, or another account's, is not read", func(t *testing.T) {
		dir := t.TempDir()
		record := filepath.Join(dir, "service.json")
		writeFileAt(t, record, `{"plain": true}`, 0o600)
		asRoot = func() bool { return true }
		t.Cleanup(func() { asRoot = func() bool { return os.Geteuid() == 0 } })
		// One name, the folder owner's: read.
		if data, _, err := readNoFollow(record); err != nil || !strings.Contains(string(data), "plain") {
			t.Fatalf("a plain record: %q %v", data, err)
		}
		// A second name for it (as for a file of root's linked into the folder): refused.
		if err := os.Link(record, filepath.Join(dir, "other-name")); err != nil {
			t.Skip(err)
		}
		if data, _, err := readNoFollow(record); !errors.Is(err, errHardLinked) {
			t.Fatalf("a hard-linked record: %q %v", data, err)
		}
		// Not the folder owner's: refused (a test cannot give a file away, so the owner is another uid).
		info, err := os.Stat(record)
		if err != nil {
			t.Fatal(err)
		}
		lone := filepath.Join(dir, "lone.json")
		writeFileAt(t, lone, `{}`, 0o600)
		alone, err := os.Stat(lone)
		if err != nil {
			t.Fatal(err)
		}
		if ownedAlone(alone, os.Getuid()) != nil || !errors.Is(ownedAlone(alone, os.Getuid()+1), errNotOwners) || !errors.Is(ownedAlone(info, os.Getuid()), errHardLinked) {
			t.Fatal("ownedAlone does not tell one name and the owner")
		}
		// Not as root, a person's own read is as before.
		asRoot = func() bool { return false }
		if _, _, err := readNoFollow(record); err != nil {
			t.Fatalf("not as root: %v", err)
		}
	})
}
