package fs

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The fingerprints of files made of a known byte pattern, as the agent computes them when it commits a file: the digest of
// the chunks' own digests joined, not of the bytes. The API's save step makes the same value in TypeScript and reads this same
// file (`issue-save.spec.ts`), so the two cannot drift apart unseen. Set PDMUX_WRITE_FIXTURE=1 to write the file again.
const fingerprintFixture = "testdata/transfer-fingerprints.json"

type fingerprintCase struct {
	Size        int    `json:"size"`
	Fingerprint string `json:"fingerprint"`
}

// fingerprintBytes: byte i is (i*31+7) mod 251, so a chunk boundary does not fall on a repeat.
func fingerprintBytes(size int) []byte {
	data := make([]byte, size)
	for i := range data {
		data[i] = byte((i*31 + 7) % 251)
	}
	return data
}

func TestTransferFingerprintFixture(t *testing.T) {
	sizes := []int{0, 1000, DefaultChunkBytes + 7}
	root, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	got := []fingerprintCase{}
	for _, size := range sizes {
		name := "file.bin"
		if err := root.WriteFile(name, fingerprintBytes(size), 0o600); err != nil {
			t.Fatal(err)
		}
		hashes, err := transferHashes(root, name, size)
		if err != nil {
			t.Fatal(err)
		}
		got = append(got, fingerprintCase{Size: size, Fingerprint: transferDigest(strings.Join(hashes, ""))})
	}
	if os.Getenv("PDMUX_WRITE_FIXTURE") == "1" {
		text, _ := json.MarshalIndent(got, "", "  ")
		if err := os.WriteFile(filepath.FromSlash(fingerprintFixture), append(text, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	text, err := os.ReadFile(filepath.FromSlash(fingerprintFixture))
	if err != nil {
		t.Fatal(err)
	}
	var want []fingerprintCase
	if err := json.Unmarshal(text, &want); err != nil {
		t.Fatal(err)
	}
	if len(want) != len(got) {
		t.Fatalf("fixture holds %d cases, the agent made %d", len(want), len(got))
	}
	for i := range got {
		if got[i] != want[i] {
			t.Errorf("size %d: the agent says %s, the fixture %s", got[i].Size, got[i].Fingerprint, want[i].Fingerprint)
		}
	}
}
