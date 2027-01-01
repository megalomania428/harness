// Package run executes a step on the runner in a process group of its own.
package run // cspell:ignore pipefail

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"slices"
	"strings"
	"syscall"
	"time"
)

// hostGrace is how long the traps of a cancelled step may remove its containers.
var hostGrace = 30 * time.Second

const groupPause = 100 * time.Millisecond

// runHost does not use ci.RunCommand: it can neither drop a variable nor end a step with
// anything but SIGKILL, which skips the traps.
func runHost(ctx context.Context, dir string, env []string, script string) error {
	cmd := exec.CommandContext(ctx, "bash", "-euo", "pipefail", "-c", script)
	cmd.Dir, cmd.Env = dir, append(hostEnv(), env...)
	cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	var deadline time.Time
	cmd.Cancel = func() error {
		deadline = time.Now().Add(hostGrace)
		return syscall.Kill(-cmd.Process.Pid, syscall.SIGTERM)
	}
	cmd.WaitDelay = hostGrace
	err := cmd.Run()
	if deadline.IsZero() {
		return err
	}
	return errors.Join(ctx.Err(), err, endGroup(cmd.Process.Pid, deadline))
}

// endGroup waits for the whole group: bash itself dies of SIGTERM at once, while its
// children still run their traps.
func endGroup(pid int, deadline time.Time) error {
	for time.Now().Before(deadline) {
		if errors.Is(syscall.Kill(-pid, 0), syscall.ESRCH) {
			return nil
		}
		time.Sleep(groupPause)
	}
	err := syscall.Kill(-pid, syscall.SIGKILL)
	if err != nil && !errors.Is(err, syscall.ESRCH) {
		return fmt.Errorf("kill the processes of the step: %w", err)
	}
	return nil
}

// hostEnv leaves a step on the runner the same BULGE_* as in a container.
func hostEnv() []string {
	return slices.DeleteFunc(os.Environ(), func(kv string) bool {
		return strings.HasPrefix(kv, "BULGE_") || strings.HasPrefix(kv, "GH_TOKEN=")
	})
}
