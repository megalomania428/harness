package run

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

func Test_runHost(t *testing.T) {
	// The first line records the group, which bash leads.
	const group = `echo $$ >group
`
	// Both processes of these steps write to a file of their own while they live.
	const child = `bash -c 'trap "" TERM; touch ready
while :; do echo >>child; sleep 0.1; done' &
`
	const deafBash = group + `trap "" TERM
` + child + `while :; do echo >>bash; sleep 0.1; done`
	// bash dies of SIGTERM at once, so only the wait for the group spares the child.
	const deafChild = group + child + `wait`
	// With these margins no constant wait passes both the 1s and the 8s pause.
	const early, late = time.Second, 4 * time.Second
	tests := []struct {
		name   string
		script string
		before bool
		grace  time.Duration
		marker bool
		alive  []string
	}{
		{name: "trap of a child", grace: 10 * time.Second, marker: true,
			script: group + `bash -c 'trap "sleep 0.5; touch marker; exit 0" TERM
touch ready
sleep 60 & wait'
true`},
		{name: "ignored TERM", grace: time.Second, script: deafBash,
			alive: []string{"bash", "child"}},
		{name: "ignored TERM, long pause", grace: 8 * time.Second, script: deafBash,
			alive: []string{"bash", "child"}},
		{name: "child ignores TERM", grace: time.Second, script: deafChild,
			alive: []string{"child"}},
		{name: "child ignores TERM, long pause", grace: 8 * time.Second, script: deafChild,
			alive: []string{"child"}},
		{name: "cancelled before the start", script: "touch ran", grace: time.Second,
			before: true},
	}
	if hostGrace < 30*time.Second {
		t.Errorf("hostGrace = %v, want at least 30s for the traps of a step", hostGrace)
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			cleanEnv(t)
			previous := hostGrace
			t.Cleanup(func() { hostGrace = previous })
			hostGrace = tt.grace
			dir := t.TempDir()
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			var cancelled time.Time // Set before ctx is done, read after runHost saw it.
			if tt.before {
				cancel()
			} else {
				stop := func() {
					cancelled = time.Now()
					cancel()
				}
				cancelOn(ctx, stop, filepath.Join(dir, "ready"))
			}
			start := time.Now()
			err := runHost(ctx, dir, nil, tt.script)
			returned := time.Now()
			if !errors.Is(err, context.Canceled) {
				t.Errorf("runHost() error = %v, want the cancellation", err)
			}
			if spent := time.Since(start); spent > 30*time.Second {
				t.Errorf("runHost() took %v", spent)
			}
			if _, err := os.Stat(filepath.Join(dir, "ran")); err == nil {
				t.Error("the step ran")
			}
			_, err = os.Stat(filepath.Join(dir, "marker"))
			if (err == nil) != tt.marker {
				t.Errorf("marker: %v, want %v", err, tt.marker)
			}
			if tt.before {
				return
			}
			pid, err := strconv.Atoi(lines(t, filepath.Join(dir, "group"))[0])
			if err != nil {
				t.Fatal(err)
			}
			// A killed orphan stays in the group until init reaps it.
			deadline := time.Now().Add(5 * time.Second)
			for !errors.Is(syscall.Kill(-pid, 0), syscall.ESRCH) {
				if time.Now().After(deadline) {
					t.Fatal("processes of the group are left")
				}
				time.Sleep(10 * time.Millisecond)
			}
			if tt.alive == nil {
				return
			}
			if spent := returned.Sub(cancelled); spent > tt.grace+late {
				t.Errorf("runHost() returned %v after the cancellation, want %v", spent,
					tt.grace)
			}
			for _, name := range tt.alive {
				info, err := os.Stat(filepath.Join(dir, name))
				if err != nil {
					t.Fatal(err)
				}
				if lived := info.ModTime().Sub(cancelled); lived < tt.grace-early {
					t.Errorf("%s lived %v after the cancellation, want %v", name, lived, tt.grace)
				}
			}
		})
	}
}

func Test_runHost_stdin(t *testing.T) {
	cleanEnv(t)
	in, out, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer in.Close()
	defer out.Close()
	if _, err := out.WriteString("input\n"); err != nil {
		t.Fatal(err)
	}
	stdin := os.Stdin
	t.Cleanup(func() { os.Stdin = stdin })
	os.Stdin = in
	// read returns 1 at the end of file and more than 128 when it times out.
	const script = `rc=0
read -r -t 5 line || rc=$?
[[ $rc == 1 && -z $line ]]`
	if err := runHost(t.Context(), t.TempDir(), nil, script); err != nil {
		t.Errorf("runHost() error = %v, want an empty stdin", err)
	}
}

func Test_runHost_background(t *testing.T) {
	cleanEnv(t)
	dir := t.TempDir()
	file := filepath.Join(dir, "pid")
	t.Cleanup(func() {
		data, err := os.ReadFile(file)
		if err != nil {
			return
		}
		pid, err := strconv.Atoi(strings.TrimSpace(string(data)))
		if err == nil {
			err = syscall.Kill(pid, syscall.SIGKILL)
		}
		if err != nil && !errors.Is(err, syscall.ESRCH) {
			t.Error(err)
		}
	})
	const script = `sleep 60 >/dev/null 2>&1 &
echo $! >pid
exit 7`
	if err := runHost(t.Context(), dir, nil, script); err == nil {
		t.Fatal("runHost() error = nil, want the failure of the step")
	}
	time.Sleep(200 * time.Millisecond) // A signal to the group would take effect by now.
	stat, err := os.ReadFile(fmt.Sprintf("/proc/%s/stat", lines(t, file)[0]))
	if err != nil || strings.Contains(string(stat), ") Z ") {
		t.Errorf("the background process is gone: %s %v", stat, err)
	}
}
