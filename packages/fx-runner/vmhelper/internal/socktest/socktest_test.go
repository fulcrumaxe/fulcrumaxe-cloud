package socktest

import (
	"errors"
	"net"
	"os"
	"syscall"
	"testing"
)

type fakeT struct {
	skipped, failed bool
}

func (f *fakeT) Helper()               {}
func (f *fakeT) Skip(...any)           { f.skipped = true }
func (f *fakeT) Fatalf(string, ...any) { f.failed = true }

func opErr(sys string, e error) error {
	return &net.OpError{Op: "listen", Net: "unix", Err: os.NewSyscallError(sys, e)}
}

func TestDecisionLogic(t *testing.T) {
	cases := []struct {
		name         string
		err          error
		skip, failed bool
	}{
		{"success proceeds", nil, false, false},
		{"socket EPERM skips", opErr("socket", syscall.EPERM), true, false},
		{"socket EACCES skips", opErr("socket", syscall.EACCES), true, false},
		{"bind EPERM fails", opErr("bind", syscall.EPERM), false, true},
		{"socket EMFILE fails", opErr("socket", syscall.EMFILE), false, true},
		{"generic error fails", errors.New("boom"), false, true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			ft := &fakeT{}
			check(ft, func(string) (net.Listener, error) { return nil, c.err }, t.TempDir())
			if ft.skipped != c.skip || ft.failed != c.failed {
				t.Fatalf("skipped=%v failed=%v, want skipped=%v failed=%v", ft.skipped, ft.failed, c.skip, c.failed)
			}
		})
	}
}
