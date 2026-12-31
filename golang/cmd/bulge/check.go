// Command bulge validates every build recipe with its check command.
package main

import (
	"context"

	"github.com/megalomania428/harness/golang/internal/manifest"
)

func runCheck(ctx context.Context, root string) error {
	_, err := manifest.Load(ctx, root)
	return err
}
