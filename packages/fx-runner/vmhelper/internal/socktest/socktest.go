// Package socktest lets tests that need a Unix socket skip, with a clear reason, where the sandbox
// they run in refuses socket(AF_UNIX): the fx-runner check sandbox does so on purpose (EPERM from
// socket), and nothing here should loosen that. Any other failure still fails the test.
package socktest

import (
	"errors"
	"net"
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

// SkipReason is the one line printed when a test is skipped.
const SkipReason = "Unix sockets are blocked by the sandbox (socket: EPERM/EACCES); this test runs in unsandboxed CI"

// Decide turns the result of a probe listen into a verdict: skip is true for a refusal of socket()
// by the sandbox, fail is the error to report for anything else, and both are zero on success.
func Decide(err error) (skip bool, fail error) {
	if err == nil {
		return false, nil
	}
	var se *os.SyscallError
	if errors.As(err, &se) && se.Syscall == "socket" &&
		(errors.Is(se.Err, syscall.EPERM) || errors.Is(se.Err, syscall.EACCES)) {
		return true, nil
	}
	return false, err
}

type tb interface {
	Helper()
	Skip(args ...any)
	Fatalf(format string, args ...any)
}

func check(t tb, listen func(path string) (net.Listener, error), dir string) {
	t.Helper()
	ln, err := listen(filepath.Join(dir, "p.sock"))
	if ln != nil {
		ln.Close()
	}
	skip, fail := Decide(err)
	if skip {
		t.Skip(SkipReason)
	}
	if fail != nil {
		t.Fatalf("probe listen on a Unix socket failed: %v", fail)
	}
}

// SkipIfUnixSocketsBlocked skips the calling test when the sandbox refuses Unix sockets.
func SkipIfUnixSocketsBlocked(t *testing.T) {
	t.Helper()
	// A short directory keeps the path under the sun_path limit.
	dir, err := os.MkdirTemp("", "sk")
	if err != nil {
		t.Fatalf("temp dir: %v", err)
	}
	defer os.RemoveAll(dir)
	check(t, func(p string) (net.Listener, error) { return net.Listen("unix", p) }, dir)
}
