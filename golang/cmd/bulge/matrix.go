// Command bulge writes the workflow outputs with its matrix command.
package main // cspell:ignore pkgs

import (
	"context"
	"encoding/json"
	"fmt"

	"github.com/megalomania428/harness/golang/internal/manifest"
	"github.com/megalomania428/harness/golang/internal/selector"
)

func runMatrix(ctx context.Context, root string) error {
	pkgs, err := manifest.Load(ctx, root)
	if err != nil {
		return err
	}
	result, err := selector.MakeMatrix(ctx, root, pkgs)
	if err != nil {
		return err
	}
	packages, err := json.Marshal(result.Packages)
	if err != nil {
		return err
	}
	return writeOutputs("packages="+string(packages),
		fmt.Sprintf("has_packages=%t", len(result.Packages.Include) != 0),
		"mode="+result.Mode, "tag="+result.Tag)
}
