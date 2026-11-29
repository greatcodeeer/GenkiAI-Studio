package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base32"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// Machine identity (reconnect approval, Ethan 2026-10-13): Studio asks the project once per boot of this machine before
// a saved pairing may run work again. The machine proves who it is with a persistent Ed25519 key (one per machine user,
// shared by every pairing) and says which boot it is in; Studio remembers the approved boot (or trusts the key).
// The byte formats below are the contract with client/server/src/remote-assist/ and must not drift.

// Identity is this machine's key and boot, as sent in enroll and hello.
type Identity struct {
	priv ed25519.PrivateKey
	Pub  string // base64url (no padding) of the raw 32-byte public key
	FP   string // fingerprint people compare on the approval card: XXXX-XXXX-XXXX-XXXX
	Boot string // wireBoot of this boot's id
}

type machineKeyFile struct {
	V    int    `json:"v"`
	Seed string `json:"seed"` // base64url (no padding) of the 32-byte Ed25519 seed
}

func machineKeyPath() (string, error) {
	root, err := configRoot()
	if err != nil {
		return "", err
	}
	return filepath.Join(root, "machine.key"), nil
}

// loadIdentity reads (or on first need creates) machine.key and works out the current boot.
func loadIdentity() (*Identity, error) {
	path, err := machineKeyPath()
	if err != nil {
		return nil, err
	}
	priv, err := loadOrCreateKey(path)
	if err != nil {
		return nil, err
	}
	boot, err := currentBoot()
	if err != nil {
		return nil, err
	}
	return newIdentity(priv, boot), nil
}

func newIdentity(priv ed25519.PrivateKey, boot string) *Identity {
	pub := priv.Public().(ed25519.PublicKey)
	return &Identity{priv: priv, Pub: base64.RawURLEncoding.EncodeToString(pub), FP: fingerprint(pub), Boot: boot}
}

// loadOrCreateKey: the key file appears complete or not at all (temp file + link), and when two copies start at once
// for the first time the first one to land wins and both use it.
func loadOrCreateKey(path string) (ed25519.PrivateKey, error) {
	if priv, err := readKey(path); err == nil || !errors.Is(err, os.ErrNotExist) {
		return priv, err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	seed := make([]byte, ed25519.SeedSize)
	if _, err := rand.Read(seed); err != nil {
		return nil, err
	}
	raw, _ := json.Marshal(machineKeyFile{V: 1, Seed: base64.RawURLEncoding.EncodeToString(seed)})
	tmp := path + "." + randomHex(8) + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return nil, err
	}
	defer os.Remove(tmp)
	if err := os.Link(tmp, path); err != nil && !errors.Is(err, os.ErrExist) {
		// no hard links on this file system: rename (a racing first start may then replace ours — both read it back)
		if _, statErr := os.Stat(path); errors.Is(statErr, os.ErrNotExist) {
			if err := os.Rename(tmp, path); err != nil {
				return nil, err
			}
		}
	}
	return readKey(path)
}

func readKey(path string) (ed25519.PrivateKey, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var f machineKeyFile
	if err := json.Unmarshal(raw, &f); err != nil {
		return nil, fmt.Errorf("%s is not a machine key: %v", path, err)
	}
	seed, err := base64.RawURLEncoding.DecodeString(f.Seed)
	if f.V != 1 || err != nil || len(seed) != ed25519.SeedSize {
		return nil, fmt.Errorf("%s is not a machine key (version %d, seed of %d bytes)", path, f.V, len(seed))
	}
	return ed25519.NewKeyFromSeed(seed), nil
}

// fingerprint = RFC 4648 base32 of sha256(raw public key), first 16 characters, grouped by four.
func fingerprint(pub []byte) string {
	sum := sha256.Sum256(pub)
	s := base32.StdEncoding.WithPadding(base32.NoPadding).EncodeToString(sum[:])[:16]
	return s[0:4] + "-" + s[4:8] + "-" + s[8:12] + "-" + s[12:16]
}

// sign answers Studio's challenge: Ed25519 over "genkiai-assist hello v1\n<hostId>\n<boot>\n<nonce>", base64url.
func (id *Identity) sign(hostID, nonce string) string {
	msg := "genkiai-assist hello v1\n" + hostID + "\n" + id.Boot + "\n" + nonce
	return base64.RawURLEncoding.EncodeToString(ed25519.Sign(id.priv, []byte(msg)))
}

// tokenHostID is the host id Studio knows this pairing by: the middle part of the token `ra1.<hostId>.<secret>`
// (the same as the saved hostId; the token is what Studio actually checks).
func tokenHostID(st *HostState) string {
	if parts := strings.Split(st.Token, "."); len(parts) == 3 && parts[0] == "ra1" && parts[1] != "" {
		return parts[1]
	}
	return st.HostID
}

// wireBoot hides the raw boot id: lowercase hex of sha256("genkiai-assist boot\n" + raw), first 32 characters.
func wireBoot(raw string) string {
	sum := sha256.Sum256([]byte("genkiai-assist boot\n" + raw))
	return hex.EncodeToString(sum[:])[:32]
}

// currentBoot is the wire boot of this boot. GENKIAI_ASSIST_BOOT_ID stands in for the raw id (tests / smokes: one value
// = one boot of the machine).
func currentBoot() (string, error) {
	raw := os.Getenv("GENKIAI_ASSIST_BOOT_ID")
	if raw == "" {
		var err error
		if raw, err = rawBootID(); err != nil {
			return "", err
		}
	}
	return wireBoot(raw), nil
}

func randomHex(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}
