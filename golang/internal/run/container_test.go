package run // cspell:ignore esac pipefail

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

// fakePodman puts a podman on PATH that keeps its containers as files in dir and logs
// every call there. onRun handles run, onPull handles pull and image.
func fakePodman(t *testing.T, onRun string, onPull ...string) (dir string) {
	t.Helper()
	dir = t.TempDir()
	fake := `#!/usr/bin/env bash
set -euo pipefail
exec >/dev/null 2>&1
dir=$(dirname -- "$0")
name=${!#}
[[ $1 != run ]] || name=$3
printf '%s %s\n' "$1" "$name" >>"$dir/calls"
case $1 in
	rm) rm -f -- "$dir/container-$name" ;;
	run)
		printf '%s\n' "$@" >"$dir/argv-$name"
		` + onRun + `
		;;
	*)
		` + strings.Join(onPull, "\n") + `
		;;
esac
`
	if err := os.WriteFile(filepath.Join(dir, "podman"), []byte(fake), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	return dir
}

// named lists the last argument, or the container name, of every call with this verb.
func named(t *testing.T, dir, verb string) (names []string) {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(dir, "calls"))
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		t.Fatal(err)
	}
	for line := range strings.Lines(string(data)) {
		got, name, _ := strings.Cut(strings.TrimSuffix(line, "\n"), " ")
		if got == verb {
			names = append(names, name)
		}
	}
	return names
}

// cancelOn cancels the context shortly after the file appears.
func cancelOn(ctx context.Context, cancel context.CancelFunc, file string) {
	go func() {
		for ctx.Err() == nil {
			if _, err := os.Stat(file); err == nil {
				time.Sleep(200 * time.Millisecond)
				cancel()
			}
			time.Sleep(10 * time.Millisecond)
		}
	}()
}

func Test_refresh(t *testing.T) {
	const fail = `[[ $1 != pull ]] || exit 1`
	tests := []struct {
		name    string
		onPull  string
		pause   time.Duration
		cancel  bool
		pulls   int
		exists  int
		wantErr bool
		warning bool
	}{
		{name: "fourth attempt", pulls: 4,
			onPull: `[[ $(grep -c '^pull ' "$dir/calls") -ge 4 ]] || exit 1`},
		{name: "local image", onPull: fail, pulls: 4, exists: 1, warning: true},
		{name: "no image", onPull: "exit 1", pulls: 4, exists: 1, wantErr: true},
		{name: "cancelled during the pause", onPull: fail, pause: time.Minute,
			cancel: true, pulls: 1, wantErr: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			cleanEnv(t)
			previous := pullPause
			t.Cleanup(func() { pullPause = previous })
			pullPause = max(tt.pause, time.Millisecond)
			dir := fakePodman(t, "", tt.onPull)
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			if tt.cancel {
				cancelOn(ctx, cancel, filepath.Join(dir, "calls"))
			}
			log, err := os.Create(filepath.Join(t.TempDir(), "stderr"))
			if err != nil {
				t.Fatal(err)
			}
			defer log.Close()
			stderr := os.Stderr
			os.Stderr = log
			err = refresh(ctx, "image")
			os.Stderr = stderr
			if (err != nil) != tt.wantErr {
				t.Errorf("refresh() error = %v, wantErr %v", err, tt.wantErr)
			}
			if tt.cancel && !errors.Is(err, context.Canceled) {
				t.Errorf("refresh() error = %v, want the cancellation", err)
			}
			pulls, exists := named(t, dir, "pull"), named(t, dir, "image")
			if len(pulls) != tt.pulls || len(exists) != tt.exists {
				t.Errorf("pulls: %q; image exists: %q", pulls, exists)
			}
			data, err := os.ReadFile(log.Name())
			if err != nil {
				t.Fatal(err)
			}
			if strings.Contains(string(data), "using the local image") != tt.warning {
				t.Errorf("stderr: %s", data)
			}
		})
	}
}

func Test_runContainer(t *testing.T) {
	// The container lives until it is removed, whatever happens to the client.
	const stays = `touch "$dir/container-$name"
touch "$dir/ready"
while [[ -e "$dir/container-$name" ]]; do sleep 0.05; done
exit 137`
	const late = `touch "$dir/ready"
sleep 1
touch "$dir/container-$name"
while [[ -e "$dir/container-$name" ]]; do sleep 0.05; done
exit 137`
	tests := []struct {
		name    string
		onRun   string
		cancel  bool
		removed bool
		wantErr bool
	}{
		{name: "success", onRun: "exit 0"},
		{name: "running container", onRun: stays, cancel: true, removed: true,
			wantErr: true},
		{name: "cancelled before the container exists", onRun: late, cancel: true,
			removed: true, wantErr: true},
		{name: "killed client", removed: true, wantErr: true,
			onRun: "touch \"$dir/container-$name\"\nkill -KILL $$"},
		{name: "creation error", onRun: "exit 125", wantErr: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			cleanEnv(t)
			dir := fakePodman(t, tt.onRun)
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			if tt.cancel {
				cancelOn(ctx, cancel, filepath.Join(dir, "ready"))
			}
			err := runContainer(ctx, "own", []string{"run", "--name", "own"})
			if (err != nil) != tt.wantErr {
				t.Errorf("runContainer() error = %v, wantErr %v", err, tt.wantErr)
			}
			if tt.cancel && !errors.Is(err, context.Canceled) {
				t.Errorf("runContainer() error = %v, want the cancellation", err)
			}
			removals := named(t, dir, "rm")
			if (len(removals) > 0) != tt.removed || slices.ContainsFunc(removals,
				func(name string) bool { return name != "own" }) {
				t.Errorf("removals: %q", removals)
			}
			if _, err := os.Stat(filepath.Join(dir, "container-own")); err == nil {
				t.Error("the container is left")
			}
		})
	}
}
