// Command bulge takes a tarball from the draft for the tests with its fetch command.
package main

import (
	"context"
	"errors"
	"os"

	"github.com/megalomania428/harness/golang/internal/manifest"
	"github.com/megalomania428/harness/golang/internal/release"
)

func runFetch(ctx context.Context, root string) error {
	mode, err := manifest.Mode()
	if err != nil {
		return err
	}
	if mode != manifest.ModeDraft {
		return errors.New("fetch works only with BULGE_MODE=draft")
	}
	pkg, err := manifest.Current(ctx, root)
	if err != nil {
		return err
	}
	publisher, err := release.NewPublisher(os.Stderr)
	if err != nil {
		return err
	}
	return publisher.Fetch(ctx, pkg, pkg.OutDir(root))
}
