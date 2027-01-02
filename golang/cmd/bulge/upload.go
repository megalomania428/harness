// Command bulge puts a tarball into the draft or the release with its upload command.
package main

import (
	"context"
	"os"

	"github.com/megalomania428/harness/golang/internal/manifest"
	"github.com/megalomania428/harness/golang/internal/release"
)

// runUpload writes the output asset, except in a dry run.
func runUpload(ctx context.Context, root string) error {
	pkg, err := manifest.Current(ctx, root)
	if err != nil {
		return err
	}
	mode, err := manifest.Mode()
	if err != nil {
		return err
	}
	publisher, err := release.NewPublisher(os.Stderr)
	if err != nil {
		return err
	}
	name := pkg.TarballName(pkg.BuildVersion(mode))
	err = publisher.Upload(ctx, pkg.OutDir(root), name)
	if err != nil || publisher.DryRun {
		return err
	}
	return writeOutputs("asset=" + name)
}
