// Command bulge prepares the draft or the release with its ensure-release command.
package main

import (
	"context"
	"errors"
	"os"
	"strconv"
	"strings"

	"github.com/megalomania428/harness/golang/internal/manifest"
	"github.com/megalomania428/harness/golang/internal/notes"
	"github.com/megalomania428/harness/golang/internal/release"
)

// runEnsureRelease writes the output release_id, except in a dry run.
func runEnsureRelease(ctx context.Context, root string) error {
	publisher, err := release.NewPublisher(os.Stderr)
	if err != nil {
		return err
	}
	target, err := releaseTarget(ctx, root, publisher.DryRun)
	if err != nil {
		return err
	}
	id, err := publisher.Ensure(ctx, target)
	if err != nil || publisher.DryRun {
		return err
	}
	return writeOutputs("release_id=" + strconv.FormatInt(id, 10))
}

func releaseTarget(ctx context.Context, root string, dry bool) (release.Target, error) {
	mode, err := manifest.Mode()
	if err != nil {
		return release.Target{}, err
	}
	if mode == manifest.ModeDraft {
		return release.Draft()
	}
	packages, err := manifest.Load(ctx, root)
	if err != nil {
		return release.Target{}, err
	}
	pkg, err := release.Tagged(packages)
	if err != nil {
		return release.Target{}, err
	}
	body, err := notes.Generate(ctx, root, pkg, dry)
	if err != nil {
		return release.Target{}, err
	}
	tag := pkg.Name + "-v" + pkg.Version
	return release.Target{Tag: tag, Name: tag, Body: body}, nil
}

// writeOutputs appends key=value lines to GITHUB_OUTPUT, or prints them without it.
func writeOutputs(lines ...string) error {
	text := strings.Join(lines, "\n") + "\n"
	file := os.Getenv("GITHUB_OUTPUT")
	if file == "" {
		_, err := os.Stdout.WriteString(text)
		return err
	}
	out, err := os.OpenFile(file, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	_, err = out.WriteString(text)
	return errors.Join(err, out.Close())
}
