// Package deps downloads the release tarballs that a package is tested with.
package deps

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"

	ci "github.com/megalomania428/go-lib-ci"

	"github.com/megalomania428/harness/golang/internal/manifest"
	"github.com/megalomania428/harness/golang/internal/selector"
)

// Dir holds the tarballs of the package, each named after its dependency.
func Dir(root string, p manifest.Package) string {
	return filepath.Join(root, ".bulge", "deps", p.Name)
}

// Fetch replaces the tarballs of the package with the versions of BULGE_DEPS or, without
// it, of the recipe.
func Fetch(ctx context.Context, root string, p manifest.Package) error {
	list, err := resolve(p.Deps, os.Getenv("BULGE_DEPS"))
	if err != nil {
		return err
	}
	dir := Dir(root, p)
	if err := os.RemoveAll(dir); err != nil {
		return err
	}
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return err
	}
	for _, dep := range list {
		if err := fetch(ctx, dir, dep); err != nil {
			return fmt.Errorf("%s release %s asset %s: %w", dep.Repo, dep.Tag, dep.Asset, err)
		}
	}
	return nil
}

// Check reports a dependency of the recipe that is not downloaded.
func Check(root string, p manifest.Package) error {
	for _, dep := range p.Deps {
		info, err := os.Lstat(filepath.Join(Dir(root, p), dep.Name+".tgz"))
		if err == nil && !info.Mode().IsRegular() {
			err = errors.New("not a regular file")
		}
		if err != nil {
			return fmt.Errorf("dependency %s: %w; run: BULGE_PACKAGE=%s bulge deps",
				dep.Name, err, p.Name)
		}
	}
	return nil
}

func resolve(recipe []manifest.Dependency, raw string) ([]manifest.Dependency, error) {
	if raw == "" {
		return recipe, nil
	}
	decoder := json.NewDecoder(strings.NewReader(raw))
	decoder.DisallowUnknownFields()
	var versions []selector.DepVersion
	if err := decoder.Decode(&versions); err != nil {
		return nil, fmt.Errorf("BULGE_DEPS: %w", err)
	}
	// A JSON null decodes into a nil slice without an error.
	if _, err := decoder.Token(); versions == nil || !errors.Is(err, io.EOF) {
		return nil, errors.New("BULGE_DEPS: expected one JSON array")
	}
	byName := make(map[string]selector.DepVersion, len(versions))
	for _, version := range versions {
		if version.Tag == "" || version.Asset == "" {
			return nil, fmt.Errorf("BULGE_DEPS: %q: empty tag or asset", version.Name)
		}
		if _, ok := byName[version.Name]; ok {
			return nil, fmt.Errorf("BULGE_DEPS: duplicate name %q", version.Name)
		}
		byName[version.Name] = version
	}
	resolved := slices.Clone(recipe)
	for i, dep := range resolved {
		version, ok := byName[dep.Name]
		if !ok {
			return nil, fmt.Errorf("BULGE_DEPS: %q of the recipe is missing", dep.Name)
		}
		resolved[i].Tag, resolved[i].Asset = version.Tag, version.Asset
		delete(byName, dep.Name)
	}
	if len(byName) != 0 {
		return nil, fmt.Errorf("BULGE_DEPS: not in the recipe: %s",
			strings.Join(slices.Sorted(maps.Keys(byName)), ", "))
	}
	return resolved, nil
}

// fetch downloads into a directory of its own: an asset may be named like the tarball of
// another dependency.
func fetch(ctx context.Context, dir string, dep manifest.Dependency) (err error) {
	stage, err := os.MkdirTemp(filepath.Dir(dir), ".fetch-")
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, os.RemoveAll(stage)) }()
	token := strings.TrimSpace(os.Getenv("GH_TOKEN"))
	file, err := ci.FetchGitHubRelease(ctx, ci.FetchOptions{
		Repo: dep.Repo, Tag: dep.Tag, AssetName: dep.Asset, DestDir: stage,
		FileMode: 0o644, Token: token, APIBaseURL: os.Getenv("GITHUB_API_URL"),
	})
	if err != nil {
		if token == "" && forbidden(err) {
			return fmt.Errorf("%w; set GH_TOKEN to raise the GitHub API limit", err)
		}
		return err
	}
	return os.Rename(file, filepath.Join(dir, dep.Name+".tgz"))
}

// forbidden also matches the text of a failed asset download, which has no typed error.
func forbidden(err error) bool {
	var api *ci.GitHubAPIError
	if errors.As(err, &api) {
		return api.StatusCode == http.StatusForbidden
	}
	return strings.Contains(err.Error(), "HTTP 403")
}
