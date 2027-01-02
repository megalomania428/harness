// Package run keeps the container of a step from outliving the command.
package run // cspell:ignore pipefail userns

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"time"

	ci "github.com/megalomania428/go-lib-ci"
)

const (
	// stopGrace is how long a client may take to exit once its context is cancelled.
	stopGrace     = 10 * time.Second
	removeTimeout = 30 * time.Second
	removePause   = 200 * time.Millisecond
	pullRetries   = 3
)

var pullPause = 5 * time.Second

// passed are the variables of the runner that a container gets when they are set.
var passed = []string{
	"GITHUB_REF_TYPE", "GITHUB_RUN_NUMBER", "GITHUB_RUN_ATTEMPT",
	"HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "SOCKS_PROXY", "socks_proxy",
	"ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy",
}

// Container runs scripts in an image, a new container for each. Temp is the HOME and the
// TMPDIR shared by all of them.
type Container struct {
	Temp               string
	root, image, cache string
}

// NewContainer refreshes the image. The caller closes the container to remove Temp.
func NewContainer(ctx context.Context, root, image string) (*Container, error) {
	cache, err := cacheDir()
	if err != nil {
		return nil, err
	}
	if err := refresh(ctx, image); err != nil {
		return nil, err
	}
	temp, err := filepath.Abs(os.TempDir()) // podman refuses a relative mount point.
	if err == nil {
		temp, err = os.MkdirTemp(temp, "bulge-")
	}
	if err != nil {
		return nil, err
	}
	return &Container{Temp: temp, root: root, image: image, cache: cache}, nil
}

// Close removes the temporary directory. A step may leave read-only directories there,
// as a Go module cache does. WalkDir reads them after the chmod and follows no link.
func (c *Container) Close() error {
	_ = filepath.WalkDir(c.Temp, func(path string, d fs.DirEntry, err error) error {
		if err == nil && d.IsDir() {
			_ = os.Chmod(path, 0o700) // RemoveAll reports what this could not fix.
		}
		return nil
	})
	return os.RemoveAll(c.Temp)
}

// Run executes the script with bash in dir of the mounted repository.
func (c *Container) Run(ctx context.Context, dir string, env []string, script string,
) error {
	name := "bulge-" + rand.Text()
	args := []string{"run", "--name", name, "--rm", "--init", "--network=host",
		"--userns=keep-id", "--entrypoint", "bash", "--workdir", dir}
	for _, path := range []string{c.root, c.cache, c.Temp} {
		args = append(args, "--volume", path+":"+path)
	}
	for _, kv := range append([]string{"HOME=" + c.Temp, "TMPDIR=" + c.Temp,
		"npm_config_cache=" + filepath.Join(c.cache, "npm")}, env...) {
		args = append(args, "--env", kv)
	}
	args = append(args, passedEnv()...)
	args = append(args, "--", c.image, "-euo", "pipefail", "-c", script)
	return runContainer(ctx, name, args)
}

// Podman runs a container with the variables of the runner: args are the options, the
// image and its command. Its output goes to stderr, apart from the outputs on stdout.
func Podman(ctx context.Context, args []string) error {
	name := "bulge-" + rand.Text()
	all := append([]string{"run", "--name", name, "--rm", "--network=host"}, passedEnv()...)
	return runContainer(ctx, name, append(all, args...), ci.WithCommandStdout(os.Stderr))
}

func passedEnv() (args []string) {
	for _, key := range passed {
		if os.Getenv(key) != "" {
			args = append(args, "--env", key)
		}
	}
	return args
}

// refresh pulls the image and falls back to the local one.
func refresh(ctx context.Context, image string) error {
	err := ci.Retry(ctx, ci.RetryOptions{
		Name: "podman pull " + image,
		BackoffOptions: ci.BackoffOptions{MaxRetries: pullRetries,
			BackoffInitial: pullPause, BackoffCap: pullPause},
	}, func(ctx context.Context) error {
		return ci.RunCommand(ctx, ci.WithCommand("podman", "pull", "--quiet", "--", image),
			ci.WithCommandStdout(io.Discard))
	})
	if err == nil {
		return nil
	}
	err = fmt.Errorf("pull %s: %w", image, err)
	if ctx.Err() != nil {
		return err
	}
	if local := ci.RunCommand(ctx,
		ci.WithCommand("podman", "image", "exists", image)); local != nil {
		return errors.Join(err, local)
	}
	fmt.Fprintf(os.Stderr, "warning: %v; using the local image\n", err)
	return nil
}

// runContainer runs a podman run command whose container has a name of its own. A
// cancelled context must not just kill the client: that leaves the container running.
func runContainer(ctx context.Context, name string, args []string,
	opts ...ci.CommandOption) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	clientCtx, kill := context.WithCancel(context.WithoutCancel(ctx))
	defer kill()
	done := make(chan error, 1)
	opts = append(opts, ci.WithCommand("podman", args...))
	go func() { done <- ci.RunCommand(clientCtx, opts...) }()
	remove := func() error {
		limit, cancel := context.WithTimeout(context.WithoutCancel(ctx), removeTimeout)
		defer cancel()
		return ci.RunCommand(limit, ci.WithCommandStdout(io.Discard),
			ci.WithCommand("podman", "rm", "--force", "--ignore", "--time", "0", "--", name))
	}
	select {
	case err := <-done:
		// A signal to the process group may end the client before ctx is cancelled.
		if ctx.Err() == nil && !signaled(err) {
			return err
		}
		return errors.Join(ctx.Err(), err, remove())
	case <-ctx.Done():
	}
	grace := time.After(stopGrace)
	for {
		// The client may not have created the container yet, so this repeats until it
		// exits; only the error of the last removal matters.
		_ = remove()
		select {
		case err := <-done:
			return errors.Join(ctx.Err(), err, remove())
		case <-grace:
			kill()
		case <-time.After(removePause):
		}
	}
}

func signaled(err error) bool {
	var exit *exec.ExitError
	return errors.As(err, &exit) && exit.ExitCode() == -1
}
