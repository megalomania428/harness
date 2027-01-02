// Package run executes the steps of a test job on the runner or in a container.
package run

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"

	"github.com/megalomania428/harness/golang/internal/deps"
	"github.com/megalomania428/harness/golang/internal/manifest"
)

// Target runs the steps of the named job up to the first failed one.
func Target(ctx context.Context, root string, p manifest.Package, target string,
) (err error) {
	jobs := slices.Concat(p.Pre, p.Post)
	index := slices.IndexFunc(jobs, func(job manifest.Job) bool {
		return job.Target == target
	})
	if index < 0 {
		return fmt.Errorf("unknown job %q of %s in BULGE_TARGET", target, p.Name)
	}
	if err := deps.Check(root, p); err != nil {
		return err
	}
	cache, err := cacheDir()
	if err != nil {
		return err
	}
	dir := filepath.Join(root, p.Dir)
	env := []string{"BULGE_PACKAGE_DIR=" + dir, "BULGE_DEPS_DIR=" + deps.Dir(root, p),
		"BULGE_CACHE_DIR=" + cache}
	if index >= len(p.Pre) {
		file, err := tarball(root, p)
		if err != nil {
			return err
		}
		env = append(env, "BULGE_TARBALL="+file)
	}
	job, execute := jobs[index], runHost
	if !job.Host {
		container, openErr := NewContainer(ctx, root, job.Image)
		if openErr != nil {
			return openErr
		}
		defer func() { err = errors.Join(err, container.Close()) }()
		execute = container.Run
	}
	for i, script := range job.Steps {
		fmt.Fprintf(os.Stderr, "==> %s: step %d of %d\n", target, i+1, len(job.Steps))
		if err := execute(ctx, dir, env, script); err != nil {
			return fmt.Errorf("%s: step %d: %w", target, i+1, err)
		}
	}
	return nil
}

func tarball(root string, p manifest.Package) (string, error) {
	dir := p.OutDir(root)
	entries, err := os.ReadDir(dir)
	if err == nil && (len(entries) != 1 || !entries[0].Type().IsRegular()) {
		err = fmt.Errorf("found %d entries", len(entries))
	}
	if err != nil {
		return "", fmt.Errorf("%s: expected one tarball and nothing else: %w; "+
			"run bulge pack, or bulge fetch for the tarball of a draft, with BULGE_PACKAGE=%s",
			dir, err, p.Name)
	}
	return filepath.Join(dir, entries[0].Name()), nil
}

// cacheDir also creates the npm part: podman refuses to mount a missing directory.
func cacheDir() (string, error) {
	dir := os.Getenv("BULGE_CACHE_DIR")
	if dir == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return "", err
		}
		dir = filepath.Join(home, ".cache", "bulge")
	}
	dir, err := filepath.Abs(dir)
	if err != nil {
		return "", err
	}
	return dir, os.MkdirAll(filepath.Join(dir, "npm"), 0o750)
}
