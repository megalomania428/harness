// Command bulge writes the workflow outputs with its matrix command.
package main // cspell:ignore pkgs

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"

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
	out := os.Stdout
	if file := os.Getenv("GITHUB_OUTPUT"); file != "" {
		out, err = os.OpenFile(file, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
		if err != nil {
			return err
		}
	}
	_, err = fmt.Fprintf(out, "packages=%s\nhas_packages=%t\nmode=%s\ntag=%s\n",
		packages, len(result.Packages.Include) != 0, result.Mode, result.Tag)
	if out != os.Stdout {
		return errors.Join(err, out.Close())
	}
	return err
}
