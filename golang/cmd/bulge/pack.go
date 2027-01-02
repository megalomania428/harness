// Command bulge packs the tarball of a package with its pack command.
package main

import (
	"context"

	"github.com/megalomania428/harness/golang/internal/manifest"
	"github.com/megalomania428/harness/golang/internal/pack"
)

func runPack(ctx context.Context, root string) error {
	p, err := manifest.Current(ctx, root)
	if err != nil {
		return err
	}
	return pack.Pack(ctx, root, p)
}
