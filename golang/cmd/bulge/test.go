// Command bulge runs the steps of one test job with its test command.
package main

import (
	"context"
	"os"

	"github.com/megalomania428/harness/golang/internal/manifest"
	runner "github.com/megalomania428/harness/golang/internal/run"
)

func runTest(ctx context.Context, root string) error {
	p, err := manifest.Current(ctx, root)
	if err != nil {
		return err
	}
	return runner.Target(ctx, root, p, os.Getenv("BULGE_TARGET"))
}
