// Command bulge downloads the dependencies of a package with its deps command.
package main

import (
	"context"

	"github.com/megalomania428/harness/golang/internal/deps"
	"github.com/megalomania428/harness/golang/internal/manifest"
)

func runDeps(ctx context.Context, root string) error {
	p, err := manifest.Current(ctx, root)
	if err != nil {
		return err
	}
	return deps.Fetch(ctx, root, p)
}
